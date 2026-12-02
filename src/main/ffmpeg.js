// ffmpeg helpers: decoding to raw float PCM, encoding MP3/WAV, conversions.

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

// FFmpeg is not shipped with the app: it is downloaded into the data folder
// (see tools.js) and its path is set here by the main process.
let currentPath = null;

/** Sets the FFmpeg executable to use (null when it is not installed). */
function setFfmpegPath(p) {
  currentPath = p || null;
}

/** Path of the FFmpeg executable; throws a clear error when it is missing. */
function ffmpegPath() {
  if (!currentPath) {
    const e = new Error('FFmpeg n’est pas encore installé : ouvrez « Composants » pour le télécharger.');
    e.code = 'FFMPEG_MISSING';
    throw e;
  }
  return currentPath;
}

/** Runs ffmpeg with args; rejects with the end of stderr on failure. */
function runFfmpeg(args, { ffmpeg = ffmpegPath(), stdin = null, onStderr = null } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpeg, ['-hide_banner', '-nostdin', '-y', ...args], { windowsHide: true });
    let err = '';
    proc.stderr.on('data', (d) => {
      const s = d.toString();
      err = (err + s).slice(-4000);
      if (onStderr) onStderr(s);
    });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg a échoué (code ${code}) : ${err.trim().split('\n').slice(-3).join(' ')}`));
    });
    if (stdin) {
      // If ffmpeg exits early, writing to its stdin fails (EPIPE/EOF): the exit
      // code and stderr then report the real error.
      proc.stdin.on('error', () => {});
      stdin.on('error', () => {});
      stdin.pipe(proc.stdin);
    }
  });
}

/**
 * Decodes any audio file to planar stereo Float32 at `sampleRate`.
 * @returns {Promise<Float32Array[]>} [L, R]
 */
function decodeToFloat(file, sampleRate = 44100, ffmpeg = ffmpegPath()) {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      ffmpeg,
      ['-hide_banner', '-nostdin', '-i', file, '-vn', '-f', 'f32le', '-acodec', 'pcm_f32le', '-ac', '2', '-ar', String(sampleRate), 'pipe:1'],
      { windowsHide: true },
    );
    const parts = [];
    let size = 0;
    let err = '';
    proc.stdout.on('data', (d) => {
      parts.push(d);
      size += d.length;
    });
    proc.stderr.on('data', (d) => {
      err = (err + d.toString()).slice(-4000);
    });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`Lecture impossible de ${path.basename(file)} : ${err.trim().split('\n').slice(-2).join(' ')}`));
        return;
      }
      const buf = Buffer.concat(parts, size);
      const frames = Math.floor(buf.length / 8);
      const interleaved = new Float32Array(buf.buffer, buf.byteOffset, frames * 2);
      const L = new Float32Array(frames);
      const R = new Float32Array(frames);
      for (let i = 0; i < frames; i++) {
        L[i] = interleaved[2 * i];
        R[i] = interleaved[2 * i + 1];
      }
      resolve([L, R]);
    });
  });
}

/** Interleaves planar stereo into a Buffer of float32 little-endian samples, clamped to [-1, 1]. */
function interleave(L, R) {
  const out = new Float32Array(L.length * 2);
  for (let i = 0; i < L.length; i++) {
    const l = L[i];
    const r = R[i];
    out[2 * i] = l > 1 ? 1 : l < -1 ? -1 : l;
    out[2 * i + 1] = r > 1 ? 1 : r < -1 ? -1 : r;
  }
  return Buffer.from(out.buffer);
}

/**
 * Encodes planar stereo float PCM to a file (mp3 or wav).
 * @param {object} o { L, R, sampleRate, outPath, format: 'mp3'|'wav', bitrate, metadata }
 */
async function encodeFloat({ L, R, sampleRate, outPath, format = 'mp3', bitrate = 192, metadata = {} }, ffmpeg = ffmpegPath()) {
  const meta = [];
  for (const [k, v] of Object.entries(metadata)) {
    if (v !== undefined && v !== null && v !== '') meta.push('-metadata', `${k}=${v}`);
  }
  const codec =
    format === 'wav'
      ? ['-c:a', 'pcm_s16le']
      : ['-c:a', 'libmp3lame', '-b:a', `${bitrate}k`, '-id3v2_version', '3'];
  // Write to a temporary file first so a failed export never leaves a broken file.
  const tmp = `${outPath}.part${path.extname(outPath)}`;
  const { Readable } = require('node:stream');
  const data = interleave(L, R);
  const CHUNK = 1 << 20;
  const stream = Readable.from(
    (function* () {
      for (let i = 0; i < data.length; i += CHUNK) yield data.subarray(i, i + CHUNK);
    })(),
  );
  try {
    await runFfmpeg(['-f', 'f32le', '-ar', String(sampleRate), '-ac', '2', '-i', 'pipe:0', ...meta, ...codec, tmp], {
      ffmpeg,
      stdin: stream,
    });
    fs.rmSync(outPath, { force: true });
    fs.renameSync(tmp, outPath);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/** Converts any audio file to 44.1 kHz stereo 16-bit WAV (input for the separation). */
function toWav(input, output, ffmpeg = ffmpegPath()) {
  return runFfmpeg(['-i', input, '-vn', '-ac', '2', '-ar', '44100', '-c:a', 'pcm_s16le', output], { ffmpeg });
}

/** Reads the title/artist tags of a file (best effort). */
function readTags(file, ffmpeg = currentPath) {
  return new Promise((resolve) => {
    if (!ffmpeg) return resolve({}); // no FFmpeg yet: the file name is used as title
    const proc = spawn(ffmpeg, ['-hide_banner', '-nostdin', '-i', file, '-f', 'ffmetadata', '-'], { windowsHide: true });
    let out = '';
    proc.stdout.on('data', (d) => (out += d.toString('utf8')));
    proc.on('error', () => resolve({}));
    proc.on('close', () => {
      const tags = {};
      for (const line of out.split(/\r?\n/)) {
        const m = /^([a-zA-Z_]+)=(.*)$/.exec(line);
        if (m) tags[m[1].toLowerCase()] = m[2];
      }
      resolve(tags);
    });
  });
}

module.exports = { ffmpegPath, setFfmpegPath, runFfmpeg, decodeToFloat, encodeFloat, interleave, toWav, readTags };
