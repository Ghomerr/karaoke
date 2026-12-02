// Export worker (worker_threads): decodes the stems with ffmpeg, mixes them,
// applies pitch/tempo with Rubber Band in high-quality offline mode and
// encodes the result (MP3 or WAV) with ffmpeg.

import { parentPort, workerData } from 'node:worker_threads';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { loadRubberBand, offlineStretch } from '../shared/rubberband-core.mjs';

const require = createRequire(import.meta.url);
const { decodeToFloat, encodeFloat } = require('./ffmpeg.js');

const SAMPLE_RATE = 44100;

/**
 * job = {
 *   ffmpeg, wasmPath,
 *   semitones, tempo, formant, format: 'mp3'|'wav', bitrate,
 *   items: [{ outPath, metadata, stems: [{ path, gain }] }]
 * }
 */
async function run(job) {
  const progress = (fraction, label) => parentPort.postMessage({ type: 'progress', fraction, label });
  const rb = await loadRubberBand(await readFile(job.wasmPath));
  const decoded = new Map();
  const stretch = job.semitones !== 0 || job.tempo !== 1;
  const outputs = [];

  for (let k = 0; k < job.items.length; k++) {
    const item = job.items[k];
    const base = k / job.items.length;
    const span = 1 / job.items.length;
    const at = (f) => base + span * f;

    progress(at(0), 'Lecture des pistes…');
    const active = item.stems.filter((s) => s.gain > 0);
    if (!active.length) throw new Error('Toutes les pistes sont coupées : rien à exporter');
    let length = 0;
    for (const s of active) {
      if (!decoded.has(s.path)) decoded.set(s.path, await decodeToFloat(s.path, SAMPLE_RATE, job.ffmpeg));
      length = Math.max(length, decoded.get(s.path)[0].length);
    }

    progress(at(0.08), 'Mixage…');
    const L = new Float32Array(length);
    const R = new Float32Array(length);
    for (const s of active) {
      const [sl, sr] = decoded.get(s.path);
      const g = s.gain;
      for (let i = 0; i < sl.length; i++) {
        L[i] += sl[i] * g;
        R[i] += sr[i] * g;
      }
    }

    let out = [L, R];
    if (stretch) {
      out = offlineStretch(rb, [L, R], {
        sampleRate: SAMPLE_RATE,
        semitones: job.semitones,
        tempo: job.tempo,
        formant: job.formant,
        onProgress: (f) => progress(at(0.1 + 0.8 * f), 'Changement de tonalité / tempo (haute qualité)…'),
      });
    }

    progress(at(0.92), job.format === 'wav' ? 'Écriture du fichier WAV…' : 'Encodage MP3…');
    await encodeFloat(
      {
        L: out[0],
        R: out[1],
        sampleRate: SAMPLE_RATE,
        outPath: item.outPath,
        format: job.format,
        bitrate: job.bitrate,
        metadata: item.metadata,
      },
      job.ffmpeg,
    );
    outputs.push(item.outPath);
  }
  progress(1, 'Export terminé');
  return outputs;
}

run(workerData)
  .then((outputs) => parentPort.postMessage({ type: 'done', outputs }))
  .catch((err) => parentPort.postMessage({ type: 'error', message: err && err.message ? err.message : String(err) }));
