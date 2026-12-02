// Separation engine: installs a private Python environment (uv + PyTorch +
// audio-separator) inside the data folder, then runs python/separate.py.
// Independent from Electron so it can be driven from scripts/tests.

const { spawn, execFile } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { detectGpu, chooseTorchBackend, torchIndexUrl, engineSizes } = require('./gpu');

const IS_WIN = process.platform === 'win32';

const ENGINE_VERSION = 1;
const PYTHON_VERSION = '3.12';
const AUDIO_SEPARATOR = 'audio-separator[cpu]==0.49.1';
// Needed by audio-separator (librosa audio loading) but not declared by it.
const EXTRA_PACKAGES = ['audioread'];
const UV_BASE = 'https://github.com/astral-sh/uv/releases/latest/download';
const UV_ASSETS = {
  'win32-x64': 'uv-x86_64-pc-windows-msvc.zip',
  'win32-arm64': 'uv-aarch64-pc-windows-msvc.zip',
  'darwin-x64': 'uv-x86_64-apple-darwin.tar.gz',
  'darwin-arm64': 'uv-aarch64-apple-darwin.tar.gz',
  'linux-x64': 'uv-x86_64-unknown-linux-gnu.tar.gz',
  'linux-arm64': 'uv-aarch64-unknown-linux-gnu.tar.gz',
};

/** URL of the uv build for a platform, or null if unsupported. */
function uvAssetUrl(platform = process.platform, arch = process.arch) {
  const name = UV_ASSETS[`${platform}-${arch}`];
  return name ? `${UV_BASE}/${name}` : null;
}

/** Path of the python executable inside a virtual environment. */
function venvPython(venvDir, platform = process.platform) {
  return platform === 'win32' ? path.join(venvDir, 'Scripts', 'python.exe') : path.join(venvDir, 'bin', 'python');
}

/** Total size (bytes) of a folder, best effort. */
function dirSize(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else {
        try {
          total += fs.statSync(p).size;
        } catch {
          /* file being written */
        }
      }
    }
  }
  return total;
}

// Progress layout of a separation, per "<quality>-<mode>": stage -> [start, end, passes]
const FAST_STAGES = {
  'load-fast-model': [0, 0.05, 1],
  fast: [0.05, 0.95, 1],
  finalize: [0.95, 1, 1],
};
const STAGES = {
  'fast-karaoke': FAST_STAGES,
  'fast-full': FAST_STAGES,
  'best-karaoke': {
    'load-vocal-model': [0, 0.04, 1],
    vocals: [0.04, 1, 1],
  },
  'best-full': {
    'load-vocal-model': [0, 0.03, 1],
    vocals: [0.03, 0.8, 1],
    'load-instrument-model': [0.8, 0.82, 1],
    instruments: [0.82, 0.97, 1],
    finalize: [0.97, 1, 1],
  },
  'best-instruments': {
    'load-instrument-model': [0, 0.05, 1],
    instruments: [0.05, 0.95, 1],
    finalize: [0.95, 1, 1],
  },
  download: {
    'download-fast-model': [0, 0.2, 1],
    'download-vocal-model': [0.2, 1, 1],
  },
};

// Default speed estimates (seconds of computing per second of audio) until
// real measurements are available. Measured on a GTX 1070 for "pascal".
function defaultSpeed(cudaOk, computeCap, mps = false) {
  if (mps) return { 'fast-karaoke': 0.3, 'fast-full': 0.3, 'best-karaoke': 1.5, 'best-full': 1.7 };
  if (!cudaOk) return { 'fast-karaoke': 1.5, 'fast-full': 1.5, 'best-karaoke': 12, 'best-full': 13.5 };
  if (computeCap !== null && computeCap !== undefined && computeCap < 7.0) {
    return { 'fast-karaoke': 0.25, 'fast-full': 0.35, 'best-karaoke': 5, 'best-full': 5.4 };
  }
  return { 'fast-karaoke': 0.1, 'fast-full': 0.1, 'best-karaoke': 0.5, 'best-full': 0.6 };
}

const STAGE_LABELS = {
  'load-fast-model': 'Chargement du modèle (Demucs)…',
  fast: 'Séparation voix / batterie / basse / autres (rapide)…',
  'download-fast-model': 'Téléchargement du modèle rapide (Demucs)…',
  'load-vocal-model': 'Chargement du modèle voix (BS-RoFormer)…',
  vocals: 'Séparation de la voix en haute qualité (BS-RoFormer)…',
  'load-instrument-model': 'Chargement du modèle instruments (Demucs)…',
  instruments: 'Séparation batterie / basse / autres…',
  finalize: 'Finalisation…',
  'download-vocal-model': 'Téléchargement du modèle voix (BS-RoFormer)…',
  'download-instrument-model': 'Téléchargement du modèle instruments (Demucs)…',
};

/** Extracts the last tqdm percentage ("  42%|████") from a chunk of text. */
function parseTqdmPercent(text) {
  const all = [...String(text).matchAll(/(\d{1,3})%\|/g)];
  if (!all.length) return null;
  const v = Number(all[all.length - 1][1]);
  return v >= 0 && v <= 100 ? v : null;
}

/** SHA-1 of a file's content (identifies a song in the cache). */
function hashFile(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha1');
    fs.createReadStream(file)
      .on('data', (d) => h.update(d))
      .on('error', reject)
      .on('end', () => resolve(h.digest('hex')));
  });
}

function killTree(proc) {
  if (!proc || proc.exitCode !== null) return;
  if (IS_WIN) {
    execFile('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true }, () => {});
    return;
  }
  // Children are started in their own process group (detached): kill the group.
  try {
    process.kill(-proc.pid, 'SIGKILL');
  } catch {
    try {
      proc.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

class CancelledError extends Error {
  constructor() {
    super('Opération annulée');
    this.cancelled = true;
  }
}

class Engine extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.dataDir     data folder (engine, models, cache)
   * @param {string} o.pythonDir   folder holding separate.py / check_gpu.py
   * @param {string} o.ffmpeg      path of ffmpeg.exe
   */
  constructor({ dataDir, pythonDir, ffmpeg }) {
    super();
    this.dataDir = dataDir;
    this.pythonDir = pythonDir;
    this.ffmpeg = ffmpeg;
    this.engineDir = path.join(dataDir, 'engine');
    this.uvDir = path.join(this.engineDir, 'uv');
    this.venvDir = path.join(this.engineDir, 'venv');
    this.python = venvPython(this.venvDir);
    this.modelsDir = path.join(dataDir, 'models');
    this.cacheDir = path.join(dataDir, 'cache');
    this.stateFile = path.join(this.engineDir, 'engine.json');
    this.current = null; // running child process
    this.cancelled = false;
    this.busy = null; // 'install' | 'separate'
  }

  readState() {
    try {
      return JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
    } catch {
      return null;
    }
  }

  /** Installation status as shown in the UI. */
  status() {
    const s = this.readState();
    const installed = !!(s && s.ok && s.version === ENGINE_VERSION && fs.existsSync(this.python));
    return {
      installed,
      busy: this.busy,
      backend: s ? s.backend : null,
      gpu: s ? s.gpu : null,
      cudaOk: !!(s && s.check && s.check.cuda_ok),
      mpsOk: !!(s && s.check && s.check.mps_ok),
      deviceName: s && s.check ? s.check.device_name || null : null,
      torch: s && s.check ? s.check.torch || null : null,
      speed: this.speedFactors(s),
      dataDir: this.dataDir,
    };
  }

  /** Seconds of computing per second of audio, per "<quality>-<mode>" (measured or estimated). */
  speedFactors(s = this.readState()) {
    const cudaOk = !!(s && s.check && s.check.cuda_ok);
    const mps = !!(s && s.check && s.check.mps_ok);
    const cap = s && s.gpu ? s.gpu.computeCap : null;
    return { ...defaultSpeed(cudaOk, cap, mps), ...((s && s.speed) || {}) };
  }

  /** Records a measured speed (moving average) in the engine state. */
  _recordSpeed(key, factor) {
    const s = this.readState();
    if (!s || !Number.isFinite(factor) || factor <= 0) return;
    s.speed = s.speed || {};
    s.speed[key] = s.speed[key] ? Math.round((0.5 * s.speed[key] + 0.5 * factor) * 100) / 100 : Math.round(factor * 100) / 100;
    try {
      fs.writeFileSync(this.stateFile, JSON.stringify(s, null, 2));
    } catch {
      /* not critical */
    }
  }

  env(extra = {}) {
    const ffDir = path.dirname(this.ffmpeg);
    const cache = path.join(this.engineDir, 'cache');
    const env = {
      ...process.env,
      UV_CACHE_DIR: path.join(cache, 'uv'),
      UV_PYTHON_INSTALL_DIR: path.join(this.engineDir, 'python'),
      UV_PYTHON_PREFERENCE: 'only-managed',
      UV_NO_CONFIG: '1',
      UV_NO_PROGRESS: '1',
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1',
      PYTHONNOUSERSITE: '1',
      PYTORCH_ENABLE_MPS_FALLBACK: '1',
      TORCH_HOME: path.join(cache, 'torch'),
      HF_HOME: path.join(cache, 'huggingface'),
      XDG_CACHE_HOME: cache,
      NUMBA_CACHE_DIR: path.join(cache, 'numba'),
      MPLCONFIGDIR: path.join(cache, 'matplotlib'),
      PATH: `${ffDir}${path.delimiter}${process.env.PATH || ''}`,
      ...extra,
    };
    delete env.PYTHONHOME;
    delete env.PYTHONPATH;
    delete env.VIRTUAL_ENV;
    return env;
  }

  /**
   * Runs a process, streaming its output lines (split on \n and \r).
   * Resolves with stdout; rejects on non-zero exit or cancel.
   */
  run(cmd, args, { env = this.env(), onStdoutLine = null, onStderr = null, cwd = undefined } = {}) {
    return new Promise((resolve, reject) => {
      if (this.cancelled) return reject(new CancelledError());
      const proc = spawn(cmd, args, { env, cwd, windowsHide: true, detached: !IS_WIN });
      this.current = proc;
      let out = '';
      let errTail = '';
      let lineBuf = '';
      proc.stdout.on('data', (d) => {
        const s = d.toString('utf8');
        out += s;
        if (onStdoutLine) {
          lineBuf += s;
          const lines = lineBuf.split(/\r?\n/);
          lineBuf = lines.pop();
          for (const l of lines) if (l.trim()) onStdoutLine(l);
        }
      });
      proc.stderr.on('data', (d) => {
        const s = d.toString('utf8');
        errTail = (errTail + s).slice(-6000);
        if (onStderr) onStderr(s);
      });
      proc.on('error', (e) => {
        this.current = null;
        reject(e);
      });
      proc.on('close', (code) => {
        this.current = null;
        if (onStdoutLine && lineBuf.trim()) onStdoutLine(lineBuf);
        if (this.cancelled) return reject(new CancelledError());
        if (code === 0) return resolve(out);
        const tail = errTail.trim().split(/\r?\n/).slice(-6).join('\n');
        const e = new Error(`${path.basename(cmd)} a échoué (code ${code})\n${tail}`);
        e.stdout = out;
        e.stderr = errTail;
        reject(e);
      });
    });
  }

  cancel() {
    this.cancelled = true;
    if (this.abort) this.abort.abort();
    killTree(this.current);
  }

  _log(onProgress, message) {
    onProgress({ log: message });
  }

  async _downloadUv(onProgress) {
    const exeName = IS_WIN ? 'uv.exe' : 'uv';
    const exe = path.join(this.uvDir, exeName);
    if (fs.existsSync(exe)) return exe;
    const url = uvAssetUrl();
    if (!url) throw new Error(`Le moteur de séparation n’est pas disponible pour ce système (${process.platform}-${process.arch})`);
    fs.mkdirSync(this.uvDir, { recursive: true });
    const archive = path.join(this.engineDir, IS_WIN ? 'uv.zip' : 'uv.tar.gz');
    this._log(onProgress, `Téléchargement de uv : ${url}`);
    const res = await fetch(url, { redirect: 'follow', signal: this.abort ? this.abort.signal : undefined });
    if (!res.ok) throw new Error(`Téléchargement de uv impossible (HTTP ${res.status})`);
    fs.writeFileSync(archive, Buffer.from(await res.arrayBuffer()));
    const extractDir = path.join(this.uvDir, '_extract');
    fs.rmSync(extractDir, { recursive: true, force: true });
    fs.mkdirSync(extractDir, { recursive: true });
    const tar = IS_WIN ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
    await this.run(tar, [IS_WIN ? '-xf' : '-xzf', archive, '-C', extractDir], { env: process.env });
    fs.rmSync(archive, { force: true });
    // The archive may contain a sub-folder: locate uv, then move it in place in
    // one step so a cancelled extraction never leaves a broken executable.
    const found = findFile(extractDir, exeName);
    if (!found) throw new Error('uv introuvable dans l’archive téléchargée');
    fs.copyFileSync(found, `${exe}.tmp`);
    if (!IS_WIN) fs.chmodSync(`${exe}.tmp`, 0o755);
    fs.renameSync(`${exe}.tmp`, exe);
    fs.rmSync(extractDir, { recursive: true, force: true });
    return exe;
  }

  /** Runs check_gpu.py with the engine's python. */
  async check(extraEnv = {}) {
    const out = await this.run(this.python, [path.join(this.pythonDir, 'check_gpu.py')], { env: this.env(extraEnv) });
    const line = out.trim().split(/\r?\n/).pop();
    return JSON.parse(line);
  }

  /**
   * Full installation. onProgress({ step, label, fraction, log }).
   * Idempotent: steps already done are fast (uv cache / existing venv).
   */
  async install(onProgress = () => {}) {
    if (this.busy) throw new Error('Le moteur est déjà occupé');
    this.busy = 'install';
    this.cancelled = false;
    this.abort = new AbortController();
    const step = (fraction, label) => {
      if (this.cancelled) throw new CancelledError();
      onProgress({ fraction, label });
    };
    const uvLines = lineSplitter((l) => this._log(onProgress, l));
    try {
      fs.mkdirSync(this.engineDir, { recursive: true });
      // The previous state stays until the new installation has succeeded, so
      // that a cancelled reinstallation does not disable a working engine.
      const previousSpeed = (this.readState() || {}).speed;

      step(0.01, 'Détection de la carte graphique…');
      const gpu = await detectGpu();
      const choice = chooseTorchBackend(gpu);
      if (choice.backend === 'unsupported') throw new Error(choice.reason);
      this._log(onProgress, gpu ? `Carte détectée : ${gpu.name} (${gpu.memoryMB} Mo, pilote ${gpu.driver}, compute ${gpu.computeCap})` : 'Aucune carte NVIDIA détectée');
      this._log(onProgress, `PyTorch choisi : ${choice.backend} — ${choice.reason}`);

      step(0.03, 'Téléchargement de l’installateur Python (uv)…');
      const uv = await this._downloadUv(onProgress);

      step(0.06, `Installation de Python ${PYTHON_VERSION}…`);
      if (!fs.existsSync(this.python)) {
        await this.run(uv, ['venv', '--python', PYTHON_VERSION, this.venvDir], { onStdoutLine: uvLines, onStderr: uvLines });
      }

      const gpuBuild = ['cu126', 'cu128'].includes(choice.backend);
      const torchLabel = gpuBuild
        ? 'Installation de PyTorch pour la carte graphique (≈ 2,5 Go)…'
        : 'Installation de PyTorch (≈ 250 Mo)…';
      step(0.1, torchLabel);
      const index = torchIndexUrl(choice.backend);
      // Progress of this long step: growth of uv's cache compared to the expected size.
      const cacheDir = path.join(this.engineDir, 'cache', 'uv');
      const startSize = dirSize(cacheDir);
      const expected = gpuBuild ? 4.6e9 : 0.9e9;
      const timer = setInterval(() => {
        const grown = Math.max(0, dirSize(cacheDir) - startSize);
        const f = Math.min(0.98, grown / expected);
        onProgress({ fraction: 0.1 + 0.5 * f, label: `${torchLabel} ${Math.round(grown / 1e6)} Mo` });
      }, 2000);
      try {
        await this.run(
          uv,
          // --reinstall-package: a previous install may hold another build (e.g. +cpu).
          ['pip', 'install', '--python', this.python, 'torch', '--reinstall-package', 'torch', ...(index ? ['--index-url', index] : [])],
          { onStdoutLine: uvLines, onStderr: uvLines },
        );
      } finally {
        clearInterval(timer);
      }

      step(0.6, 'Installation de audio-separator…');
      const extra = [];
      if (!IS_WIN) {
        // `diffq` (only used by quantized Demucs models) has no prebuilt wheels
        // for Python 3.12 on macOS/Linux: skip it and install a small stand-in.
        const overrides = path.join(this.engineDir, 'overrides.txt');
        fs.writeFileSync(overrides, "diffq ; sys_platform == 'never'\n");
        extra.push('--override', overrides);
      }
      await this.run(uv, ['pip', 'install', '--python', this.python, AUDIO_SEPARATOR, ...EXTRA_PACKAGES, ...extra], {
        onStdoutLine: uvLines,
        onStderr: uvLines,
      });
      if (!IS_WIN) {
        const out = await this.run(this.python, ['-c', 'import sysconfig; print(sysconfig.get_paths()["purelib"])']);
        const site = out.trim().split(/\r?\n/).pop();
        const target = path.join(site, 'diffq');
        if (!fs.existsSync(path.join(target, '__init__.py'))) {
          fs.mkdirSync(target, { recursive: true });
          fs.copyFileSync(path.join(this.pythonDir, 'diffq_stub', 'diffq', '__init__.py'), path.join(target, '__init__.py'));
        }
      }

      step(0.75, 'Vérification de PyTorch et de la carte graphique…');
      const check = await this.check();
      this._log(onProgress, `Vérification : ${JSON.stringify(check)}`);
      if (check.error) throw new Error(check.error);
      if (!check.audio_separator) throw new Error('audio-separator n’est pas installé correctement');
      if (gpuBuild && !String(check.torch || '').includes(choice.backend)) {
        this._log(onProgress, `Attention : la version de PyTorch installée (${check.torch}) n’est pas celle attendue (${choice.backend}).`);
      }

      step(0.8, 'Téléchargement des modèles de séparation…');
      await this._runSeparateScript(['--download-only', '--models', this.modelsDir], 'download', (p) => {
        onProgress({ fraction: 0.8 + 0.19 * p.fraction, label: p.label, log: p.log });
      });

      const state = {
        version: ENGINE_VERSION,
        ok: true,
        backend: choice.backend,
        gpu,
        check,
        speed: previousSpeed || undefined,
        installedAt: new Date().toISOString(),
      };
      fs.writeFileSync(this.stateFile, JSON.stringify(state, null, 2));
      step(1, check.cuda_ok || check.mps_ok ? `Moteur prêt — accélération ${check.device_name}` : 'Moteur prêt — mode processeur');
      this.busy = null;
      return this.status();
    } finally {
      this.busy = null;
      this.cancelled = false;
      this.abort = null;
    }
  }

  /** Env for separations: disables CUDA when it is not usable or not wanted. */
  separationEnv(forceCpu) {
    const s = this.readState();
    const useGpu = !forceCpu && s && s.check && s.check.cuda_ok;
    return this.env(useGpu ? {} : { CUDA_VISIBLE_DEVICES: '-1' });
  }

  /**
   * Runs separate.py and maps its events to progress callbacks.
   * kind: 'download' | 'karaoke' | 'full'
   */
  _runSeparateScript(args, kind, onProgress, env = this.env()) {
    const layout = STAGES[kind] || {};
    let stage = null;
    let pass = 0;
    let lastPct = 0;
    let result = null;
    let device = null;
    let scriptError = null;
    const report = (pct) => {
      if (!stage || !layout[stage]) return;
      const [a, b, passes] = layout[stage];
      if (pct !== null) {
        if (pct + 20 < lastPct && pass < passes - 1) pass++;
        lastPct = pct;
      }
      const inner = Math.min(1, (pass + (pct ?? 0) / 100) / passes);
      onProgress({ fraction: a + (b - a) * inner, label: STAGE_LABELS[stage], percentInStage: pct });
    };
    return this.run(this.python, [path.join(this.pythonDir, 'separate.py'), ...args], {
      env,
      onStdoutLine: (line) => {
        let ev;
        try {
          ev = JSON.parse(line);
        } catch {
          onProgress({ log: line });
          return;
        }
        if (ev.event === 'stage') {
          stage = ev.stage;
          pass = 0;
          lastPct = 0;
          report(null);
        } else if (ev.event === 'device') {
          device = ev;
          onProgress({ device: ev, log: ev.cuda ? `Calcul sur la carte graphique : ${ev.name}` : 'Calcul sur le processeur' });
        } else if (ev.event === 'done') {
          result = ev;
        } else if (ev.event === 'error') {
          scriptError = ev.message;
          onProgress({ log: ev.trace || ev.message });
        }
      },
      onStderr: (s) => {
        const pct = parseTqdmPercent(s);
        if (pct !== null) report(pct);
        else {
          const text = s.trim();
          if (text) onProgress({ log: text });
        }
      },
    }).then(
      () => ({ ...(result || {}), device }),
      (err) => {
        // Prefer the clean message printed by the script.
        if (scriptError && !err.cancelled) throw new Error(scriptError);
        throw err;
      },
    );
  }

  /**
   * Looks for an existing separation of a song (best quality first).
   * @returns {{ hash, base, stems: object|null, quality: 'best'|'fast'|null }}
   */
  async findCached(file, mode, qualities = ['best', 'fast']) {
    const hash = await hashFile(file);
    const base = path.join(this.cacheDir, hash);
    for (const quality of qualities) {
      const stems = stemsIn(path.join(base, quality), mode);
      if (stems) return { hash, base, stems, quality };
    }
    return { hash, base, stems: null, quality: null };
  }

  /**
   * Best cached separation of a song, whatever the mode:
   * best-full, best-karaoke, fast-full, fast-karaoke.
   * @returns {{ stems, quality, mode } | null}
   */
  async findBestCached(file) {
    const hash = await hashFile(file);
    const base = path.join(this.cacheDir, hash);
    for (const quality of ['best', 'fast']) {
      for (const mode of ['full', 'karaoke']) {
        const stems = stemsIn(path.join(base, quality), mode);
        if (stems) return { stems, quality, mode };
      }
    }
    return null;
  }

  /**
   * Separates a song (cached by content hash).
   * @returns {Promise<{dir:string, stems:Object<string,string>, cached:boolean}>}
   */
  async separate(file, mode, { forceCpu = false, quality = 'fast', onProgress = () => {} } = {}) {
    if (this.busy) throw new Error('Le moteur est déjà occupé');
    if (!this.status().installed) throw new Error('Le moteur de séparation n’est pas installé');
    this.busy = 'separate';
    this.cancelled = false;
    try {
      quality = quality === 'best' ? 'best' : 'fast';
      onProgress({ fraction: 0, label: 'Préparation du morceau…' });
      // A "best" separation also satisfies a "fast" request.
      const cached = await this.findCached(file, mode, quality === 'best' ? ['best'] : ['best', 'fast']);
      if (cached.stems) return { stems: cached.stems, quality: cached.quality, cached: true };
      const dir = path.join(cached.base, quality);
      const fresh = !fs.existsSync(dir);
      fs.mkdirSync(dir, { recursive: true });
      // "best" voice already separated: only the instruments step remains.
      const instrumentsOnly = quality === 'best' && mode === 'full' && !!stemsIn(dir, 'karaoke');
      if (instrumentsOnly) {
        await this._runSeparateScript(
          ['--input', file, '--out', dir, '--models', this.modelsDir, '--mode', mode, '--quality', quality],
          'best-instruments',
          onProgress,
          this.separationEnv(forceCpu),
        );
        const found = stemsIn(dir, mode);
        if (!found) throw new Error('La séparation n’a pas produit toutes les pistes attendues');
        onProgress({ fraction: 1, label: 'Séparation terminée' });
        return { stems: found, quality, cached: false };
      }
      const wav = path.join(cached.base, 'input.wav');
      // Through this.run so that "Annuler" also stops the conversion.
      await this.run(
        this.ffmpeg,
        ['-hide_banner', '-nostdin', '-y', '-i', file, '-vn', '-ac', '2', '-ar', '44100', '-c:a', 'pcm_s16le', wav],
        { env: process.env },
      );
      const started = Date.now();
      const res = await this._runSeparateScript(
        ['--input', wav, '--out', dir, '--models', this.modelsDir, '--mode', mode, '--quality', quality],
        `${quality}-${mode}`,
        onProgress,
        this.separationEnv(forceCpu),
      );
      const elapsed = (Date.now() - started) / 1000;
      const audioSeconds = Math.max(1, (fs.statSync(wav).size - 44) / (44100 * 4));
      fs.rmSync(wav, { force: true });
      // Short clips are dominated by model loading: they would skew the estimates.
      if (fresh && audioSeconds >= 60) this._recordSpeed(`${quality}-${mode}`, elapsed / audioSeconds);
      const found = stemsIn(dir, mode);
      if (!found) throw new Error('La séparation n’a pas produit toutes les pistes attendues');
      const meta = {
        source: path.basename(file),
        mode,
        quality,
        device: res.device || null,
        seconds: Math.round((Date.now() - started) / 1000),
        date: new Date().toISOString(),
      };
      fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
      onProgress({ fraction: 1, label: 'Séparation terminée' });
      return { stems: found, quality, cached: false };
    } finally {
      this.busy = null;
      this.cancelled = false;
    }
  }
}

const MODE_STEMS = {
  karaoke: ['vocals', 'instrumental'],
  full: ['vocals', 'drums', 'bass', 'other'],
};

/** Returns { id: absolutePath } when every stem of `mode` exists in dir, else null. */
function stemsIn(dir, mode) {
  const ids = MODE_STEMS[mode];
  if (!ids) return null;
  const out = {};
  for (const id of ids) {
    const p = path.join(dir, `${id}.flac`);
    if (!fs.existsSync(p) || fs.statSync(p).size < 1024) return null;
    out[id] = p;
  }
  return out;
}

/** Returns a function that accepts text chunks and calls cb once per complete line. */
function lineSplitter(cb) {
  let buf = '';
  return (chunk) => {
    buf += chunk;
    const lines = buf.split(/\r?\n|\r/);
    buf = lines.pop();
    for (const l of lines) if (l.trim()) cb(l.trim());
  };
}

function findFile(dir, name) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isFile() && entry.name.toLowerCase() === name) return p;
    if (entry.isDirectory()) {
      const f = findFile(p, name);
      if (f) return f;
    }
  }
  return null;
}

module.exports = { Engine, parseTqdmPercent, stemsIn, hashFile, MODE_STEMS, CancelledError, uvAssetUrl, venvPython, engineSizes };
