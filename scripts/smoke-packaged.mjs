// Test of the PACKAGED application (dist/, after `npm run dist`): runs the real
// executable with --smoke-test, which loads the interface and the audio engine,
// downloads FFmpeg into a temporary data folder and exports a short file with
// pitch/tempo changes (see runSmokeTest in src/main/main.js).
// This is what checks, in CI, the systems that cannot be tested by hand (Mac, Linux).
// On Mac, the (ad hoc) signature of the application is verified too.
//
// Usage: node scripts/smoke-packaged.mjs
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const dirs = fs.existsSync(DIST)
  ? fs.readdirSync(DIST).map((d) => path.join(DIST, d)).filter((d) => fs.statSync(d).isDirectory())
  : [];

function find() {
  if (process.platform === 'win32') {
    const dir = dirs.find((d) => path.basename(d) === 'win-unpacked');
    return dir && { exe: path.join(dir, 'Karaoke.exe') };
  }
  if (process.platform === 'darwin') {
    for (const dir of dirs.filter((d) => path.basename(d).startsWith('mac'))) {
      const app = fs.readdirSync(dir).find((f) => f.endsWith('.app'));
      if (!app) continue;
      const bundle = path.join(dir, app);
      const macos = path.join(bundle, 'Contents', 'MacOS');
      return { exe: path.join(macos, fs.readdirSync(macos)[0]), bundle };
    }
    return null;
  }
  // The AppImage file itself (what users download), else the unpacked folder.
  const appImage = fs.existsSync(DIST) && fs.readdirSync(DIST).find((f) => f.endsWith('.AppImage'));
  if (appImage) {
    const file = path.join(DIST, appImage);
    fs.chmodSync(file, 0o755);
    return { exe: file };
  }
  const dir = dirs.find((d) => path.basename(d) === 'linux-unpacked');
  return dir && { exe: path.join(dir, 'karaoke') };
}

const found = find();
if (!found || !fs.existsSync(found.exe)) {
  console.error(`Application packagée introuvable dans ${DIST} : lancer d'abord npm run dist`);
  process.exit(1);
}
console.log(`Application : ${found.exe}`);

if (found.bundle) {
  const sig = spawnSync('codesign', ['--verify', '--deep', '--strict', '--verbose=2', found.bundle], { encoding: 'utf8' });
  console.log((sig.stdout + sig.stderr).trim());
  if (sig.status !== 0) {
    console.error('Signature de l’application invalide');
    process.exit(1);
  }
}

// Empty settings / data folder: behaves like a first launch.
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'karaoke-smoke-'));
const env = { ...process.env, KARAOKE_BASE_DIR: base };
delete env.ELECTRON_RUN_AS_NODE; // set by VS Code: would make Electron run as plain Node
delete env.NODE_OPTIONS;
let cmd = found.exe;
let args = ['--smoke-test'];
if (process.platform === 'linux') {
  args.push('--no-sandbox'); // CI machines: no setuid sandbox
  if (!process.env.DISPLAY) {
    args = ['-a', cmd, ...args];
    cmd = 'xvfb-run';
  }
}
const run = spawnSync(cmd, args, { stdio: 'inherit', env, timeout: 10 * 60 * 1000 });
if (run.error) console.error(run.error.message);
fs.rmSync(base, { recursive: true, force: true });
console.log(run.status === 0 ? 'Test de l’application packagée : OK' : `Test de l’application packagée : ÉCHEC (code ${run.status})`);
process.exit(run.status === 0 ? 0 : 1);
