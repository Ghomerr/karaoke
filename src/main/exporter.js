// Builds export jobs and runs them in a worker thread.

const fs = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');

const STEM_LABELS = {
  mix: 'Original',
  vocals: 'Voix',
  instrumental: 'Instrumental',
  drums: 'Batterie',
  bass: 'Basse',
  other: 'Autres instruments',
};

/** Removes characters that are invalid in Windows file names. */
function safeFileName(name) {
  return String(name)
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim()
    .slice(0, 150) || 'export';
}

function formatSemitones(n) {
  if (n === 0) return '';
  return `${n > 0 ? '+' : ''}${n} demi-ton${Math.abs(n) > 1 ? 's' : ''}`;
}

/** Human description of the settings, used in file names and tags. */
function describe({ stems, semitones, tempo }) {
  const parts = [];
  const vocals = stems.find((s) => s.id === 'vocals');
  const active = stems.filter((s) => s.gain > 0);
  if (vocals && vocals.gain === 0) parts.push('karaoké');
  else if (vocals && active.length === 1) parts.push('voix seule');
  else if (stems.some((s) => s.gain === 0)) parts.push('mix perso');
  if (semitones) parts.push(formatSemitones(semitones));
  if (tempo !== 1) parts.push(`tempo ${Math.round(tempo * 100)} %`);
  return parts.join(', ');
}

/** Default output file name for a mix export. */
function defaultMixName(req) {
  const d = describe(req);
  const ext = req.format === 'wav' ? 'wav' : 'mp3';
  return `${safeFileName(d ? `${req.title} (${d})` : `${req.title} (copie)`)}.${ext}`;
}

/** Returns dir/base.ext, or dir/base (2).ext… if the file already exists. */
function uniquePath(dir, base, ext) {
  let candidate = path.join(dir, `${base}.${ext}`);
  for (let i = 2; fs.existsSync(candidate); i++) candidate = path.join(dir, `${base} (${i}).${ext}`);
  return candidate;
}

/**
 * Creates the job items.
 * req = { title, artist, stems:[{id,path,gain}], semitones, tempo, format, mode:'mix'|'stems' }
 * target = output file (mix) or output folder (stems)
 */
function buildItems(req, target) {
  const ext = req.format === 'wav' ? 'wav' : 'mp3';
  const comment = [formatSemitones(req.semitones), req.tempo !== 1 ? `tempo ${Math.round(req.tempo * 100)} %` : '']
    .filter(Boolean)
    .join(', ');
  const baseMeta = { artist: req.artist || '', comment: comment ? `Karaoke : ${comment}` : 'Karaoke' };
  if (req.mode === 'stems') {
    const settingsText = [formatSemitones(req.semitones), req.tempo !== 1 ? `tempo ${Math.round(req.tempo * 100)} %` : '']
      .filter(Boolean)
      .join(', ');
    return req.stems
      .filter((s) => s.gain > 0)
      .map((s) => {
        const label = STEM_LABELS[s.id] || s.id;
        const base = safeFileName(`${req.title} - ${label}${settingsText ? ` (${settingsText})` : ''}`);
        return {
          outPath: uniquePath(target, base, ext),
          metadata: { ...baseMeta, title: `${req.title} (${label})` },
          stems: [{ path: s.path, gain: 1 }],
        };
      });
  }
  const d = describe(req);
  return [
    {
      outPath: target,
      metadata: { ...baseMeta, title: d ? `${req.title} (${d})` : req.title },
      stems: req.stems.map((s) => ({ path: s.path, gain: s.gain })),
    },
  ];
}

/**
 * Runs an export. Returns { promise, cancel }.
 * onProgress({ fraction, label })
 */
function runExport({ items, semitones, tempo, formant, format, bitrate, ffmpeg, wasmPath, workerPath }, onProgress) {
  const worker = new Worker(workerPath, {
    workerData: { items, semitones, tempo, formant, format, bitrate, ffmpeg, wasmPath },
  });
  let cancelled = false;
  const promise = new Promise((resolve, reject) => {
    worker.on('message', (m) => {
      if (m.type === 'progress') onProgress(m);
      else if (m.type === 'done') resolve(m.outputs);
      else if (m.type === 'error') reject(new Error(m.message));
    });
    worker.on('error', reject);
    worker.on('exit', (code) => {
      if (cancelled) reject(Object.assign(new Error('Export annulé'), { cancelled: true }));
      else if (code !== 0) reject(new Error(`L’export s’est arrêté (code ${code})`));
    });
  });
  return {
    promise,
    cancel: () => {
      cancelled = true;
      worker.terminate();
    },
  };
}

module.exports = { buildItems, defaultMixName, describe, safeFileName, runExport, STEM_LABELS };
