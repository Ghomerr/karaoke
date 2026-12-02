// Bridge between the page and the main process (sandboxed preload).
const { contextBridge, ipcRenderer, webUtils } = require('electron');

function subscribe(channel, cb) {
  const listener = (_e, payload) => cb(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('karaoke', {
  // files
  openAudioDialog: () => ipcRenderer.invoke('dialog:openAudio'),
  pathForFile: (file) => webUtils.getPathForFile(file),
  fileInfo: (p) => ipcRenderer.invoke('file:info', p),
  readFile: (p) => ipcRenderer.invoke('file:read', p),
  showItem: (p) => ipcRenderer.invoke('shell:showItem', p),
  // settings
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (partial) => ipcRenderer.invoke('settings:set', partial),
  chooseDataDir: () => ipcRenderer.invoke('dataDir:choose'),
  appInfo: () => ipcRenderer.invoke('app:info'),
  // separation engine
  engineStatus: () => ipcRenderer.invoke('engine:status'),
  installEngine: () => ipcRenderer.invoke('engine:install'),
  cancelEngine: () => ipcRenderer.invoke('engine:cancel'),
  onEngineProgress: (cb) => subscribe('engine:progress', cb),
  cachedStems: (p) => ipcRenderer.invoke('separation:cached', p),
  separate: (p, mode, quality) => ipcRenderer.invoke('separation:run', p, mode, quality),
  cancelSeparation: () => ipcRenderer.invoke('separation:cancel'),
  onSeparationProgress: (cb) => subscribe('separation:progress', cb),
  // downloadable components
  setupStatus: () => ipcRenderer.invoke('setup:status'),
  installFfmpeg: () => ipcRenderer.invoke('setup:installFfmpeg'),
  cancelSetup: () => ipcRenderer.invoke('setup:cancel'),
  onSetupProgress: (cb) => subscribe('setup:progress', cb),
  smokeReport: (report) => ipcRenderer.send('smoke:report', report),
  // export
  exportAudio: (req) => ipcRenderer.invoke('export:run', req),
  cancelExport: () => ipcRenderer.invoke('export:cancel'),
  onExportProgress: (cb) => subscribe('export:progress', cb),
});
