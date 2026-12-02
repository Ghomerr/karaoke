// Downloadable components that are not shipped with the application:
// FFmpeg (audio decoding / MP3 encoding). It is downloaded on first launch
// into the data folder chosen by the user, from the builds published by the
// ffmpeg-static project (one binary per platform, GPL-3.0).

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { pipeline } = require('node:stream/promises');
const { Readable, Transform } = require('node:stream');

const FFMPEG_RELEASE = 'b6.1.1';
const FFMPEG_BASE = `https://github.com/eugeneware/ffmpeg-static/releases/download/${FFMPEG_RELEASE}`;

// Compressed download sizes (bytes), shown before downloading.
const FFMPEG_SIZES = {
  'win32-x64': 29581307,
  'darwin-x64': 25296431,
  'darwin-arm64': 19246198,
  'linux-x64': 29354986,
  'linux-arm64': 25568691,
};

/** Download information for the FFmpeg build of a platform, or null if unsupported. */
function ffmpegAsset(platform = process.platform, arch = process.arch) {
  const key = `${platform}-${arch}`;
  if (!FFMPEG_SIZES[key]) return null;
  return {
    key,
    url: `${FFMPEG_BASE}/ffmpeg-${key}.gz`,
    licenseUrl: `${FFMPEG_BASE}/ffmpeg-${key}.LICENSE`,
    size: FFMPEG_SIZES[key],
    exeName: platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg',
  };
}

/** Runs `ffmpeg -version`; resolves to the first line, or null if it does not work. */
function probeFfmpeg(exe) {
  return new Promise((resolve) => {
    if (!exe || !fs.existsSync(exe)) return resolve(null);
    execFile(exe, ['-hide_banner', '-version'], { timeout: 15000, windowsHide: true }, (err, stdout) => {
      if (err) return resolve(null);
      resolve(String(stdout).split(/\r?\n/)[0] || 'ffmpeg');
    });
  });
}

/**
 * Downloads a URL to a file, reporting progress. Supports cancellation
 * through an AbortSignal. `transform` (optional) is applied to the stream.
 */
async function download(url, dest, { onProgress = () => {}, signal, gunzip = false, expectedSize = 0 } = {}) {
  const res = await fetch(url, { redirect: 'follow', signal });
  if (!res.ok || !res.body) throw new Error(`Téléchargement impossible (HTTP ${res.status}) : ${url}`);
  const total = Number(res.headers.get('content-length')) || expectedSize || 0;
  let received = 0;
  let last = 0;
  const counter = new Transform({
    transform(chunk, _enc, cb) {
      received += chunk.length;
      const now = Date.now();
      if (now - last > 200) {
        last = now;
        onProgress({ received, total });
      }
      cb(null, chunk);
    },
  });
  const tmp = `${dest}.download`;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    const stages = [Readable.fromWeb(res.body), counter];
    if (gunzip) stages.push(zlib.createGunzip());
    stages.push(fs.createWriteStream(tmp));
    await pipeline(stages, { signal });
    onProgress({ received, total: total || received });
    fs.rmSync(dest, { force: true });
    fs.renameSync(tmp, dest);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    if (signal && signal.aborted) {
      const e = new Error('Téléchargement annulé');
      e.cancelled = true;
      throw e;
    }
    throw err;
  }
}

class Tools {
  /** @param {string} dataDir data folder chosen by the user */
  constructor(dataDir, { platform = process.platform, arch = process.arch } = {}) {
    this.dataDir = dataDir;
    this.platform = platform;
    this.asset = ffmpegAsset(platform, arch);
    this.dir = path.join(dataDir, 'tools');
    this.ffmpegPath = path.join(this.dir, this.asset ? this.asset.exeName : 'ffmpeg');
    this.controller = null;
  }

  /** True if the FFmpeg binary is present (quick check, no execution). */
  get ffmpegPresent() {
    try {
      return fs.statSync(this.ffmpegPath).size > 1024 * 1024;
    } catch {
      return false;
    }
  }

  /** Status of the downloadable components, for the setup screen. */
  status() {
    return {
      ffmpeg: {
        installed: this.ffmpegPresent,
        path: this.ffmpegPath,
        size: this.asset ? this.asset.size : null,
        supported: !!this.asset,
      },
    };
  }

  /** Downloads FFmpeg. onProgress({ received, total }). */
  async installFfmpeg(onProgress = () => {}) {
    if (!this.asset) throw new Error(`FFmpeg n’est pas disponible pour ce système (${process.platform}-${process.arch})`);
    this.controller = new AbortController();
    const { signal } = this.controller;
    try {
      await download(this.asset.url, this.ffmpegPath, { onProgress, signal, gunzip: true, expectedSize: this.asset.size });
      if (this.platform !== 'win32') fs.chmodSync(this.ffmpegPath, 0o755);
      if (this.platform === 'darwin') {
        // Apple Silicon refuses unsigned binaries: sign it locally ("ad hoc")
        // before its first run (macOS caches the verdict).
        await new Promise((resolve) => execFile('codesign', ['--force', '-s', '-', this.ffmpegPath], () => resolve()));
      }
      const version = await probeFfmpeg(this.ffmpegPath);
      if (!version) {
        fs.rmSync(this.ffmpegPath, { force: true });
        throw new Error('FFmpeg a été téléchargé mais ne démarre pas sur ce système');
      }
      // License text of this build, kept next to the binary.
      try {
        await download(this.asset.licenseUrl, path.join(this.dir, 'ffmpeg-LICENSE.txt'), { signal });
      } catch {
        /* not essential */
      }
      return version;
    } finally {
      this.controller = null;
    }
  }

  cancel() {
    if (this.controller) this.controller.abort();
  }
}

module.exports = { Tools, ffmpegAsset, probeFfmpeg, download, FFMPEG_RELEASE };
