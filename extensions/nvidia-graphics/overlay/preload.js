// Preload for the in-game overlay window (sandboxed): a tiny API over this
// window's own IPC channels, handled in overlay-window.js.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('nvOverlay', {
  getState: () => ipcRenderer.invoke('nvg-overlay:state'),
  update: (patch) => ipcRenderer.invoke('nvg-overlay:update', patch),
  close: () => ipcRenderer.send('nvg-overlay:close'),
  onShown: (cb) => ipcRenderer.on('nvg-overlay:shown', () => cb()),
});
