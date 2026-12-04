const { contextBridge, ipcRenderer } = require('electron');

// The accent colour, passed in by the main process so the page can use it before first paint.
const accentArg = process.argv.find(a => a.startsWith('--accent='));

contextBridge.exposeInMainWorld('api', {
  initialAccent: accentArg ? accentArg.slice('--accent='.length) : null,
  accentGet: () => ipcRenderer.invoke('accent-get'),
  accentSet: (color) => ipcRenderer.invoke('accent-set', color),
  scanGames: (force = false) => ipcRenderer.invoke('scan-games', force),
  launchGame: (gameId, exePath = null) => ipcRenderer.invoke('launch-game', gameId, exePath),
  openGameFolder: (gameId) => ipcRenderer.invoke('open-game-folder', gameId),
  loadCoverImage: (gameId, kind = 'cover') => ipcRenderer.invoke('load-cover-image', gameId, kind),
  loadExeIcon: (gameId) => ipcRenderer.invoke('load-exe-icon', gameId),
  runUninstaller: (gameId) => ipcRenderer.invoke('run-uninstaller', gameId),
  getAllMetadata: () => ipcRenderer.invoke('get-all-metadata'),
  editGameMetadata: (gameId, metadata) => ipcRenderer.invoke('edit-game-metadata', gameId, metadata),
  // Config management
  getConfig: () => ipcRenderer.invoke('get-config'),
  addFolder: () => ipcRenderer.invoke('add-folder'),
  removeFolder: (folderPath) => ipcRenderer.invoke('remove-folder', folderPath),
  // Local AI genre detection
  aiGetSettings: () => ipcRenderer.invoke('ai-get-settings'),
  aiSaveSettings: (settings) => ipcRenderer.invoke('ai-save-settings', settings),
  aiListModels: (endpoint) => ipcRenderer.invoke('ai-list-models', endpoint),
  aiClassifyGame: (gameId) => ipcRenderer.invoke('ai-classify-game', gameId),
  onGameGenres: (callback) => {
    const listener = (event, payload) => callback(payload);
    ipcRenderer.on('game-genres', listener);
    return () => ipcRenderer.removeListener('game-genres', listener);
  },
  onAiStatus: (callback) => {
    const listener = (event, payload) => callback(payload);
    ipcRenderer.on('ai-status', listener);
    return () => ipcRenderer.removeListener('ai-status', listener);
  },
  // Events
  onGameSize: (callback) => {
    const listener = (event, payload) => callback(payload);
    ipcRenderer.on('game-size', listener);
    return () => ipcRenderer.removeListener('game-size', listener);
  },
  createShortcut: (gameId) => ipcRenderer.invoke('create-shortcut', gameId),
  onShortcutLaunch: (callback) => {
    const listener = (event, payload) => callback(payload);
    ipcRenderer.on('shortcut-launch', listener);
    return () => ipcRenderer.removeListener('shortcut-launch', listener);
  },
  listsGet: () => ipcRenderer.invoke('lists-get'),
  listsSave: (lists) => ipcRenderer.invoke('lists-save', lists),
  exportLibrary: (uiSettings) => ipcRenderer.invoke('library-export', uiSettings),
  importLibrary: (uiSettings) => ipcRenderer.invoke('library-import', uiSettings),
  chooseCover: (gameId) => ipcRenderer.invoke('cover-choose', gameId),
  resetCover: (gameId) => ipcRenderer.invoke('cover-reset', gameId),
  savesGet: (gameId) => ipcRenderer.invoke('saves-get', gameId),
  savesOpen: (gameId, folderPath) => ipcRenderer.invoke('saves-open', gameId, folderPath),
  savesChoose: (gameId) => ipcRenderer.invoke('saves-choose', gameId),
  savesReset: (gameId) => ipcRenderer.invoke('saves-reset', gameId),
  savesBackup: (gameId) => ipcRenderer.invoke('saves-backup', gameId),
  savesListBackups: (gameId) => ipcRenderer.invoke('saves-list-backups', gameId),
  savesRestore: (gameId, name) => ipcRenderer.invoke('saves-restore', gameId, name),
  savesOpenBackups: (gameId) => ipcRenderer.invoke('saves-open-backups', gameId),
  saveBackupDirGet: () => ipcRenderer.invoke('save-backup-dir-get'),
  saveBackupDirChoose: () => ipcRenderer.invoke('save-backup-dir-choose'),
  saveBackupDirReset: () => ipcRenderer.invoke('save-backup-dir-reset'),
  collectionsGet: () => ipcRenderer.invoke('collections-get'),
  collectionsSave: (collections) => ipcRenderer.invoke('collections-save', collections),
  // Controller compatibility layer
  controllerGet: () => ipcRenderer.invoke('controller-get'),
  controllerSave: (settings) => ipcRenderer.invoke('controller-save', settings),
  controllerGameGet: (gameId) => ipcRenderer.invoke('controller-game-get', gameId),
  controllerGameSave: (gameId, setting) => ipcRenderer.invoke('controller-game-save', gameId, setting),
  controllerPreview: (on) => ipcRenderer.invoke('controller-preview', on),
  onControllerStatus: (callback) => {
    const listener = (event, payload) => callback(payload);
    ipcRenderer.on('controller-status', listener);
    return () => ipcRenderer.removeListener('controller-status', listener);
  },
  onControllerState: (callback) => {
    const listener = (event, payload) => callback(payload);
    ipcRenderer.on('controller-state', listener);
    return () => ipcRenderer.removeListener('controller-state', listener);
  },
  onPlaytime: (callback) => {
    const listener = (event, payload) => callback(payload);
    ipcRenderer.on('playtime', listener);
    return () => ipcRenderer.removeListener('playtime', listener);
  },
});
