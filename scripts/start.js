// Starts the app in development.
// Removes variables injected by some hosts that would break Electron:
// - ELECTRON_RUN_AS_NODE (makes Electron behave like plain Node.js)
// - NODE_OPTIONS / VSCODE_INSPECTOR_OPTIONS (VS Code "Auto Attach": the
//   Electron process would open a debugger and wait without showing a window)
const { spawn } = require('node:child_process');
const path = require('node:path');

const env = { ...process.env };
for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'VSCODE_INSPECTOR_OPTIONS']) delete env[key];

console.log('Lancement de Karaoké…');
const child = spawn(require('electron'), [path.join(__dirname, '..'), ...process.argv.slice(2)], { stdio: 'inherit', env });
child.on('error', (err) => {
  console.error('Impossible de lancer Electron :', err.message);
  process.exit(1);
});
child.on('close', (code) => process.exit(code ?? 0));
