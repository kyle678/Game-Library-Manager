const { contextBridge, ipcRenderer } = require('electron');

// The accent colour, passed in by the main process so the page can use it before first paint.
const accentArg = process.argv.find(a => a.startsWith('--accent='));

// ctx.ipc.send messages from extensions: one 'ext-event' listener for the whole page,
// dispatching to window.api.ext.on subscribers by extension id and channel.
const extEventListeners = new Map(); // `${id}\u0000${channel}` -> Set of callbacks
const extEventKey = (id, channel) => `${id}\u0000${channel}`;
ipcRenderer.on('ext-event', (event, message) => {
  if (!message) return;
  const callbacks = extEventListeners.get(extEventKey(message.id, message.channel));
  if (!callbacks) return;
  for (const callback of [...callbacks]) {
    try {
      callback(message.payload);
    } catch (err) {
      console.error(`Extension "${message.id}" listener for "${message.channel}" failed:`, err);
    }
  }
});

contextBridge.exposeInMainWorld('api', {
  initialAccent: accentArg ? accentArg.slice('--accent='.length) : null,
  accentGet: () => ipcRenderer.invoke('accent-get'),
  accentSet: (color) => ipcRenderer.invoke('accent-set', color),
  scanGames: (force = false) => ipcRenderer.invoke('scan-games', force),
  launchGame: (gameId, exePath = null) => ipcRenderer.invoke('launch-game', gameId, exePath),
  pauseGame: (gameId) => ipcRenderer.invoke('pause-game', gameId),
  resumeGame: (gameId) => ipcRenderer.invoke('resume-game', gameId),
  closePausedGame: (gameId) => ipcRenderer.invoke('close-paused-game', gameId),
  setLaunchTarget: (gameId, target) => ipcRenderer.invoke('set-launch-target', gameId, target),
  // Custom launch command { program, args, startIn } and launch arguments; checked in the main process.
  saveLaunchCommand: (gameId, command) => ipcRenderer.invoke('save-launch-command', gameId, command),
  removeLaunchCommand: (gameId) => ipcRenderer.invoke('remove-launch-command', gameId),
  previewLaunchCommand: (gameId, command) => ipcRenderer.invoke('preview-launch-command', gameId, command),
  setLaunchArgs: (gameId, target, args) => ipcRenderer.invoke('set-launch-args', gameId, target, args),
  // The game's full screen shortcut ('F11', '' for none, null for the default); checked in the main process.
  setFullscreenKey: (gameId, text) => ipcRenderer.invoke('set-fullscreen-key', gameId, text),
  setRunAsAdmin: (gameId, mode) => ipcRenderer.invoke('set-run-as-admin', gameId, mode),
  browseLaunchPath: (kind, current) => ipcRenderer.invoke('browse-launch-path', kind, current),
  openGameFolder: (gameId) => ipcRenderer.invoke('open-game-folder', gameId),
  loadCoverImage: (gameId, kind = 'cover') => ipcRenderer.invoke('load-cover-image', gameId, kind),
  loadExeIcon: (gameId) => ipcRenderer.invoke('load-exe-icon', gameId),
  runUninstaller: (gameId) => ipcRenderer.invoke('run-uninstaller', gameId),
  steamInstall: (gameId) => ipcRenderer.invoke('steam-install', gameId),
  storeInstall: (gameId, storeId) => ipcRenderer.invoke('store-install', gameId, storeId),
  storeUpdate: (gameId, storeId) => ipcRenderer.invoke('store-update', gameId, storeId),
  // Which installed games have an update waiting: [{ id, store }], when that was read again.
  onStoreUpdates: (callback) => {
    const listener = (event, list) => callback(list);
    ipcRenderer.on('store-updates', listener);
    return () => ipcRenderer.removeListener('store-updates', listener);
  },
  // Installs and updates (update: true) under way in the stores' own apps: [{ id, store, label, state, done, total, speed }].
  storeInstalls: () => ipcRenderer.invoke('store-installs'),
  // Look now for updates and downloads (at most once every few seconds); the two events below tell.
  storeRefresh: () => ipcRenderer.invoke('store-refresh'),
  onStoreInstalls: (callback) => {
    const listener = (event, list) => callback(list);
    ipcRenderer.on('store-installs', listener);
    return () => ipcRenderer.removeListener('store-installs', listener);
  },
  onStoreInstalled: (callback) => {
    const listener = (event, info) => callback(info);
    ipcRenderer.on('store-installed', listener);
    return () => ipcRenderer.removeListener('store-installed', listener);
  },
  // A store extension was turned on or off, or its list changed: scan again.
  onStoresChanged: (callback) => {
    const listener = () => callback();
    ipcRenderer.on('stores-changed', listener);
    return () => ipcRenderer.removeListener('stores-changed', listener);
  },
  forgetGame: (gameId) => ipcRenderer.invoke('forget-game', gameId),
  getAllMetadata: () => ipcRenderer.invoke('get-all-metadata'),
  editGameMetadata: (gameId, metadata) => ipcRenderer.invoke('edit-game-metadata', gameId, metadata),
  // Config management
  getConfig: () => ipcRenderer.invoke('get-config'),
  addGameFolder: (gameId) => ipcRenderer.invoke('add-game-folder', gameId),
  addFolder: () => ipcRenderer.invoke('add-folder'),
  removeFolder: (folderPath) => ipcRenderer.invoke('remove-folder', folderPath),
  // Genres suggested by extensions (ctx.genres): [{ id, suggestion | null }]
  onGenreSuggestions: (callback) => {
    const listener = (event, payload) => callback(payload);
    ipcRenderer.on('genre-suggestions', listener);
    return () => ipcRenderer.removeListener('genre-suggestions', listener);
  },
  // Covers, banners and descriptions suggested by extensions (ctx.metadata): [{ id, suggestion | null }]
  onMetadataSuggestions: (callback) => {
    const listener = (event, payload) => callback(payload);
    ipcRenderer.on('metadata-suggestions', listener);
    return () => ipcRenderer.removeListener('metadata-suggestions', listener);
  },
  // An extension changed favorites, hidden games or collections (ctx.library):
  // { favorites, hiddenGames, collections }
  onLibraryChanged: (callback) => {
    const listener = (event, payload) => callback(payload);
    ipcRenderer.on('library-changed', listener);
    return () => ipcRenderer.removeListener('library-changed', listener);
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
  // Updates (src/updater.js)
  updateState: () => ipcRenderer.invoke('update-state'),
  updateCheck: () => ipcRenderer.invoke('update-check'),
  updateInstall: () => ipcRenderer.invoke('update-install'),
  updateNotes: () => ipcRenderer.invoke('update-notes'),
  updateNotesAfter: () => ipcRenderer.invoke('update-notes-after'), // null unless the app was just updated
  updateSetToken: (token) => ipcRenderer.invoke('update-set-token', token),
  updateSetCheckOnStart: (on) => ipcRenderer.invoke('update-set-check-on-start', on),
  onUpdateState: (callback) => {
    const listener = (event, payload) => callback(payload);
    ipcRenderer.on('update-state', listener);
    return () => ipcRenderer.removeListener('update-state', listener);
  },
  // Start with Windows and closing to the tray (src/main.js)
  backgroundGet: () => ipcRenderer.invoke('background-get'),
  backgroundSet: (patch) => ipcRenderer.invoke('background-set', patch),
  onBackgroundHint: (callback) => {
    const listener = (event, payload) => callback(payload);
    ipcRenderer.on('background-hint', listener);
    return () => ipcRenderer.removeListener('background-hint', listener);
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
  onSavesChanged: (callback) => {
    const listener = (event, payload) => callback(payload);
    ipcRenderer.on('saves-changed', listener);
    return () => ipcRenderer.removeListener('saves-changed', listener);
  },
  // Whole games saved to disk: { supported, checkable, states, saves }.
  gameSaves: () => ipcRenderer.invoke('game-saves'),
  onGameSaves: (callback) => {
    const listener = (event, info) => callback(info);
    ipcRenderer.on('game-saves', listener);
    return () => ipcRenderer.removeListener('game-saves', listener);
  },
  gameSaveStart: (gameId) => ipcRenderer.invoke('game-save-start', gameId),
  gameSaveCheck: (gameId) => ipcRenderer.invoke('game-save-check', gameId),
  gameSaveNow: (gameId) => ipcRenderer.invoke('game-save-now', gameId),
  gameSaveBack: (id) => ipcRenderer.invoke('game-save-back', id),
  gameSaveDelete: (id) => ipcRenderer.invoke('game-save-delete', id),
  gameSavePicture: (id) => ipcRenderer.invoke('game-save-picture', id),
  onPlaytime: (callback) => {
    const listener = (event, payload) => callback(payload);
    ipcRenderer.on('playtime', listener);
    return () => ipcRenderer.removeListener('playtime', listener);
  },
  // Extensions (see extensions/README.md)
  ext: {
    list: () => ipcRenderer.invoke('ext-list'),
    setEnabled: (id, on) => ipcRenderer.invoke('ext-set-enabled', id, on),
    install: () => ipcRenderer.invoke('ext-install'),
    remove: (id) => ipcRenderer.invoke('ext-remove', id),
    reloadWindow: () => ipcRenderer.invoke('ext-reload-window'),
    openFolder: () => ipcRenderer.invoke('ext-open-folder'),
    /** Toasts from ctx.notify: { id, message, type }. */
    onNotify: (callback) => {
      const listener = (event, toast) => callback(toast);
      ipcRenderer.on('ext-notify', listener);
      return () => ipcRenderer.removeListener('ext-notify', listener);
    },
    /** Call a handler the extension registered with ctx.ipc.handle(channel, fn). */
    invoke: (id, channel, ...args) => ipcRenderer.invoke('ext-invoke', id, channel, args),
    /** Listen for ctx.ipc.send(channel, payload) from the extension. Returns an unsubscribe function. */
    on: (id, channel, callback) => {
      const key = extEventKey(id, channel);
      let callbacks = extEventListeners.get(key);
      if (!callbacks) extEventListeners.set(key, callbacks = new Set());
      // Wrapped so subscribing the same function twice gives two independent subscriptions.
      const entry = (payload) => callback(payload);
      callbacks.add(entry);
      return () => {
        const current = extEventListeners.get(key);
        if (!current) return;
        current.delete(entry);
        if (current.size === 0) extEventListeners.delete(key);
      };
    },
  },
});
