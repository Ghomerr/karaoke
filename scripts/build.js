// Builds the application packages into dist/ for the current system
// (see electron-builder.yml). Extra arguments are passed to electron-builder,
// e.g. `npm run dist -- --mac --arm64`. Locally, download caches are kept inside
// the project (.cache/).
// On macOS CI machines, creating the disk image sometimes fails because
// `hdiutil` cannot detach it ("Resource busy"): the build is then retried.
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const root = path.join(__dirname, '..');
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
if (!process.env.CI) {
  env.ELECTRON_BUILDER_CACHE = path.join(root, '.cache', 'electron-builder');
  env.ELECTRON_CACHE = path.join(root, '.cache', 'electron');
}

const cli = path.join(root, 'node_modules', 'electron-builder', 'cli.js');
const attempts = process.env.CI && process.platform === 'darwin' ? 3 : 1;
let status = 1;
for (let i = 1; i <= attempts; i++) {
  const res = spawnSync(process.execPath, [cli, '--publish', 'never', ...process.argv.slice(2)], { cwd: root, env, stdio: 'inherit' });
  status = res.status ?? 1;
  if (status === 0) break;
  if (i < attempts) {
    console.log(`\nÉchec de la construction (essai ${i}/${attempts}), nouvel essai dans 20 s…\n`);
    spawnSync(process.platform === 'win32' ? 'timeout' : 'sleep', ['20'], { stdio: 'ignore', shell: process.platform === 'win32' });
  }
}
process.exit(status);
