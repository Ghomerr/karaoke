// Builds the application packages into dist/ for the current system
// (see electron-builder.yml). Extra arguments are passed to electron-builder,
// e.g. `npm run dist -- --mac --arm64`. Locally, download caches are kept inside
// the project (.cache/).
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
const res = spawnSync(process.execPath, [cli, '--publish', 'never', ...process.argv.slice(2)], { cwd: root, env, stdio: 'inherit' });
process.exit(res.status ?? 1);
