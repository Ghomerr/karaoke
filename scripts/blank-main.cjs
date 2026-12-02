// Minimal Electron main used by scripts/make-icon.mjs.
const { app, BrowserWindow } = require('electron');
app.whenReady().then(() => {
  const w = new BrowserWindow({ width: 256, height: 256, show: true, transparent: true, frame: false, skipTaskbar: true });
  w.loadURL('about:blank');
});
