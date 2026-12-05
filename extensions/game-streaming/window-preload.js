// Preload for the extension's own windows (the host's hidden capture window
// and the client's stream window): one message channel to main.js, nothing else.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('gsBridge', {
  send: (msg) => ipcRenderer.send('gs', msg),
  on: (callback) => {
    ipcRenderer.on('gs', (event, msg) => callback(msg));
  },
});
