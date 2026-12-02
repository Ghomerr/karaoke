const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseNvidiaSmi, chooseTorchBackend } = require('../src/main/gpu');
const { parseTqdmPercent, stemsIn } = require('../src/main/engine');
const exporter = require('../src/main/exporter');
const { Settings } = require('../src/main/settings');
const { decodeToFloat, encodeFloat, setFfmpegPath } = require('../src/main/ffmpeg');

// Tests use the FFmpeg binary of the ffmpeg-static dev dependency.
setFfmpegPath(require('ffmpeg-static'));

const tmpRoot = path.join(__dirname, '..', '.dev', 'test-tmp');
fs.mkdirSync(tmpRoot, { recursive: true });
const tmp = () => fs.mkdtempSync(path.join(tmpRoot, 't-'));

test('nvidia-smi parsing', () => {
  assert.deepEqual(parseNvidiaSmi('NVIDIA GeForce GTX 1070, 8192, 582.28, 6.1\r\n'), {
    name: 'NVIDIA GeForce GTX 1070',
    memoryMB: 8192,
    driver: '582.28',
    computeCap: 6.1,
  });
  assert.equal(parseNvidiaSmi(''), null);
  assert.equal(parseNvidiaSmi('NVIDIA X, [N/A], 550.1, [N/A]').computeCap, null);
});

test('PyTorch build choice', () => {
  const gpu = (computeCap, driver = '582.28') => ({ name: 'GPU', driver, computeCap });
  assert.equal(chooseTorchBackend(null, 'win32', 'x64').backend, 'cpu');
  assert.equal(chooseTorchBackend(gpu(6.1), 'win32', 'x64').backend, 'cu126'); // GTX 1070 (Pascal)
  assert.equal(chooseTorchBackend(gpu(8.6), 'win32', 'x64').backend, 'cu126'); // RTX 30xx
  assert.equal(chooseTorchBackend(gpu(12.0), 'win32', 'x64').backend, 'cu128'); // RTX 50xx
  assert.equal(chooseTorchBackend(gpu(12.0, '560.1'), 'win32', 'x64').backend, 'cpu');
  assert.equal(chooseTorchBackend(gpu(6.1, '472.12'), 'win32', 'x64').backend, 'cpu');
  assert.equal(chooseTorchBackend(gpu(3.5), 'win32', 'x64').backend, 'cpu');
  assert.equal(chooseTorchBackend(gpu(null), 'win32', 'x64').backend, 'cu126');
});

test('tqdm progress parsing', () => {
  assert.equal(parseTqdmPercent(' 42%|████▏     | 21/50 [00:03<00:04]'), 42);
  assert.equal(parseTqdmPercent('\r 10%|█ | 1/10\r 20%|██ | 2/10'), 20);
  assert.equal(parseTqdmPercent('no progress here'), null);
});

test('export file names and descriptions', () => {
  const stems = [
    { id: 'vocals', path: 'v.flac', gain: 0 },
    { id: 'instrumental', path: 'i.flac', gain: 1 },
  ];
  const req = { title: 'Ma chanson: live?', artist: 'X', stems, semitones: -2, tempo: 0.9, format: 'mp3' };
  assert.equal(exporter.describe(req), 'karaoké, -2 demi-tons, tempo 90 %');
  assert.equal(exporter.defaultMixName(req), 'Ma chanson_ live_ (karaoké, -2 demi-tons, tempo 90 %).mp3');
  assert.equal(exporter.safeFileName('a<b>c. '), 'a_b_c');
  const items = exporter.buildItems(req, 'C:\\out\\x.mp3');
  assert.equal(items.length, 1);
  assert.equal(items[0].stems.length, 2);
  const per = exporter.buildItems({ ...req, mode: 'stems' }, 'C:\\out');
  assert.equal(per.length, 1, 'muted stems are not exported');
  assert.match(per[0].outPath, /Musique|Instrumental/);
  assert.equal(exporter.describe({ stems: [{ id: 'mix', gain: 1 }], semitones: 0, tempo: 1 }), '');
});

test('settings persist and default data folder', () => {
  const dir = tmp();
  const s = new Settings(dir);
  assert.equal(s.dataDir, path.join(dir, 'karaoke-data'));
  s.update({ quality: 'standard', unknownKey: 1 });
  const again = new Settings(dir);
  assert.equal(again.get('quality'), 'standard');
  assert.equal(again.get('unknownKey'), undefined);
});

test('cached stems detection', () => {
  const dir = tmp();
  assert.equal(stemsIn(dir, 'karaoke'), null);
  for (const id of ['vocals', 'instrumental']) fs.writeFileSync(path.join(dir, `${id}.flac`), Buffer.alloc(2048));
  assert.deepEqual(Object.keys(stemsIn(dir, 'karaoke')), ['vocals', 'instrumental']);
  assert.equal(stemsIn(dir, 'full'), null);
});

test('ffmpeg encode → decode round trip', async () => {
  const dir = tmp();
  const sr = 44100;
  const L = new Float32Array(sr);
  const R = new Float32Array(sr);
  for (let i = 0; i < sr; i++) {
    L[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / sr);
    R[i] = 2; // out of range: must be clamped
  }
  const out = path.join(dir, 'test é.wav');
  await encodeFloat({ L, R, sampleRate: sr, outPath: out, format: 'wav', metadata: { title: 'Té"st' } });
  assert.ok(fs.existsSync(out));
  assert.ok(!fs.existsSync(`${out}.part.wav`));
  const [dl, dr] = await decodeToFloat(out, sr);
  assert.equal(dl.length, sr);
  assert.ok(Math.abs(dl[1000] - L[1000]) < 1e-3);
  assert.ok(dr[500] <= 1 && dr[500] > 0.99);
  const mp3 = path.join(dir, 'test.mp3');
  await encodeFloat({ L, R: L, sampleRate: sr, outPath: mp3, format: 'mp3', bitrate: 192 });
  assert.ok(fs.statSync(mp3).size > 10000);
});

test('best cached separation: best quality first, then full before karaoke', async () => {
  const { Engine } = require('../src/main/engine');
  const dataDir = tmp();
  const engine = new Engine({ dataDir, pythonDir: '.', ffmpeg: 'ffmpeg' });
  const song = path.join(dataDir, 'song.mp3');
  fs.writeFileSync(song, 'fake mp3 content');
  const { hash } = await engine.findCached(song, 'karaoke');
  const put = (quality, ids) => {
    const dir = path.join(dataDir, 'cache', hash, quality);
    fs.mkdirSync(dir, { recursive: true });
    for (const id of ids) fs.writeFileSync(path.join(dir, `${id}.flac`), Buffer.alloc(2048));
  };
  assert.equal(await engine.findBestCached(song), null);
  put('fast', ['vocals', 'instrumental', 'drums', 'bass', 'other']);
  let best = await engine.findBestCached(song);
  assert.deepEqual([best.quality, best.mode], ['fast', 'full']);
  put('best', ['vocals', 'instrumental']); // "Améliorer" in karaoke mode
  best = await engine.findBestCached(song);
  assert.deepEqual([best.quality, best.mode], ['best', 'karaoke']);
  put('best', ['drums', 'bass', 'other']);
  best = await engine.findBestCached(song);
  assert.deepEqual([best.quality, best.mode], ['best', 'full']);
});

test('application location per system (portable settings)', () => {
  const { appLocationDir } = require('../src/main/settings');
  assert.equal(appLocationDir({ platform: 'win32', execPath: String.raw`C:\Apps\Karaoke\Karaoke.exe`, env: {} }), String.raw`C:\Apps\Karaoke`);
  assert.equal(
    appLocationDir({ platform: 'win32', execPath: String.raw`C:\Temp\x\Karaoke.exe`, env: { PORTABLE_EXECUTABLE_DIR: String.raw`D:\Usb` } }),
    String.raw`D:\Usb`,
  );
  assert.equal(appLocationDir({ platform: 'darwin', execPath: '/Users/a/Apps/Karaoke.app/Contents/MacOS/Karaoke', env: {} }), '/Users/a/Apps');
  assert.equal(appLocationDir({ platform: 'linux', execPath: '/tmp/.mount_abc/karaoke', env: { APPIMAGE: '/home/a/Karaoke.AppImage' } }), '/home/a');
  assert.equal(appLocationDir({ platform: 'linux', execPath: '/opt/karaoke/karaoke', env: {} }), '/opt/karaoke');
});

test('settings next to the app unless installer-managed or not writable', () => {
  const { resolveBaseDir } = require('../src/main/settings');
  const appData = tmp();
  const fakeApp = { isPackaged: true, getAppPath: () => '', getPath: () => appData };
  const portable = tmp();
  const exe = path.join(portable, 'Karaoke.exe');
  assert.equal(resolveBaseDir(fakeApp, { platform: 'win32', execPath: exe, env: {} }), portable);
  const installed = tmp();
  fs.writeFileSync(path.join(installed, 'Uninstall Karaoke.exe'), '');
  assert.equal(resolveBaseDir(fakeApp, { platform: 'win32', execPath: path.join(installed, 'Karaoke.exe'), env: {} }), path.join(appData, 'Karaoke'));
  assert.equal(resolveBaseDir(fakeApp, { env: { KARAOKE_BASE_DIR: '/some/base' } }), '/some/base');
});

test('download assets per system', () => {
  const { ffmpegAsset } = require('../src/main/tools');
  const { uvAssetUrl } = require('../src/main/engine');
  const { chooseTorchBackend, torchIndexUrl } = require('../src/main/gpu');
  assert.match(ffmpegAsset('darwin', 'arm64').url, /ffmpeg-darwin-arm64\.gz$/);
  assert.equal(ffmpegAsset('win32', 'x64').exeName, 'ffmpeg.exe');
  assert.equal(ffmpegAsset('linux', 'x64').exeName, 'ffmpeg');
  assert.equal(ffmpegAsset('freebsd', 'x64'), null);
  assert.match(uvAssetUrl('linux', 'x64'), /x86_64-unknown-linux-gnu\.tar\.gz$/);
  assert.match(uvAssetUrl('darwin', 'x64'), /x86_64-apple-darwin\.tar\.gz$/);
  assert.equal(chooseTorchBackend(null, 'darwin', 'arm64').backend, 'mps');
  assert.equal(torchIndexUrl('mps'), null);
  assert.equal(chooseTorchBackend({ name: 'RTX', driver: '580.1', computeCap: 8.6 }, 'linux', 'x64').backend, 'cu126');
});
