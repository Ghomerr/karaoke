// Real test of the separation engine (used by the CI on macOS and Linux):
// installs it in a temporary data folder (uv, Python, PyTorch, audio-separator,
// models), then separates a short generated clip in both qualities.
// Usage: node scripts/engine-smoke.js [dataDir]
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Engine } = require('../src/main/engine');

const ffmpeg = require('ffmpeg-static');
const dataDir = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'karaoke-engine-'));
const engine = new Engine({ dataDir, pythonDir: path.join(__dirname, '..', 'python'), ffmpeg });

let last = '';
const log = (p) => {
  if (p.label && p.label !== last) {
    last = p.label;
    console.log(`[${Math.round((p.fraction || 0) * 100)}%] ${p.label}`);
  }
  if (p.log && /error|erreur|warning|Calcul|Vérification|PyTorch|Carte/i.test(p.log)) console.log('   ', p.log.trim().slice(0, 400));
};

(async () => {
  console.log(`Dossier : ${dataDir}`);
  let t = Date.now();
  const status = await engine.install(log);
  console.log(`Installation : ${Math.round((Date.now() - t) / 1000)} s`, JSON.stringify(status));
  if (!status.installed) throw new Error('moteur non installé');

  // 12 s of "music": a chord plus a melody, mixed with noise.
  const clip = path.join(dataDir, 'clip.wav');
  execFileSync(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'sine=frequency=220:duration=12',
    '-f', 'lavfi', '-i', 'sine=frequency=330:duration=12',
    '-f', 'lavfi', '-i', 'anoisesrc=d=12:c=pink:a=0.05',
    '-filter_complex', 'amix=inputs=3', '-ac', '2', '-ar', '44100', clip,
  ]);

  for (const [mode, quality] of [['full', 'fast'], ['karaoke', 'best']]) {
    t = Date.now();
    const res = await engine.separate(clip, mode, { quality, onProgress: log });
    const ids = Object.keys(res.stems);
    for (const id of ids) {
      if (fs.statSync(res.stems[id]).size < 1024) throw new Error(`piste ${id} vide`); // near-silent stems compress to a few KB
    }
    console.log(`Séparation ${quality}/${mode} : ${Math.round((Date.now() - t) / 1000)} s, pistes : ${ids.join(', ')}`);
  }
  console.log('Moteur de séparation : OK');
})().catch((err) => {
  console.error('Moteur de séparation : ÉCHEC —', err.message);
  process.exit(1);
});
