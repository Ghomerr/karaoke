// Dev helper: installs the separation engine without Electron.
// Usage: node scripts/install-engine.js [dataDir]
const path = require('node:path');
const { Engine } = require('../src/main/engine');
const ffmpeg = require('ffmpeg-static');

const dataDir = process.argv[2] || path.join(__dirname, '..', 'karaoke-data');
const engine = new Engine({ dataDir, pythonDir: path.join(__dirname, '..', 'python'), ffmpeg });
let last = '';
engine
  .install((p) => {
    if (p.label && p.label !== last) {
      last = p.label;
      console.log(`[${Math.round((p.fraction || 0) * 100)}%] ${p.label}`);
    }
    if (p.log) console.log('   ', p.log.trim().slice(0, 300));
  })
  .then((s) => console.log('OK', JSON.stringify(s)))
  .catch((e) => {
    console.error('ECHEC', e.message);
    process.exit(1);
  });
