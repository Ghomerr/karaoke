// Electron main process.

const { app, BrowserWindow, ipcMain, dialog, protocol, shell, Menu } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { Settings, resolveLocation, platformDataDir, isWritableDir } = require('./settings');
const { Engine } = require('./engine');
const { detectGpu, chooseTorchBackend, engineSizes } = require('./gpu');
const { ffmpegPath, setFfmpegPath, readTags, decodeToFloat, runFfmpeg } = require('./ffmpeg');
const { Tools } = require('./tools');
const exporter = require('./exporter');

const TEST_MODE = !!process.env.KARAOKE_TEST;
const SMOKE_TEST = process.argv.includes('--smoke-test');

const ROOT = path.join(__dirname, '..', '..'); // app root (project folder or resources/app)
const SRC = path.join(ROOT, 'src');
const WASM_PATH = path.join(path.dirname(require.resolve('rubberband-wasm')), 'rubberband.wasm');
const AUDIO_EXTENSIONS = ['mp3', 'wav', 'flac', 'ogg', 'm4a', 'aac', 'opus', 'wma'];

// AppImage on recent Ubuntu: AppArmor forbids the user namespaces used by
// Chromium's sandbox, and the setuid helper cannot work inside an AppImage.
if (process.platform === 'linux' && process.env.APPIMAGE) {
  try {
    if (fs.readFileSync('/proc/sys/kernel/apparmor_restrict_unprivileged_userns', 'utf8').trim() === '1') {
      app.commandLine.appendSwitch('no-sandbox');
    }
  } catch {
    /* setting absent: the sandbox works */
  }
}

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

const location = resolveLocation(app);
const settings = new Settings(location.baseDir, { defaultDataDir: location.portable ? null : platformDataDir(app) });

// Development and automated tests: Electron's own files (cache, local storage…)
// stay inside the data folder (separate profile for tests, so they can run
// next to the app). Installed builds keep Electron's default profile folder,
// so nothing is written before the user has chosen the data folder.
const electronData = path.join(settings.dataDir, TEST_MODE || SMOKE_TEST ? 'electron-test' : 'electron');
if ((!app.isPackaged || TEST_MODE || SMOKE_TEST) && isWritableDir(electronData)) {
  app.setPath('userData', electronData);
  app.setPath('sessionData', electronData);
  app.setPath('crashDumps', path.join(electronData, 'crashes'));
  app.setPath('logs', path.join(electronData, 'logs'));
}

let tools = null;
let engine = null;
let mainWindow = null;
let currentExport = null;
let gpuInfo = null;
let setupBusy = false;

/** (Re)creates the components for the current data folder. */
function initComponents() {
  tools = new Tools(settings.dataDir);
  setFfmpegPath(tools.ffmpegPresent ? tools.ffmpegPath : null);
  engine = new Engine({ dataDir: settings.dataDir, pythonDir: path.join(ROOT, 'python'), ffmpeg: tools.ffmpegPath });
}
initComponents();

// ---------------------------------------------------------------- protocol

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const CSP =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data:; worker-src 'self'; connect-src 'self'; media-src 'self' blob:";

/** Maps app://karaoke/<path> to a file inside the allowed folders. */
function resolveAppUrl(url) {
  const { pathname } = new URL(url);
  const rel = decodeURIComponent(pathname).replace(/^\/+/, '');
  if (rel === 'vendor/rubberband.wasm') return WASM_PATH;
  const [top] = rel.split('/');
  if (top !== 'renderer' && top !== 'shared') return null;
  const file = path.normalize(path.join(SRC, rel));
  if (!file.startsWith(path.join(SRC, top) + path.sep)) return null; // no path traversal
  return file;
}

function registerAppProtocol() {
  protocol.handle('app', async (request) => {
    const file = resolveAppUrl(request.url);
    if (!file) return new Response('Not found', { status: 404 });
    try {
      const data = await fs.promises.readFile(file);
      const headers = { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' };
      if (file.endsWith('.html')) headers['content-security-policy'] = CSP;
      return new Response(data, { headers });
    } catch {
      return new Response('Not found', { status: 404 });
    }
  });
}

// ---------------------------------------------------------------- window

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 860,
    minWidth: 720,
    minHeight: 600,
    backgroundColor: '#14121f',
    title: 'Karaoké',
    icon: path.join(ROOT, 'build', 'icon.png'),
    show: false,
    webPreferences: {
      preload: path.join(SRC, 'preload', 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  Menu.setApplicationMenu(null);
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (e) => e.preventDefault());
  mainWindow.webContents.on('before-input-event', (_e, input) => {
    if (input.type === 'keyDown' && input.key === 'F12') mainWindow.webContents.toggleDevTools();
  });
  const query = SMOKE_TEST ? '?smoke' : TEST_MODE ? '?test' : '';
  mainWindow.loadURL(`app://karaoke/renderer/index.html${query}`);
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

// ---------------------------------------------------------------- helpers

function isAudioFile(p) {
  return typeof p === 'string' && AUDIO_EXTENSIONS.includes(path.extname(p).slice(1).toLowerCase());
}

function errorPayload(err) {
  return {
    error: err && err.message ? err.message : String(err),
    cancelled: !!(err && err.cancelled),
    code: (err && err.code) || null,
  };
}

async function engineStatus() {
  if (!gpuInfo) {
    const gpu = await detectGpu();
    const choice = chooseTorchBackend(gpu);
    gpuInfo = { gpu, choice, sizes: engineSizes(choice.backend) };
  }
  return { ...engine.status(), detected: gpuInfo };
}

/** Everything the "Composants" screen needs. */
async function setupStatus() {
  return {
    settings: settings.all(),
    settingsFile: settings.file,
    platform: process.platform,
    ffmpeg: tools.status().ffmpeg,
    engine: await engineStatus(),
    busy: setupBusy,
  };
}

const ffmpegMissing = () => ({
  error: 'FFmpeg n’est pas encore installé : ouvrez « Composants » pour le télécharger.',
  code: 'FFMPEG_MISSING',
});

// ---------------------------------------------------------------- IPC

function registerIpc() {
  ipcMain.handle('settings:get', () => settings.all());
  ipcMain.handle('settings:set', (_e, partial) => {
    const { dataDir, ...rest } = partial || {}; // dataDir only via the dedicated dialog
    return settings.update(rest);
  });

  ipcMain.handle('dataDir:choose', async () => {
    if (engine.busy || setupBusy || currentExport) return { ...settings.all(), error: 'Attendez la fin de l’opération en cours.' };
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Dossier des données (moteur de séparation, modèles, cache)',
      defaultPath: settings.dataDir,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (res.canceled || !res.filePaths[0]) return settings.all();
    const dir = res.filePaths[0];
    if (!isWritableDir(dir)) return { ...settings.all(), error: 'Impossible d’écrire dans ce dossier.' };
    const values = settings.update({ dataDir: dir, dataDirConfirmed: true });
    initComponents();
    gpuInfo = null;
    return values;
  });

  // ---- downloadable components ("Composants" screen)
  ipcMain.handle('setup:status', () => setupStatus());

  ipcMain.handle('setup:installFfmpeg', async () => {
    if (setupBusy) return { error: 'Un téléchargement est déjà en cours.' };
    setupBusy = true;
    try {
      settings.update({ dataDirConfirmed: true });
      await tools.installFfmpeg((p) => send('setup:progress', { component: 'ffmpeg', ...p }));
      setFfmpegPath(tools.ffmpegPath);
      engine.ffmpeg = tools.ffmpegPath;
      return await setupStatus();
    } catch (err) {
      return errorPayload(err);
    } finally {
      setupBusy = false;
    }
  });

  ipcMain.handle('setup:cancel', () => tools.cancel());

  ipcMain.handle('dialog:openAudio', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Choisir un morceau',
      properties: ['openFile'],
      filters: [
        { name: 'Fichiers audio', extensions: AUDIO_EXTENSIONS },
        { name: 'Tous les fichiers', extensions: ['*'] },
      ],
    });
    return res.canceled ? null : res.filePaths[0] || null;
  });

  ipcMain.handle('file:read', async (_e, file) => {
    // Only audio files (the chosen song and the separated stems).
    if (!isAudioFile(file)) throw new Error('Type de fichier non pris en charge');
    const data = await fs.promises.readFile(file);
    return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
  });

  ipcMain.handle('file:info', async (_e, file) => {
    if (!isAudioFile(file)) return { ok: false, error: 'Ce fichier n’est pas un fichier audio pris en charge.' };
    if (!fs.existsSync(file)) return { ok: false, error: 'Fichier introuvable.' };
    const tags = await readTags(file).catch(() => ({}));
    return {
      ok: true,
      path: file,
      name: path.basename(file, path.extname(file)),
      title: tags.title || path.basename(file, path.extname(file)),
      artist: tags.artist || '',
    };
  });

  ipcMain.handle('engine:status', () => engineStatus());

  ipcMain.handle('engine:install', async () => {
    try {
      await engine.install((p) => send('engine:progress', p));
      gpuInfo = null;
      return await engineStatus();
    } catch (err) {
      return errorPayload(err);
    }
  });

  ipcMain.handle('engine:cancel', () => engine.cancel());

  ipcMain.handle('separation:cached', async (_e, file) => {
    if (!isAudioFile(file) || !engine.status().installed) return null;
    try {
      return await engine.findBestCached(file);
    } catch {
      return null;
    }
  });

  ipcMain.handle('separation:run', async (_e, file, mode, quality) => {
    if (!isAudioFile(file)) return { error: 'Fichier non pris en charge' };
    if (!tools.ffmpegPresent) return ffmpegMissing();
    try {
      const res = await engine.separate(file, mode, {
        forceCpu: !!settings.get('forceCpu'),
        quality: quality === 'best' ? 'best' : 'fast',
        onProgress: (p) => send('separation:progress', p),
      });
      return res;
    } catch (err) {
      return errorPayload(err);
    }
  });

  ipcMain.handle('separation:cancel', () => engine.cancel());

  ipcMain.handle('export:run', async (_e, req) => {
    if (currentExport) return { error: 'Un export est déjà en cours.' };
    if (!tools.ffmpegPresent) return ffmpegMissing();
    try {
      const format = req.format === 'wav' ? 'wav' : 'mp3';
      const r = { ...req, format, tempo: Number(req.tempo) || 1, semitones: Math.round(Number(req.semitones) || 0) };
      for (const s of r.stems) if (!isAudioFile(s.path)) throw new Error('Piste invalide');
      const sourceDir = path.dirname(req.sourcePath || app.getPath('music'));
      let target;
      const testDir = process.env.KARAOKE_TEST && process.env.KARAOKE_EXPORT_DIR;
      if (testDir) {
        // Automated tests: no dialog.
        fs.mkdirSync(testDir, { recursive: true });
        target = r.mode === 'stems' ? testDir : path.join(testDir, exporter.defaultMixName(r));
      } else if (r.mode === 'stems') {
        const res = await dialog.showOpenDialog(mainWindow, {
          title: 'Dossier où enregistrer les pistes',
          defaultPath: sourceDir,
          properties: ['openDirectory', 'createDirectory'],
        });
        if (res.canceled || !res.filePaths[0]) return { cancelled: true };
        target = res.filePaths[0];
      } else {
        const res = await dialog.showSaveDialog(mainWindow, {
          title: 'Enregistrer le morceau',
          defaultPath: path.join(sourceDir, exporter.defaultMixName(r)),
          filters: [format === 'wav' ? { name: 'WAV', extensions: ['wav'] } : { name: 'MP3', extensions: ['mp3'] }],
        });
        if (res.canceled || !res.filePath) return { cancelled: true };
        target = res.filePath;
      }
      const items = exporter.buildItems(r, target);
      if (!items.length) throw new Error('Aucune piste active à exporter');
      currentExport = exporter.runExport(
        {
          items,
          semitones: r.semitones,
          tempo: r.tempo,
          formant: settings.get('formant') !== false,
          format,
          bitrate: [128, 192, 256, 320].includes(Number(r.bitrate)) ? Number(r.bitrate) : 192,
          ffmpeg: ffmpegPath(),
          wasmPath: WASM_PATH,
          workerPath: path.join(__dirname, 'export-worker.mjs'),
        },
        (p) => send('export:progress', p),
      );
      try {
        const outputs = await currentExport.promise;
        return { outputs };
      } catch (err) {
        if (err.cancelled) {
          // ffmpeg may leave a partial temporary file behind.
          setTimeout(() => {
            for (const it of items) {
              const ext = path.extname(it.outPath);
              try {
                fs.rmSync(`${it.outPath}.part${ext}`, { force: true });
              } catch {
                /* file still locked: harmless leftover */
              }
            }
          }, 1500);
        }
        throw err;
      }
    } catch (err) {
      return errorPayload(err);
    } finally {
      currentExport = null;
    }
  });

  ipcMain.handle('export:cancel', () => {
    if (currentExport) currentExport.cancel();
  });

  ipcMain.handle('shell:showItem', (_e, p) => {
    if (typeof p === 'string' && fs.existsSync(p)) shell.showItemInFolder(p);
  });

  ipcMain.handle('app:info', () => ({
    version: app.getVersion(),
    electron: process.versions.electron,
    dataDir: settings.dataDir,
    settingsFile: settings.file,
  }));

  ipcMain.on('smoke:report', (_e, report) => {
    if (smokeRenderer) smokeRenderer(report);
  });
}

// ---------------------------------------------------------------- smoke test
// `--smoke-test`: checks a packaged build end to end without a user (used by
// the CI on every OS): the page and the audio engine load, FFmpeg downloads
// and runs, and an export applies pitch/tempo with Rubber Band.

let smokeRenderer = null;

async function runSmokeTest() {
  const log = (...a) => console.log('[smoke]', ...a);
  const fail = (msg) => {
    console.error('[smoke] ÉCHEC :', msg);
    app.exit(1);
  };
  const timer = setTimeout(() => fail('délai dépassé'), 8 * 60 * 1000);
  try {
    log(`version ${app.getVersion()}, ${process.platform}-${process.arch}, réglages : ${settings.file}`);
    const report = await new Promise((resolve) => {
      smokeRenderer = resolve;
    });
    log('interface :', JSON.stringify(report));
    if (!report.loaded) throw new Error('la page ne s’est pas chargée');
    if (!report.audioReady) {
      // CI machines may have no sound card: only a warning there.
      if (process.env.CI) log('attention : moteur audio indisponible (pas de carte son ?)', report.audioError);
      else throw new Error(`moteur audio : ${report.audioError}`);
    }
    for (const f of ['separate.py', 'check_gpu.py']) {
      if (!fs.existsSync(path.join(ROOT, 'python', f))) throw new Error(`script manquant : ${f}`);
    }
    log('téléchargement de FFmpeg…');
    const version = await tools.installFfmpeg();
    setFfmpegPath(tools.ffmpegPath);
    log(version);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karaoke-smoke-'));
    const wav = path.join(dir, 'sine.wav');
    await runFfmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', '-ac', '2', '-ar', '44100', wav]);
    const out = path.join(dir, 'out.mp3');
    const job = exporter.runExport(
      {
        items: [{ outPath: out, metadata: { title: 'smoke' }, stems: [{ path: wav, gain: 1 }] }],
        semitones: 2,
        tempo: 0.8,
        formant: true,
        format: 'mp3',
        bitrate: 192,
        ffmpeg: ffmpegPath(),
        wasmPath: WASM_PATH,
        workerPath: path.join(__dirname, 'export-worker.mjs'),
      },
      () => {},
    );
    await job.promise;
    const [L] = await decodeToFloat(out, 44100);
    const seconds = L.length / 44100;
    log(`export : ${seconds.toFixed(2)} s (attendu ≈ 5 s)`);
    if (Math.abs(seconds - 5) > 0.3) throw new Error(`durée exportée inattendue : ${seconds}`);
    clearTimeout(timer);
    log('OK');
    app.exit(0);
  } catch (err) {
    clearTimeout(timer);
    fail(err && err.message ? err.message : String(err));
  }
}

// ---------------------------------------------------------------- lifecycle

// Automated tests run next to the user's instance: no single-instance lock for them.
if (!TEST_MODE && !SMOKE_TEST && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    registerAppProtocol();
    registerIpc();
    createWindow();
    if (SMOKE_TEST) runSmokeTest();
  });

  app.on('window-all-closed', () => {
    engine.cancel();
    tools.cancel();
    if (currentExport) currentExport.cancel();
    app.quit();
  });
}
