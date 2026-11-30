const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  scanGames: (force = false) => ipcRenderer.invoke('scan-games', force),
  launchGame: (gameId, exePath = null) => ipcRenderer.invoke('launch-game', gameId, exePath),
  openGameFolder: (gameId) => ipcRenderer.invoke('open-game-folder', gameId),
  loadCoverImage: (gameId, kind = 'cover') => ipcRenderer.invoke('load-cover-image', gameId, kind),
  loadExeIcon: (gameId) => ipcRenderer.invoke('load-exe-icon', gameId),
  runUninstaller: (gameId) => ipcRenderer.invoke('run-uninstaller', gameId),
  getAllMetadata: () => ipcRenderer.invoke('get-all-metadata'),
  editGameMetadata: (gameName, metadata) => ipcRenderer.invoke('edit-game-metadata', gameName, metadata),
  // Config management
  getConfig: () => ipcRenderer.invoke('get-config'),
  addFolder: () => ipcRenderer.invoke('add-folder'),
  removeFolder: (folderPath) => ipcRenderer.invoke('remove-folder', folderPath),
  // Events
  onGameSize: (callback) => {
    const listener = (event, payload) => callback(payload);
    ipcRenderer.on('game-size', listener);
    return () => ipcRenderer.removeListener('game-size', listener);
  },
});
