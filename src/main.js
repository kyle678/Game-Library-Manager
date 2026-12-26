const { app, BrowserWindow, ipcMain, dialog, shell, Tray, Menu, nativeImage, protocol } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const { spawn, execFile, execFileSync } = require('child_process');
const Store = require('electron-store');
const GameScanner = require('./game-scanner');
const { resolveGamesDir } = require('./game-scanner');
const { STEAM_GENRES } = require('./steam-appinfo');
const { StoreInstalls } = require('./store-installs');
const { StoreQuit } = require('./store-quit');
const { GamePause } = require('./game-pause');
const { GameSaves } = require('./game-saves');
const { antiCheatOf } = require('./anti-cheat');
const PlaytimeTracker = require('./playtime-tracker');
const backup = require('./library-backup');
const launchCommand = require('./launch-command');
const fullscreenKey = require('./fullscreen-key');
const saveLocator = require('./save-locator');
const accent = require('./accent-icon');
const { ExtensionHost } = require('./extensions/host');
const { createExtensionLibrary } = require('./extensions/library');
const updater = require('./updater');
const { mergeOwned, withoutUnfinished, libraryFolderFor, moveSavedData, isOwnedId } = require('./owned-games');

// Project root is one level above src/. In an installed build this is inside
// the read-only app.asar archive, so nothing may be written here.
const PROJECT_ROOT = path.join(__dirname, '..');

// Keep all user data (folders, favorites, genres, extension data) in one fixed
// folder, %APPDATA%\game-library-manager, whether running from source or
// installed, so both see the same library.
app.setPath('userData', path.join(app.getPath('appData'), 'game-library-manager'));

// Give the app a fixed taskbar identity. Without one, Windows takes the
// identity (and icon) of the shortcut that started the app, so a game's
// desktop shortcut made the app's taskbar button show that game's icon.
// Matches build.appId, which the installer also stamps on its shortcuts.
// Runs from source get their own id so they don't merge with the installed app.
const APP_USER_MODEL_ID = 'com.highcs.gamemanager';
if (process.platform === 'win32') {
  app.setAppUserModelId(app.isPackaged ? APP_USER_MODEL_ID : `${APP_USER_MODEL_ID}.dev`);
}

// The folder list. (Not "config.json": electron-store already uses that name
// in the same folder.)
const CONFIG_PATH = path.join(app.getPath('userData'), 'library-folders.json');
// Where the folder list lived before it moved to the user data folder
const LEGACY_CONFIG_PATH = path.join(PROJECT_ROOT, 'config.json');

const store = new Store();

// Other apps read the library from the store's file (README, "Reading your
// library from another app"). Raise this only when a field listed there is
// removed, renamed or changes meaning; adding fields doesn't need it.
const LIBRARY_FORMAT = 1;

// Extension files (scripts, styles) are served to the page as glm-ext://<id>/<file>.
// Must be registered before the app is ready.
const EXT_SCHEME = 'glm-ext';
protocol.registerSchemesAsPrivileged([
  { scheme: EXT_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

const IMAGE_MIME_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.bmp': 'image/bmp',
  '.webp': 'image/webp',
};

let mainWindow = null;
let playtime = null; // PlaytimeTracker, created once the app is ready
let extensions = null; // ExtensionHost, created once the app is ready
let extensionsStarted = Promise.resolve(); // settles once enabled extensions have activated
let tray = null;
let quitting = false;
let hiddenToTray = false; // window hidden in the tray (closed while a game is tracked or a host service is on, or a --background start)
let stayInTray = false;   // hidden on purpose (host services, --background): don't quit when a tracked game ends
let rendererReady = false;
const queuedForRenderer = []; // [channel, payload] sent once the page has loaded

// Desktop shortcuts start the app with --launch-game="<game folder>".
const LAUNCH_ARG = '--launch-game=';
// Added to it, --with=<extension id> asks that extension to do its own kind of launch (e.g. overlay: frame mode).
const WITH_ARG = '--with=';
// Start with Windows starts the app with --background: in the tray, no window.
const BACKGROUND_ARG = '--background';

// Results of the most recent scan, keyed by game id (its folder path).
// Every IPC call that touches the filesystem is validated against this map,
// so the renderer can only act on games the scanner actually found.
let gamesById = new Map();
// Games remembered from earlier scans that this scan didn't find (uninstalled, or
// on a library folder that can't be reached right now), keyed by game id. They
// are listed with installed: false but are never in gamesById, so nothing that
// touches the game's files (launch, open folder, saves, uninstaller) accepts them.
let missingById = new Map();
let scanPromise = null;
let scanGeneration = 0;
// Folder sizes of non-Steam games are saved between runs (store key 'folderSizes':
// path -> { size, fingerprint, at }) and only re-measured when the folder changed.
const SIZE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;   // re-measure at least weekly (catches deep changes)
const SIZE_FORGET_MS = 60 * 24 * 60 * 60 * 1000;   // drop entries for folders gone this long

// -----------------------------------------------------------------
// Config
// -----------------------------------------------------------------

function loadConfig() {
  try {
    // One-time move of the folder list from the project folder (source runs only)
    if (!fs.existsSync(CONFIG_PATH) && !app.isPackaged && fs.existsSync(LEGACY_CONFIG_PATH)) {
      fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
      fs.copyFileSync(LEGACY_CONFIG_PATH, CONFIG_PATH);
      console.log(`Moved folder list to ${CONFIG_PATH}`);
    }
    const data = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    const folders = Array.isArray(data.folders)
      ? data.folders.filter(f => typeof f === 'string' && f.trim() !== '')
      : [];
    return { ...data, folders };
  } catch {
    return { folders: [] };
  }
}

function saveConfig(config) {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
}

function libraryLabel(folder, gamesDir) {
  // Steam libraries resolve to <library>/steamapps/common
  if (path.basename(gamesDir).toLowerCase() === 'common' &&
      path.basename(path.dirname(gamesDir)).toLowerCase() === 'steamapps') {
    return `Steam (${path.dirname(path.dirname(gamesDir))})`;
  }
  return path.basename(folder) || folder;
}

function samePath(a, b) {
  return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
}

// -----------------------------------------------------------------
// Window
// -----------------------------------------------------------------

function createWindow({ minimized = false, hidden = false } = {}) {
  rendererReady = false;
  mainWindow = new BrowserWindow({
    show: false,
    width: 1400,
    height: 900,
    minWidth: 1000,
    minHeight: 650,
    backgroundColor: '#0c0d0f',
    icon: accentIconPath() || undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      // Lets the page colour itself before its first paint.
      additionalArguments: [`--accent=${getAccent()}`],
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.loadFile(path.join(PROJECT_ROOT, 'index.html'));

  // Opened by a game shortcut: stay out of the way on the taskbar.
  mainWindow.once('ready-to-show', () => {
    if (hidden) {
      // Started with Windows: stay in the tray. The page still loads, so
      // everything works as usual once the window is opened.
      return;
    }
    if (minimized) {
      // Show without stealing focus from the game, then minimize to the taskbar.
      mainWindow.showInactive();
      mainWindow.minimize();
    } else {
      mainWindow.show();
    }
  });

  mainWindow.webContents.on('did-finish-load', () => {
    rendererReady = true;
    for (const [channel, payload] of queuedForRenderer.splice(0)) sendToRenderer(channel, payload);
  });

  // Closing the window while a game is being tracked would lose the session,
  // so keep running in the tray until the game exits. With "Closing the window
  // keeps the app in the tray" (on by default while a host service is on), keep
  // running so other devices can reach this PC.
  mainWindow.on('close', (event) => {
    if (quitting || !playtime) return;
    const keep = closeKeepsInTray();
    if (!keep && !playtime.isTracking()) return;
    event.preventDefault();
    hideToTray({ stay: keep });
  });

  // The UI never navigates or opens windows; block anything that tries.
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());

  if (process.argv.includes('--dev')) {
    mainWindow.webContents.openDevTools();
  }

  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription) => {
    console.error('Failed to load page:', errorCode, errorDescription);
  });

  // Windows is signing out or shutting down: don't hold it up in the tray.
  mainWindow.on('session-end', () => { quitting = true; });

  mainWindow.on('focus', () => refreshStoreUpdates().catch(err => console.error('Store updates error:', err)));

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

// -----------------------------------------------------------------
// Scanning
// -----------------------------------------------------------------

async function scanAllFolders() {
  const config = loadConfig();

  let games = [];
  const missingFolders = [];
  const unreachable = []; // library folders whose games can't be checked this time
  const seen = new Set();

  for (const folder of config.folders) {
    if (!fs.existsSync(folder)) {
      missingFolders.push(folder);
      unreachable.push(folder);
      continue;
    }
    try {
      const gamesDir = await resolveGamesDir(folder);
      const found = await new GameScanner(gamesDir).scan();
      const label = libraryLabel(folder, gamesDir);
      for (const game of found) {
        game.library = folder;
        game.libraryLabel = label;
        const key = game.id.toLowerCase();
        if (seen.has(key)) continue; // same folder reachable from two configured paths
        seen.add(key);
        games.push(game);
      }
    } catch (err) {
      console.error(`Error scanning ${folder}:`, err);
      unreachable.push(folder);
    }
  }

  const stores = extensions ? await extensions.ownedGames() : [];
  games = withoutUnfinished(games, stores);
  games.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  for (const game of games) game.installed = true;

  // Show saved sizes right away; computeMissingSizes re-checks them in the background.
  const savedSizes = store.get('folderSizes', {});
  for (const game of games) {
    const saved = savedSizes[game.path];
    if (game.folderSize === null && saved) game.folderSize = saved.size;
  }

  for (const game of games) {
    refreshLaunchInfo(game);
    game.playtime = playtime.stats(game.id);
  }

  const missing = rememberGames(games, config.folders, unreachable);
  const storeErrors = await addOwnedGames(games, missing, stores);
  for (const game of missing) game.playtime = playtime.stats(game.id);

  const customCovers = store.get('customCovers', {});
  for (const game of [...games, ...missing]) {
    game.foundCoverImage = game.coverImage;
    game.foundHeroImage = game.heroImage;
    game.customCover = false;
    const file = customCovers[game.id];
    if (typeof file === 'string' && fs.existsSync(path.join(coversDir(), file))) applyCustomCover(game, path.join(coversDir(), file));
  }

  gamesById = new Map(games.map(g => [g.id, g]));
  missingById = new Map(missing.map(g => [g.id, g]));
  console.log(`Scanned ${games.length} games from ${config.folders.length} folder(s); ${missing.length} remembered game(s) not installed`);
  storeInstalls.scanned();
  return { games: [...games, ...missing], noFolders: config.folders.length === 0, missingFolders, storeErrors };
}

/**
 * Adds the games owned in a store that aren't in the library to `missing`, and notes on
 * the others which stores they are in (see owned-games.js). Nothing of this is saved.
 * Returns the stores that couldn't be read: [{ label, error }].
 */
async function addOwnedGames(games, missing, stores) {
  const { owned, moves } = mergeOwned(games, missing, stores);
  // The store's own app uninstalls its games, rather than an uninstaller found in the folder.
  for (const game of games) {
    if (game.stores.some(s => s.installed && s.canUninstall)) game.hasUninstaller = true;
  }
  // Installed, but not in a library folder: the folder that would put that right.
  for (const game of owned) if (game.missingReason === 'not-scanned') game.folderToAdd = libraryFolderFor(game.path);
  missing.push(...owned);
  await readStoreUpdates([...games, ...missing]);
  await resumeStoreInstalls([...games, ...missing]);

  const moved = moveSavedData(store, moves);
  if (moved.length > 0) {
    // Tell the page (it keeps its own copy) and extensions.
    if (extensionLibrary) {
      const state = extensionLibrary.state();
      sendToRenderer('library-changed', { favorites: state.favorites, hiddenGames: state.hidden, collections: state.collections });
    }
    if (extensions) for (const move of moved) extensions.emit('game-moved', move);
  }
  return stores.filter(s => s.error).map(({ label, error }) => ({ label, error }));
}

// -----------------------------------------------------------------
// Remembered games (installed: false)
// -----------------------------------------------------------------
//
// Every scanned game is remembered in the store ('knownGames': id -> snapshot),
// so when it is uninstalled it stays in the library, with its play time,
// favorites, collections and edits, marked as not installed. A snapshot is
// dropped only when the user removes the game from the library or removes its
// library folder in Settings.
//
// A game is "uninstalled" when its library folder was scanned and the game's
// folder wasn't found. When the library folder itself can't be reached (an
// unplugged drive, a network share that's offline, a scan error), its games
// get missingReason 'library-offline' instead: nothing is known about them
// this time, and they come back as installed when the drive does.

const KNOWN_GAME_FIELDS = ['name', 'folderName', 'source', 'appid', 'library', 'libraryLabel', 'folderSize',
  'genres', 'lastPlayed', 'coverImage', 'heroImage', 'launchTarget'];

/**
 * What is remembered of a scanned game. lastSeen: when a scan last found it
 * installed. firstSeen: when a scan first found it (1.5.6; games remembered
 * before then have none, and their date added is unknown).
 */
function gameSnapshot(game, previous) {
  const snapshot = {};
  for (const key of KNOWN_GAME_FIELDS) {
    if (game[key] !== undefined && game[key] !== null) snapshot[key] = game[key];
  }
  // Keep the last size measured: a folder game's size is filled in after the scan.
  if (snapshot.folderSize === undefined && previous && previous.folderSize) snapshot.folderSize = previous.folderSize;
  snapshot.lastSeen = Date.now();
  if (!previous) snapshot.firstSeen = snapshot.lastSeen;
  else if (previous.firstSeen) snapshot.firstSeen = previous.firstSeen;
  return snapshot;
}

/** A game object for a remembered game that this scan didn't find. */
function missingGame(id, snapshot, reason) {
  const savedSize = (store.get('folderSizes', {})[id] || {}).size;
  return {
    id,
    name: snapshot.name || path.basename(id),
    folderName: snapshot.folderName || path.basename(id),
    path: id,
    source: snapshot.source === 'steam' ? 'steam' : 'folder',
    appid: snapshot.appid || null,
    executables: [],
    coverImage: snapshot.coverImage || null,
    heroImage: snapshot.heroImage || null,
    folderSize: snapshot.folderSize || savedSize || null,
    lastPlayed: snapshot.lastPlayed || null,
    genres: Array.isArray(snapshot.genres) ? snapshot.genres : [],
    hasUninstaller: false,
    uninstallerPath: null,
    library: snapshot.library,
    libraryLabel: snapshot.libraryLabel || path.basename(snapshot.library || '') || '',
    launchTarget: null,
    installed: false,
    missingReason: reason,
    lastSeen: snapshot.lastSeen || null,
    firstSeen: snapshot.firstSeen || null,
  };
}

/**
 * Saves a snapshot of every scanned game and returns the remembered games this
 * scan didn't find, for library folders that are still configured.
 */
function rememberGames(games, folders, unreachable) {
  const known = store.get('knownGames', {});
  const installed = new Set();
  for (const game of games) {
    installed.add(game.id.toLowerCase());
    known[game.id] = gameSnapshot(game, known[game.id]);
    game.firstSeen = known[game.id].firstSeen || null;
  }
  if (games.length > 0) store.set('knownGames', known);

  const missing = [];
  for (const [id, snapshot] of Object.entries(known)) {
    if (installed.has(id.toLowerCase()) || !snapshot || typeof snapshot.library !== 'string') continue;
    const library = folders.find(f => samePath(f, snapshot.library));
    if (!library) continue; // its library folder was removed in Settings (dropped there too)
    const offline = unreachable.some(f => samePath(f, library));
    missing.push(missingGame(id, snapshot, offline ? 'library-offline' : 'uninstalled'));
  }
  missing.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  return missing;
}

/** Forget the remembered games of library folders that aren't in the list any more. */
function forgetRemovedLibraries(folders) {
  const known = store.get('knownGames', {});
  let removed = 0;
  for (const [id, snapshot] of Object.entries(known)) {
    if (!snapshot || typeof snapshot.library !== 'string' || !folders.some(f => samePath(f, snapshot.library))) {
      delete known[id];
      removed++;
    }
  }
  if (removed > 0) store.set('knownGames', known);
  return removed;
}

/**
 * Removes a game that isn't installed from the library for good: its snapshot
 * and everything the app keeps for it (play time, name and genres, cover,
 * favorites, hidden, recently played, collections, launch choice, save folder).
 * Save backups on disk are left alone.
 */
function forgetGame(id) {
  const dropKey = (key) => {
    const all = store.get(key, {});
    if (all && typeof all === 'object' && id in all) {
      delete all[id];
      store.set(key, all);
    }
  };
  for (const key of ['knownGames', 'playtime', 'gamesMetadata', 'launchTargets', 'customCommands', 'launchArgs', 'fullscreenKeys', 'runAsAdmin', 'saveFolders', 'folderSizes']) dropKey(key);
  const covers = store.get('customCovers', {});
  if (covers[id]) {
    fs.rmSync(path.join(coversDir(), covers[id]), { force: true });
    delete covers[id];
    store.set('customCovers', covers);
  }
  for (const key of ['favorites', 'hiddenGames', 'recentlyPlayed']) {
    const list = store.get(key, []);
    if (Array.isArray(list) && list.includes(id)) store.set(key, list.filter(g => g !== id));
  }
  const collections = cleanCollections(store.get('collections', []));
  if (collections.some(c => c.gameIds.includes(id))) {
    store.set('collections', collections.map(c => ({ ...c, gameIds: c.gameIds.filter(g => g !== id) })));
  }
  missingById.delete(id);
}

/**
 * Folder sizes for non-Steam games require walking every file, so they run in
 * the background after the scan returns and are pushed to the UI. A saved size
 * is reused while the folder's fingerprint matches and it is under a week old.
 */
async function computeMissingSizes(generation) {
  const sizes = store.get('folderSizes', {});
  const now = Date.now();
  let measured = 0;
  let unsaved = 0;
  const save = () => {
    store.set('folderSizes', sizes);
    unsaved = 0;
  };

  // Steam games get their size from Steam; everything else is ours to measure.
  const games = [...gamesById.values()].filter(g => g.source !== 'steam');
  try {
    for (const game of games) {
      if (generation !== scanGeneration) return;
      const fingerprint = await GameScanner.getFolderFingerprint(game.path);
      if (fingerprint === null) continue; // folder unreadable right now; keep what we had
      const saved = sizes[game.path];
      if (saved && saved.fingerprint === fingerprint && now - saved.at < SIZE_MAX_AGE_MS) continue;

      const size = await GameScanner.getFolderSize(game.path, () => generation !== scanGeneration);
      if (size === null || generation !== scanGeneration) return;
      sizes[game.path] = { size, fingerprint, at: Date.now() };
      measured++;
      if (++unsaved >= 5) save();
      if (game.folderSize !== size) {
        game.folderSize = size;
        sendToRenderer('game-size', { id: game.id, size });
      }
    }

    // Forget folders that haven't been seen for a long time (kept a while for unplugged drives).
    const scanned = new Set(games.map(g => g.path));
    for (const [folder, entry] of Object.entries(sizes)) {
      if (!scanned.has(folder) && now - entry.at > SIZE_FORGET_MS) {
        delete sizes[folder];
        unsaved++;
      }
    }
    console.log(`Folder sizes: ${measured} measured, ${games.length - measured} reused`);
  } finally {
    if (unsaved > 0) save();
  }
}

// -----------------------------------------------------------------
// Remembered launch target
// -----------------------------------------------------------------

// Launch target meaning "start through Steam" rather than an executable path
const STEAM_TARGET = 'steam';
// Launch target meaning "the game's custom command" (store key 'customCommands')
const CUSTOM_TARGET = 'custom';

// Store keys, by game id:
// 'launchTargets':  the game's own exe or 'steam' last chosen (kept while a custom command is in use,
//                   so choosing the exe or Steam again goes back to it)
// 'customCommands': { program, args, startIn, active } — active: it is the Launch button's target
// 'launchArgs':     { <exe path or 'steam'>: arguments text } for the game's own targets
// 'fullscreenKeys': the game's full screen shortcut ('F11', 'Alt+Enter') or '' for none; no entry: the
//                   default, F11 while the Launch button runs a custom command (see fullscreen-key.js)
// 'runAsAdmin':     'yes' (always start the game's exe or custom command as administrator, with
//                   Windows' prompt) or 'no' (never: as the current user even if it asks for admin);
//                   no entry: the default (as administrator only if it asks, with the prompt)

/** The game's own exe or Steam that the Launch button starts when no custom command is active. */
function resolveOwnTarget(game, launchTargets = store.get('launchTargets', {})) {
  const saved = launchTargets[game.id];
  if (saved === STEAM_TARGET && game.appid) return STEAM_TARGET;
  if (saved && game.executables.includes(saved) && fs.existsSync(saved)) return saved;
  if (game.appid) return STEAM_TARGET;
  return game.executables[0] || null;
}

function customCommandFor(gameId) {
  const entry = store.get('customCommands', {})[gameId];
  return entry && typeof entry === 'object' && typeof entry.program === 'string' ? entry : null;
}

/**
 * What the main Launch button starts: the game's custom command when it's the
 * chosen target, else the last own target launched successfully, if it is still
 * valid, else Steam for Steam games, else the best-ranked exe.
 */
function resolveLaunchTarget(game, launchTargets = store.get('launchTargets', {})) {
  const custom = customCommandFor(game.id);
  if (custom && custom.active) return CUSTOM_TARGET;
  return resolveOwnTarget(game, launchTargets);
}

function rememberLaunchTarget(game, target) {
  const commands = store.get('customCommands', {});
  if (target === CUSTOM_TARGET) {
    if (!commands[game.id]) return;
    commands[game.id] = { ...commands[game.id], active: true };
  } else {
    const launchTargets = store.get('launchTargets', {});
    launchTargets[game.id] = target;
    store.set('launchTargets', launchTargets);
    // Choosing the game's own exe or Steam switches away from the custom command, which is kept.
    if (commands[game.id] && commands[game.id].active) commands[game.id] = { ...commands[game.id], active: false };
  }
  store.set('customCommands', commands);
  refreshLaunchInfo(game);
}

/** Arguments text saved for one of the game's own targets (an exe path or 'steam'). */
function launchArgsFor(gameId, target) {
  const all = store.get('launchArgs', {})[gameId];
  const text = all && typeof all === 'object' ? all[target] : '';
  return typeof text === 'string' ? text : '';
}

const RUN_AS_ADMIN_MODES = ['default', 'yes', 'no'];

/** The game's run-as-administrator setting: 'default', 'yes' or 'no'. */
function runAsAdminFor(gameId) {
  const value = store.get('runAsAdmin', {})[gameId];
  return value === 'yes' || value === 'no' ? value : 'default';
}

/** Values of the placeholders in a game's commands and arguments. */
function placeholderVars(game) {
  const meta = store.get('gamesMetadata', {})[game.id] || {};
  const own = resolveOwnTarget(game);
  return {
    folder: game.path,
    name: (typeof meta.customName === 'string' && meta.customName) || game.name || '',
    exe: own && own !== STEAM_TARGET ? own : (game.executables[0] || ''),
  };
}

/**
 * Sets the launch fields on a scanned game object:
 * launchTarget ('steam', 'custom' or an exe path), launchCommand (read-only
 * summary, also seen by extensions: { kind: 'exe' | 'steam' | 'custom', program, custom, hasArguments,
 * fullscreenKey }, fullscreenKey being the game's full screen shortcut or null),
 * customCommand ({ program, args, startIn, active } or null), launchArgs
 * ({ target: text }), fullscreenKey ({ key, saved }: the shortcut in use, '' for
 * none, and what's saved, null for the default) and runAsAdmin ('default', 'yes' or
 * 'no'; not for Steam, which starts the game itself); the last four are for the window only.
 */
function refreshLaunchInfo(game) {
  game.launchTarget = resolveLaunchTarget(game);
  const custom = customCommandFor(game.id);
  game.customCommand = custom
    ? { program: custom.program, args: custom.args || '', startIn: custom.startIn || '', active: Boolean(custom.active) }
    : null;
  const args = store.get('launchArgs', {})[game.id];
  game.launchArgs = args && typeof args === 'object' ? { ...args } : {};
  const target = game.launchTarget;
  if (!target) game.launchCommand = null;
  else if (target === CUSTOM_TARGET) game.launchCommand = { kind: 'custom', program: custom.program, custom: true, hasArguments: Boolean(custom.args) };
  else if (target === STEAM_TARGET) game.launchCommand = { kind: 'steam', program: null, custom: false, hasArguments: Boolean(launchArgsFor(game.id, target)) };
  else game.launchCommand = { kind: 'exe', program: target, custom: false, hasArguments: Boolean(launchArgsFor(game.id, target)) };
  const savedKey = store.get('fullscreenKeys', {})[game.id];
  const key = fullscreenKey.effectiveFullscreenKey(savedKey, target === CUSTOM_TARGET);
  game.fullscreenKey = { key, saved: typeof savedKey === 'string' ? savedKey : null };
  if (game.launchCommand) game.launchCommand.fullscreenKey = key || null;
  game.runAsAdmin = runAsAdminFor(game.id);
  return game;
}

/** The launch fields the window keeps for a game (see refreshLaunchInfo). */
function launchInfo(game) {
  return {
    launchTarget: game.launchTarget,
    launchCommand: game.launchCommand,
    customCommand: game.customCommand,
    launchArgs: game.launchArgs,
    fullscreenKey: game.fullscreenKey,
    runAsAdmin: game.runAsAdmin,
  };
}

/** The custom command of a game, resolved for starting: { program, argv, cwd, commandLine }. Throws with a message. */
function resolveCustomCommand(game, command = customCommandFor(game.id)) {
  if (!command) throw new Error('This game has no custom command');
  return launchCommand.resolveCommand(command, placeholderVars(game));
}

// -----------------------------------------------------------------
// Custom cover images (picked by the user, stored in <userData>\covers)
// -----------------------------------------------------------------

const COVER_MAX_WIDTH = 600;

function coversDir() {
  return path.join(app.getPath('userData'), 'covers');
}

function coverFileName(gameId, ext) {
  return crypto.createHash('sha1').update(gameId.toLowerCase()).digest('hex').slice(0, 16) + ext;
}

/**
 * Shrinks an image to cover size and encodes it. Returns null when the
 * image can't be read (Electron reads PNG, JPEG, BMP, GIF and ICO).
 */
function encodeCover(image, preferPng) {
  if (!image || image.isEmpty()) return null;
  const { width } = image.getSize();
  const resized = width > COVER_MAX_WIDTH ? image.resize({ width: COVER_MAX_WIDTH, quality: 'best' }) : image;
  return preferPng
    ? { ext: '.png', buffer: resized.toPNG() }
    : { ext: '.jpg', buffer: resized.toJPEG(90) };
}

function applyCustomCover(game, file) {
  // Folder games use their found cover as the banner too; swap that along with it.
  if (!game.foundHeroImage || game.foundHeroImage === game.foundCoverImage) game.heroImage = file;
  game.coverImage = file;
  game.customCover = true;
}

function removeCustomCover(game) {
  game.coverImage = game.foundCoverImage;
  game.heroImage = game.foundHeroImage;
  game.customCover = false;
}

/** Saves an encoded cover for a game and records it; removes the game's previous cover file. */
function storeCustomCover(gameId, encoded) {
  const dir = coversDir();
  fs.mkdirSync(dir, { recursive: true });
  const name = coverFileName(gameId, encoded.ext);
  fs.writeFileSync(path.join(dir, name), encoded.buffer);
  const covers = store.get('customCovers', {});
  if (covers[gameId] && covers[gameId] !== name) fs.rmSync(path.join(dir, covers[gameId]), { force: true });
  covers[gameId] = name;
  store.set('customCovers', covers);
  return path.join(dir, name);
}

/** Custom covers as base64 for a library backup: gameId -> { ext, data } */
function coversForBackup() {
  const result = {};
  for (const [gameId, file] of Object.entries(store.get('customCovers', {}))) {
    try {
      result[gameId] = { ext: path.extname(file), data: fs.readFileSync(path.join(coversDir(), file)).toString('base64') };
    } catch {
      // file missing; leave it out
    }
  }
  return result;
}

/** Replaces all custom covers with those from an imported backup. */
function restoreCoversFromBackup(covers) {
  const dir = coversDir();
  const saved = {};
  for (const [gameId, { ext, buffer }] of Object.entries(covers)) {
    const encoded = encodeCover(nativeImage.createFromBuffer(buffer), ext === '.png');
    if (!encoded) continue;
    fs.mkdirSync(dir, { recursive: true });
    const name = coverFileName(gameId, encoded.ext);
    fs.writeFileSync(path.join(dir, name), encoded.buffer);
    saved[gameId] = name;
  }
  store.set('customCovers', saved);
  // Remove cover files nothing points at any more
  const keep = new Set(Object.values(saved));
  for (const file of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    if (!keep.has(file)) fs.rmSync(path.join(dir, file), { force: true });
  }
}

function imageDataUrl(file, buffer) {
  const mimeType = IMAGE_MIME_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
  return `data:${mimeType};base64,${buffer.toString('base64')}`;
}

// -----------------------------------------------------------------
// Save files: finding them, opening them, backing them up
// -----------------------------------------------------------------

const LARGE_SAVE_BYTES = 1024 * 1024 * 1024; // ask before backing up more than this
const savesBackingUp = new Set(); // game ids with a backup in progress

function saveBackupBaseDir() {
  const chosen = store.get('saveBackupDir', '');
  return typeof chosen === 'string' && chosen ? chosen : path.join(app.getPath('documents'), 'Game Save Backups');
}

function gameSaveBackupDir(game) {
  return path.join(saveBackupBaseDir(), safeFileName(game.name));
}

/** Exe names used by more than one scanned game (emulators, runtimes): not useful for finding saves. */
function sharedExeNames() {
  const counts = new Map();
  for (const game of gamesById.values()) {
    for (const n of saveLocator.exeNames(game)) counts.set(n, (counts.get(n) || 0) + 1);
  }
  return new Set([...counts].filter(([, c]) => c > 1).map(([n]) => n));
}

/** The game's save folders: the one the user chose, or the detected ones. */
async function saveFoldersFor(game) {
  const chosen = store.get('saveFolders', {})[game.id];
  if (Array.isArray(chosen) && chosen.length > 0) {
    return { manual: true, folders: chosen.map(p => ({ path: p, source: 'Chosen by you', exists: fs.existsSync(p) })) };
  }
  const meta = store.get('gamesMetadata', {})[game.id] || {};
  const found = await saveLocator.findSaveFolders(game, {
    documentsDir: app.getPath('documents'),
    customName: meta.customName,
    excludeDirs: loadConfig().folders,
    sharedExeNames: sharedExeNames(),
  });
  return { manual: false, folders: found.map(f => ({ ...f, exists: true })) };
}

/** Earlier backups of a game: folder names (timestamps), newest first. */
function listSaveBackups(game) {
  try {
    return fs.readdirSync(gameSaveBackupDir(game), { withFileTypes: true })
      .filter(d => d.isDirectory() && fs.existsSync(path.join(gameSaveBackupDir(game), d.name, 'backup-info.json')))
      .map(d => d.name)
      .sort()
      .reverse();
  } catch {
    return [];
  }
}

async function saveInfo(game) {
  const { manual, folders } = await saveFoldersFor(game);
  const backups = listSaveBackups(game);
  return {
    manual,
    folders,
    backupCount: backups.length,
    lastBackup: backups[0] || null,
    backingUp: savesBackingUp.has(game.id),
  };
}

/** A backup's backup-info.json, or null if the backup is unreadable. */
function readBackupInfo(game, name) {
  try {
    const info = JSON.parse(fs.readFileSync(path.join(gameSaveBackupDir(game), name, 'backup-info.json'), 'utf8'));
    if (!info || !Array.isArray(info.folders)) return null;
    // Each entry: { from: original save folder, to: subfolder of the backup }
    const folders = info.folders.filter(f => f && typeof f.from === 'string' && path.isAbsolute(f.from) &&
      typeof f.to === 'string' && f.to && path.basename(f.to) === f.to && f.to !== '..' && f.to !== '.');
    return {
      name,
      createdAt: typeof info.createdAt === 'string' ? info.createdAt : null,
      bytes: typeof info.bytes === 'number' ? info.bytes : null,
      beforeRestore: info.kind === 'before-restore',
      // Set on backups an extension made (e.g. after a game was played)
      madeBy: typeof info.madeBy === 'string' && info.madeBy ? info.madeBy : null,
      folders,
    };
  } catch {
    return null;
  }
}

/**
 * Puts a backup's files back. Each backed-up folder goes to the save folder
 * it came from, which must be one of the game's current save folders (or, if
 * the game has one save folder and the backup one folder, that folder). The
 * current saves are backed up first, then replaced.
 */
async function restoreSaves(game, name) {
  if (!listSaveBackups(game).includes(name)) return { success: false, error: 'Backup not found' };
  const info = readBackupInfo(game, name);
  if (!info) return { success: false, error: 'This backup is missing its backup-info.json, so it can\'t be restored automatically.' };
  if (info.folders.length === 0) return { success: false, error: 'This backup\'s backup-info.json doesn\'t list any folders that can be restored.' };
  if (playtime.playingIds().includes(game.id)) {
    return { success: false, error: `Close ${game.name} first: it would overwrite the restored saves.` };
  }

  const { folders } = await saveFoldersFor(game);
  const current = folders.map(f => f.path);
  const plan = [];
  for (const f of info.folders) {
    let target = current.find(c => c.toLowerCase() === f.from.toLowerCase());
    if (!target && info.folders.length === 1 && current.length === 1) target = current[0];
    if (!target) {
      return { success: false, error: `This backup came from ${f.from}, which isn't this game's save folder now. Choose that folder first.` };
    }
    const source = path.join(gameSaveBackupDir(game), name, f.to);
    if (!fs.existsSync(source)) return { success: false, error: `The backup is missing its "${f.to}" folder.` };
    if (saveLocator.isInside(target, saveBackupBaseDir())) return { success: false, error: 'Refusing to restore into the backups folder.' };
    plan.push({ source, target });
  }

  const when = info.createdAt && !Number.isNaN(Date.parse(info.createdAt))
    ? new Date(info.createdAt).toLocaleString()
    : name;
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    buttons: ['Restore', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    title: 'Restore Saves',
    message: `Restore ${game.name} saves from ${when}?`,
    detail: `The current saves in:\n${plan.map(p => p.target).join('\n')}\n\nwill be replaced. They are backed up first, so you can undo this by restoring that backup.`,
  });
  if (response !== 0) return { success: false, canceled: true };

  // Back up what's there now, so the restore can be undone.
  const hasCurrentFiles = plan.some(p => fs.existsSync(p.target) && fs.readdirSync(p.target).length > 0);
  let safety = null;
  if (hasCurrentFiles) {
    safety = await backUpSaves(game, { beforeRestore: true });
    if (!safety.success) return { success: false, error: `Could not back up the current saves, so nothing was restored. ${safety.error || ''}`.trim() };
  }

  for (const { source, target } of plan) {
    try {
      await fs.promises.mkdir(target, { recursive: true });
      for (const entry of await fs.promises.readdir(target)) {
        await fs.promises.rm(path.join(target, entry), { recursive: true, force: true });
      }
      await fs.promises.cp(source, target, { recursive: true, preserveTimestamps: true });
    } catch (err) {
      return {
        success: false,
        error: `Restore failed: ${err.message}.${safety ? ' Your previous saves are in the "before restore" backup.' : ''}`,
      };
    }
  }
  return { success: true, restoredFrom: when, safetyBackup: safety ? path.basename(safety.path) : null };
}

function backupTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
}

/**
 * Copies a game's save folders into <backup dir>\<game>\<timestamp>\<folder name>.
 * `beforeRestore` marks the automatic backup made before a restore (no size prompt).
 * `madeBy` (an extension id) marks a backup an extension made: it never asks
 * anything, and saves over LARGE_SAVE_BYTES are refused instead.
 */
async function backUpSaves(game, { beforeRestore = false, madeBy = null } = {}) {
  const { folders } = await saveFoldersFor(game);
  const sources = folders.filter(f => f.exists).map(f => f.path);
  if (sources.length === 0) return { success: false, error: 'No save folder found. Choose the folder first.' };

  let total = 0;
  for (const src of sources) total += await saveLocator.folderSize(src, LARGE_SAVE_BYTES * 20);
  if (total > LARGE_SAVE_BYTES && madeBy) {
    return { success: false, tooLarge: true, error: `The saves are ${(total / 1024 ** 3).toFixed(1)} GB; back them up by hand.` };
  }
  if (total > LARGE_SAVE_BYTES && !beforeRestore) {
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'question',
      buttons: ['Back Up Anyway', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      title: 'Back Up Saves',
      message: `The save folder for ${game.name} is ${(total / 1024 ** 3).toFixed(1)} GB.`,
      detail: 'It may hold more than save files (caches, mods, screenshots). Check the folder, or choose a narrower one if this looks wrong.',
    });
    if (response !== 0) return { success: false, canceled: true };
  }

  const base = path.join(gameSaveBackupDir(game), backupTimestamp() + (beforeRestore ? ' before restore' : madeBy ? ' auto' : ''));
  let dest = base;
  for (let i = 2; fs.existsSync(dest); i++) dest = `${base} (${i})`;
  try {
    await fs.promises.mkdir(dest, { recursive: true });
    const used = new Set();
    const copied = [];
    for (const src of sources) {
      let label = safeFileName(path.basename(src)) || 'Saves';
      for (let i = 2; used.has(label.toLowerCase()); i++) label = `${safeFileName(path.basename(src))} (${i})`;
      used.add(label.toLowerCase());
      await fs.promises.cp(src, path.join(dest, label), { recursive: true, preserveTimestamps: true });
      copied.push({ from: src, to: label });
    }
    await fs.promises.writeFile(path.join(dest, 'backup-info.json'), JSON.stringify({
      game: game.name, gameFolder: game.path, createdAt: new Date().toISOString(), bytes: total, folders: copied,
      ...(beforeRestore ? { kind: 'before-restore' } : {}),
      ...(madeBy ? { kind: 'auto', madeBy } : {}),
    }, null, 2));
    return { success: true, path: dest, bytes: total };
  } catch (err) {
    await fs.promises.rm(dest, { recursive: true, force: true }).catch(() => {});
    return { success: false, error: `Backup failed: ${err.message}` };
  }
}

/** An installed game from the last scan, or null. Use this for anything that touches the game's files. */
function getGame(gameId) {
  return typeof gameId === 'string' ? gamesById.get(gameId) || null : null;
}

/** An installed game, or a remembered one that isn't installed (installed: false), or null. */
function getKnownGame(gameId) {
  return typeof gameId === 'string' ? gamesById.get(gameId) || missingById.get(gameId) || null : null;
}

// -----------------------------------------------------------------
// Launching
// -----------------------------------------------------------------

/**
 * Start a program without tying it to this app: it runs from its own folder,
 * keeps running if the launcher closes, and output can't fill a buffer.
 * Programs that need elevation (common for uninstallers) fall back to the
 * shell, which shows the UAC prompt.
 *
 * noElevation: start it as the current user even if it asks for admin
 * (Windows' RunAsInvoker compatibility layer, inherited by what it starts)
 * and never fall back to the shell's prompt. For launches nobody at this PC
 * can approve, such as a stream.
 *
 * asAdmin: start it as administrator every time, through Windows' prompt
 * (ShellExecute's "runas"), even if it doesn't ask for it. Not with noElevation.
 *
 * args: argv for the program (never parsed by a shell: spawn runs with
 * shell: false and quotes each argument). cwd: the folder it starts in
 * (default: its own folder).
 */
function startDetached(file, { noElevation = false, asAdmin = false, args = [], cwd = null } = {}) {
  const workDir = cwd || path.dirname(file);
  if (asAdmin && !noElevation) return shellExecuteWithArgs(file, args, workDir, null, { asAdmin: true });
  return new Promise((resolve) => {
    let child;
    const fallback = async (err) => {
      if (noElevation) {
        resolve({ success: false, error: `It needs administrator approval on this PC (${err.message})` });
        return;
      }
      if (args.length > 0) {
        // shell.openPath can't pass arguments: let ShellExecute (which shows the UAC prompt) start it with them.
        resolve(await shellExecuteWithArgs(file, args, workDir, err));
        return;
      }
      const shellError = await shell.openPath(file);
      if (shellError) resolve({ success: false, error: shellError || err.message });
      else resolve({ success: true });
    };

    try {
      const options = { cwd: workDir, detached: true, stdio: 'ignore', windowsHide: false, shell: false };
      if (noElevation) {
        const layers = String(process.env.__COMPAT_LAYER || '').split(/\s+/).filter(l => l && l !== 'RunAsInvoker');
        options.env = { ...process.env, __COMPAT_LAYER: [...layers, 'RunAsInvoker'].join(' ') };
      }
      child = spawn(file, args, options);
    } catch (err) {
      fallback(err);
      return;
    }

    child.once('error', (err) => {
      console.error(`Failed to start ${file}:`, err.message);
      fallback(err);
    });
    child.once('spawn', () => {
      child.unref();
      resolve({ success: true, pid: child.pid });
    });
  });
}

/**
 * Starts a program that needs elevation with arguments, through ShellExecute
 * (PowerShell's Start-Process), which shows the UAC prompt as shell.openPath
 * does. The program, the command line (quoted per argument, as spawn would)
 * and the folder reach PowerShell as environment variables, never as script
 * text, and no cmd.exe is involved.
 */
function shellExecuteWithArgs(file, args, cwd, spawnError, { asAdmin = false } = {}) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$p = @{ FilePath = $env:GLM_RUN_FILE; WorkingDirectory = $env:GLM_RUN_CWD }',
    'if ($env:GLM_RUN_ARGS) { $p.ArgumentList = $env:GLM_RUN_ARGS }',
    "if ($env:GLM_RUN_AS_ADMIN -eq '1') { $p.Verb = 'RunAs' }",
    'Start-Process @p',
  ].join('\n');
  const env = {
    ...process.env,
    GLM_RUN_FILE: file,
    GLM_RUN_CWD: cwd,
    GLM_RUN_ARGS: args.map(launchCommand.quoteArgument).join(' '),
    GLM_RUN_AS_ADMIN: asAdmin ? '1' : '',
  };
  return new Promise((resolve) => {
    execFile('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { env, windowsHide: true, timeout: 5 * 60 * 1000 },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ success: true });
          return;
        }
        const message = String(stderr || '').trim().split(/\r?\n/)[0];
        if (/canceled by the user|cancelled by the user/i.test(message)) {
          resolve({ success: false, error: 'Administrator approval was declined, so the game was not started' });
        } else {
          resolve({ success: false, error: message || (spawnError ? spawnError.message : err.message) });
        }
      });
  });
}

// Installs begun from the app, in the stores' own apps.
const storeInstalls = new StoreInstalls({
  dir: () => path.join(app.getPath('userData'), 'helpers'),
  appWindow: () => {
    if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()) return null;
    const handle = mainWindow.getNativeWindowHandle();
    return handle.length === 8 ? handle.readBigUInt64LE(0) : BigInt(handle.readUInt32LE(0));
  },
  progress: async (storeId, ref, since, resumed) => (extensions ? extensions.storeProgress(storeId, ref, since, resumed) : null),
  asks: async (storeId, ref) => (extensions ? extensions.storeAsks(storeId, ref) : false),
  onChange: (list) => {
    for (const install of list) if (install.state === 'downloading') storeQuit.running(install.store);
    sendToRenderer('store-installs', list);
  },
  onInstalled: ({ id, store: storeId, label, update }) => {
    storeQuit.done(storeId);
    const game = getKnownGame(id);
    sendToRenderer('store-installed', { name: game ? game.name : '', label, updated: update });
    sendToRenderer('stores-changed'); // scan again: it's in its folder now
  },
});

// Store apps this app opened for a download: closed when it's done.
const storeQuit = new StoreQuit({
  dir: () => path.join(app.getPath('userData'), 'helpers'),
  app: storeId => (extensions ? extensions.storeApp(storeId) : null),
  busy: async storeId => !extensions || await extensions.storeBusy(storeId),
  playing: storeId => Boolean(playtime) && playtime.playingIds().some((id) => {
    const game = getKnownGame(id);
    return Boolean(game && (game.stores || []).some(s => s.store === storeId));
  }),
  openUrl: url => shell.openExternal(url),
});

// Games paused from the app. While it runs only: when it closes or crashes, they go on.
const gamePause = new GamePause({
  dir: () => path.join(app.getPath('userData'), 'helpers'),
  onChange: (gameId, paused, ended) => {
    if (!playtime) return;
    playtime.setPaused(gameId, paused);
    if (ended) playtime.gone(gameId);
  },
  onFreed: (gameId, memory) => { if (playtime) playtime.setFreed(gameId, memory); },
});

async function pauseGame(game) {
  if (gameSaves.stateOf(game.id) === 'saving') return { success: false, error: 'The game is being saved' };
  if (!playtime || !playtime.playingIds().includes(game.id)) return { success: false, error: 'Only a game started from the app that is running now can be paused' };
  const programs = playtime.programs(game.id);
  const refusal = await gamePause.refusal(game, programs);
  if (refusal) return { success: false, error: refusal };
  const warned = store.get('pauseWarned', []);
  if (!warned.includes(game.id)) {
    const name = (store.get('gamesMetadata', {})[game.id] || {}).customName || game.name;
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: 'Pause Game',
      message: `Have you saved in ${name}?`,
      detail: 'Pausing freezes the game until you resume it. If the PC restarts or the game crashes while it\'s paused, '
        + 'everything since your last save is lost, and a few games may not survive a pause.\n\n'
        + 'Anything online disconnects. Freeing its video memory takes some seconds, and other programs may stutter meanwhile.\n\n'
        + 'This is asked once for each game.',
      buttons: ['Cancel', 'I\'ve saved, pause it'],
      defaultId: 0,
      cancelId: 0,
    });
    if (response !== 1) return { success: false, canceled: true };
    store.set('pauseWarned', [...warned, game.id]);
  }
  return gamePause.pause(game, programs);
}

// Whole running games saved to disk (experimental, a few games only).
const gameSaves = new GameSaves({
  dir: () => path.join(app.getPath('userData'), 'game-saves'),
  tool: () => (app.isPackaged ? path.join(process.resourcesPath, 'game-save') : path.join(__dirname, '..', 'build', 'game-save')),
  onChange: () => { sendToRenderer('game-saves', gameSavesInfo()); },
  onEnded: (gameId) => { if (playtime) playtime.gone(gameId); },
  toJpeg: (bmp) => {
    const start = bmp.readUInt32LE(10);
    const width = bmp.readUInt32LE(18);
    const height = bmp.readUInt32LE(22);
    const row = (width * 3 + 3) & ~3;
    const pixels = Buffer.alloc(width * height * 4, 255);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) bmp.copy(pixels, (y * width + x) * 4, start + (height - 1 - y) * row + x * 3, start + (height - 1 - y) * row + x * 3 + 3);
    }
    return nativeImage.createFromBitmap(pixels, { width, height }).toJPEG(85);
  },
});

/**
 * For the window: { supported: game ids that can be saved, checkable: { game id: why it failed its check, or '' when
 * it wasn't checked }, states: { game id: state }, saves }.
 */
function gameSavesInfo() {
  const games = [...gamesById.values()];
  return {
    supported: games.filter(g => gameSaves.supports(g)).map(g => g.id),
    checkable: Object.fromEntries(games.map(g => [g.id, gameSaves.checkable(g)]).filter(([, reason]) => reason !== null)),
    states: gameSaves.states(),
    saves: gameSaves.list().map(({ id, gameId, name, savedAt, size }) => ({ id, gameId, name, savedAt, size })),
  };
}

function shownName(game) {
  return (store.get('gamesMetadata', {})[game.id] || {}).customName || game.name;
}

/** Finds out whether a game can be saved whole, by saving it and bringing it back (asks first). */
async function checkWholeGame(game) {
  if (playtime.playingIds().includes(game.id)) return { success: false, error: 'Close the game first' };
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'info',
    title: 'Check Saving',
    message: `Check whether ${shownName(game)} can be saved to disk?`,
    detail: 'Saving whole games is experimental and barely tested: passing doesn\'t promise it always works.\n\n'
      + 'This starts the game, saves it, brings it back twice as if the PC had been restarted, and closes it. It takes about two minutes, '
      + 'and its window opens a few times. Leave the game alone meanwhile.\n\n'
      + 'Don\'t do this with online games. Your saves inside the game are not touched, and nothing of the check is kept.',
    buttons: ['Cancel', 'Check it'],
    defaultId: 1,
    cancelId: 0,
  });
  if (response !== 1) return { success: false, canceled: true };
  if (playtime.playingIds().includes(game.id)) return { success: false, error: 'Close the game first' };
  return gameSaves.check(game, { antiCheat: antiCheatOf });
}

/** Saves a running game and closes it (asks first, once per game). */
async function saveWholeGame(game) {
  if (gamePause.isPaused(game.id)) return { success: false, error: 'Resume the game first' };
  const warned = store.get('gameSaveWarned', []);
  if (!warned.includes(game.id)) {
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: 'Save and Close',
      message: `Save this moment of ${shownName(game)} and close it?`,
      detail: 'This is experimental and barely tested, so use it at your own discretion. It\'s only meant for a short while: save in the game too if you can, '
        + 'and after bringing it back, save in the game and start it the normal way as soon as you can, to avoid crashes.\n\n'
        + 'Updating the game, Windows or the graphics driver, or changing hardware breaks the save.\n\n'
        + 'It takes up to a minute and a few GB on your disk. The game closes when it\'s done.',
      buttons: ['Cancel', 'Save and close'],
      defaultId: 1,
      cancelId: 0,
    });
    if (response !== 1) return { success: false, canceled: true };
    store.set('gameSaveWarned', [...warned, game.id]);
  }
  return gameSaves.save(game.id);
}

/** Opens a store's own app at a game: action 'install', 'update' or 'uninstall'. */
async function openStore(entry, action, game) {
  const url = extensions && entry ? extensions.storeUrl(entry.store, action, entry.ref) : null;
  if (!url) return { success: false, error: 'That store isn\'t available. Check Settings → Extensions.' };
  try {
    let windows = await extensions.storeWindow(entry.store).catch(() => null);
    // The Update button is in the store's main window, also in a store with small ones.
    if (windows && action === 'update') windows = { ...windows, dialogs: false, closes: windows.closes || windows.dialogs };
    // A store with small windows of its own shows one for uninstalling too.
    const follow = windows && (action !== 'uninstall' || windows.dialogs || windows.closes);
    await storeInstalls.before(follow ? windows : null);
    if (action !== 'uninstall') await storeQuit.before(entry.store);
    await shell.openExternal(url);
    if (action === 'uninstall') followRemoval(game, entry);
    if (action !== 'uninstall') {
      storeInstalls.track({ update: action === 'update', id: game.id, store: entry.store, label: entry.label, ref: entry.ref, closeWhen: !windows ? null : windows.dialogs ? 'accepted' : windows.closes ? 'downloading' : null });
    }
    return { success: true, via: entry.label };
  } catch (err) {
    return { success: false, error: `Could not open ${entry.label}: ${err.message}` };
  }
}

/** After an uninstall was asked of a store: when the game has gone, scan again. */
function followRemoval(game, entry) {
  const dir = entry.installDir || game.path;
  if (!dir) return;
  const manifest = entry.store === 'steam' ? path.join(path.dirname(path.dirname(dir)), `appmanifest_${entry.ref}.acf`) : null;
  const file = manifest && fs.existsSync(manifest) ? manifest : dir;
  if (!fs.existsSync(file)) return;
  storeInstalls.trackRemoval(file, () => {
    sendToRenderer('store-installed', { name: game.name, label: entry.label, removed: true });
    sendToRenderer('stores-changed');
  });
}

const UPDATES_EVERY_MS = 60 * 1000;
const UPDATES_WATCHED_MS = 5 * 1000; // while the Downloads view is open
let updatesReadAt = 0;

/** Marks the installed store copies that have an update waiting (stores[].update). Returns [{ id, store }]. */
async function readStoreUpdates(games) {
  updatesReadAt = Date.now();
  const updates = extensions ? await extensions.storeUpdates() : new Map();
  const list = [];
  for (const game of games) {
    for (const s of game.stores || []) {
      s.update = Boolean(s.installed && updates.has(s.store) && updates.get(s.store).has(s.ref));
      if (s.update) list.push({ id: game.id, store: s.store });
    }
  }
  return list;
}

/** Follow installs and updates the user started in a store's own app, or before this app was started. */
async function resumeStoreInstalls(games) {
  const downloads = extensions ? await extensions.storeDownloads() : new Map();
  storeInstalls.resume(games.flatMap(game => (game.stores || [])
    .filter(s => (!s.installed || s.update) && downloads.has(s.store) && downloads.get(s.store).has(s.ref))
    .map(s => ({ id: game.id, store: s.store, label: s.label, ref: s.ref, update: Boolean(s.installed) }))));
}

/** Stores find updates at any time: look again when the user comes back to the window. */
async function refreshStoreUpdates(every = UPDATES_EVERY_MS) {
  if (Date.now() - updatesReadAt < every) return;
  const games = [...gamesById.values(), ...missingById.values()];
  sendToRenderer('store-updates', await readStoreUpdates(games));
  await resumeStoreInstalls(games);
}

async function openSteamUrl(url) {
  try {
    await shell.openExternal(url);
    return { success: true };
  } catch (err) {
    return { success: false, error: `Could not open Steam: ${err.message}` };
  }
}

// -----------------------------------------------------------------
// IPC
// -----------------------------------------------------------------

/** One scan at a time; callers that arrive mid-scan (UI, shortcut launches) share its result. */
function runScan() {
  if (scanPromise) return scanPromise;

  const generation = ++scanGeneration;
  scanPromise = scanAllFolders()
    .then((result) => {
      if (extensions) extensions.emit('games-scanned', gamesForExtensions());
      computeMissingSizes(generation).catch(err => console.error('Size computation failed:', err));
      return result;
    })
    .catch((err) => {
      console.error('Scan failed:', err);
      return { error: `Scan failed: ${err.message}` };
    })
    .finally(() => {
      scanPromise = null;
    });
  return scanPromise;
}

/**
 * Let extensions prepare for a launch (e.g. write driver settings for the exe) before it starts.
 * launch: { launchWith, launched } (see launchGame).
 */
async function beforeLaunch(game, launch) {
  if (!extensions) return;
  await extensionsStarted;
  const withEdits = gamesForExtensions().find(g => g.id === game.id) || game;
  await extensions.runBeforeLaunch({ ...withEdits, ...launch });
}

/**
 * Launches a scanned game: the given exe, 'steam', 'custom' (its custom
 * command), or (by default) the Launch button's target. Starts play time
 * tracking on success.
 * remember: false starts it without making it the Launch button's target
 * (an extension's alternative launch, such as a mod loader).
 * requestedExtension: the extension named with --with=, told to before-launch handlers.
 * savable: start it so that it can be saved whole (game-saves.js): { from: a save to bring back, or null }.
 *
 * Extensions are told what was started: launchWith is the program's path (the
 * exe, or a custom command's program) or 'steam', and launched is
 * { kind: 'exe' | 'steam' | 'custom', program, args, cwd } (args: the argv
 * after placeholders; program and cwd are null for Steam).
 */
async function launchGame(game, exePath = null, { noElevation = false, remember = true, requestedExtension = null, savable = null } = {}) {
  // Playing a paused game (a shortcut, a stream) is going on with it.
  if (gamePause.isPaused(game.id)) return { ...await gamePause.resume(game.id), ...launchInfo(game) };
  if (savable && playtime.playingIds().includes(game.id)) return { success: false, error: 'It is running already' };
  if (gameSaves.stateOf(game.id) === 'checking') return { success: false, error: 'The game is being checked' };
  const target = savable ? 'savable' : exePath || resolveLaunchTarget(game);
  if (!target) return { success: false, error: 'No executable found for this game' };

  let result;
  let launch;
  try {
    if (savable) {
      const run = savable.from || gameSaves.supports(game) ? gameSaves.programOf(game, savable.from) : null;
      if (!run) return { success: false, error: 'This game can\'t be saved from the app' };
      launch = { launchWith: run.program, launched: { kind: 'exe', ...run } };
    } else if (target === CUSTOM_TARGET) {
      const command = resolveCustomCommand(game);
      launch = { launchWith: command.program, launched: { kind: 'custom', program: command.program, args: command.argv, cwd: command.cwd } };
    } else if (target === STEAM_TARGET) {
      // Steam games go through Steam so DRM, overlays and launch options work.
      if (!game.appid || !/^\d+$/.test(String(game.appid))) return { success: false, error: 'This game is not from Steam' };
      const argv = launchCommand.expandArguments(launchArgsFor(game.id, STEAM_TARGET), placeholderVars(game));
      launch = { launchWith: STEAM_TARGET, launched: { kind: 'steam', program: null, args: argv, cwd: null } };
    } else {
      if (!game.executables.includes(target)) {
        return { success: false, error: 'Unknown executable' };
      }
      if (!fs.existsSync(target)) {
        return { success: false, error: `Executable not found: ${target}` };
      }
      const argv = launchCommand.expandArguments(launchArgsFor(game.id, target), placeholderVars(game));
      launch = { launchWith: target, launched: { kind: 'exe', program: target, args: argv, cwd: path.dirname(target) } };
    }
  } catch (err) {
    return { success: false, error: err.message, ...launchInfo(game) };
  }

  await beforeLaunch(game, { ...launch, requestedExtension });
  const { launched } = launch;
  if (savable) {
    result = await gameSaves.start(game, savable.from);
  } else if (launched.kind === 'steam') {
    // steam://run/<appid>//<args>/ passes arguments on to the game (Steam asks the user to allow them);
    // without arguments the usual rungameid.
    const url = launched.args.length > 0
      ? `steam://run/${game.appid}//${encodeURIComponent(launched.args.map(launchCommand.quoteArgument).join(' '))}/`
      : `steam://rungameid/${game.appid}`;
    result = await openSteamUrl(url);
  } else {
    // The game's setting; a launch nobody at this PC can approve (noElevation, such as a stream) never asks.
    const adminMode = runAsAdminFor(game.id);
    result = await startDetached(launched.program, {
      noElevation: noElevation || adminMode === 'no',
      asAdmin: !noElevation && adminMode === 'yes',
      args: launched.args,
      cwd: launched.cwd,
    });
  }

  if (result.success) {
    if (remember && !savable) rememberLaunchTarget(game, target);
    // A custom command's program usually lives outside the game's folder (an emulator): watch it too.
    // (and the process it started, whose real path can differ: app aliases such as notepad.exe).
    const custom = launched.kind === 'custom';
    playtime.track(game, { programs: custom ? [launched.program] : [], pids: custom && result.pid ? [result.pid] : [], launch });
    if (extensions) extensions.emit('game-launched', { ...gameForExtensions(game), launchedWith: launch.launchWith, launched });
  } else {
    // Before-launch handlers ran; let extensions undo what they set up.
    afterExit({ id: game.id, outcome: 'launch-failed', session: null, appWasClosed: false, launch });
  }
  const { pid, ...reply } = result;
  return { ...reply, ...launchInfo(game) };
}

/**
 * The cover ('cover') or banner ('hero') image shown for a game, as { dataUrl }
 * or { error }: the user's pick, else an extension's suggestion, else the scan's art.
 */
async function loadCoverImage(gameId, kind = 'cover') {
  // Remembered games too: Steam keeps its library art after an uninstall, and custom covers are the app's own.
  const game = getKnownGame(gameId);
  if (!game) return { error: 'Game not found' };
  // A cover or banner suggested by an extension (ctx.metadata) is used unless the user picked their own.
  if (extensions && !game.customCover) {
    const suggested = await extensions.metadataImage(game.id, kind);
    if (suggested) return { dataUrl: suggested };
  }
  let imagePath = kind === 'hero' ? game.heroImage : game.coverImage;
  if (!imagePath && !game.installed && extensions) {
    for (const s of game.stores || []) {
      imagePath = await extensions.storeImage(s.store, s.ref, kind);
      if (imagePath) break;
    }
  }
  if (!imagePath) return { error: 'No image' };
  if (!game.installed && !IMAGE_MIME_TYPES[path.extname(imagePath).toLowerCase()]) return { error: 'No image' };

  try {
    const buffer = await fs.promises.readFile(imagePath);
    const mimeType = IMAGE_MIME_TYPES[path.extname(imagePath).toLowerCase()] || 'application/octet-stream';
    return { dataUrl: `data:${mimeType};base64,${buffer.toString('base64')}` };
  } catch (err) {
    console.error(`Error loading image for ${game.name}:`, err.message);
    return { error: err.message };
  }
}

function registerIPCHandlers() {
  ipcMain.handle('scan-games', async () => {
    await extensionsStarted; // so genre suggestions from extensions are in the result
    const result = await runScan();
    if (!result.games || !extensions) return result;
    return {
      ...result,
      games: result.games.map(g => ({
        ...g,
        genreSuggestion: extensions.genreSuggestion(g.id),
        metadataSuggestion: extensions.metadataSuggestion(g.id),
      })),
    };
  });

  ipcMain.handle('create-shortcut', async (event, gameId) => createDesktopShortcut(getGame(gameId)));

  ipcMain.handle('get-config', async () => {
    return { folders: loadConfig().folders };
  });

  // The folder an owned game was installed in, when it isn't a library folder yet.
  ipcMain.handle('add-game-folder', async (event, gameId) => {
    const game = typeof gameId === 'string' ? missingById.get(gameId) : null;
    if (!game || !game.folderToAdd) return { success: false, error: 'That folder can\'t be added from here. Use Settings → Library & Data.' };
    const config = loadConfig();
    if (!config.folders.some(f => samePath(f, game.folderToAdd))) {
      config.folders.push(game.folderToAdd);
      saveConfig(config);
    }
    return { success: true, folder: game.folderToAdd };
  });

  ipcMain.handle('add-folder', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ['openDirectory'],
      title: 'Select Game Folder',
    });

    if (result.canceled || result.filePaths.length === 0) {
      return { success: false, canceled: true };
    }

    const config = loadConfig();
    const folder = result.filePaths[0];

    if (config.folders.some(f => samePath(f, folder))) {
      return { success: false, error: 'That folder is already in your library', folders: config.folders };
    }

    config.folders.push(folder);
    saveConfig(config);
    return { success: true, folders: config.folders };
  });

  ipcMain.handle('remove-folder', async (event, folderPath) => {
    const config = loadConfig();
    config.folders = config.folders.filter(f => f !== folderPath);
    saveConfig(config);
    // Its games aren't kept as "uninstalled": the user took the whole folder out of the library.
    forgetRemovedLibraries(config.folders);
    return { success: true, folders: config.folders };
  });

  ipcMain.handle('launch-game', async (event, gameId, exePath = null) => {
    const game = getGame(gameId);
    if (!game) return { success: false, error: 'Game not found. Try rescanning.' };
    return launchGame(game, exePath);
  });

  ipcMain.handle('pause-game', async (event, gameId) => {
    const game = getGame(gameId);
    return game ? pauseGame(game) : { success: false, error: 'Game not found. Try rescanning.' };
  });
  ipcMain.handle('resume-game', async (event, gameId) => gamePause.resume(gameId));

  // Force close a paused game (asks first).
  ipcMain.handle('close-paused-game', async (event, gameId) => {
    const game = getKnownGame(gameId);
    if (!game || !gamePause.isPaused(game.id)) return { success: false, error: 'The game isn\'t paused' };
    const name = (store.get('gamesMetadata', {})[game.id] || {}).customName || game.name;
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: 'Force Close',
      message: `Force close ${name}?`,
      detail: 'Anything since your last save is lost. To save first, resume the game.',
      buttons: ['Cancel', 'Force close'],
      defaultId: 0,
      cancelId: 0,
    });
    if (response !== 1) return { success: false, canceled: true };
    return gamePause.close(game.id);
  });

  // Whole games saved to disk.
  ipcMain.handle('game-saves', () => gameSavesInfo());
  ipcMain.handle('game-save-start', async (event, gameId) => {
    const game = getGame(gameId);
    return game ? launchGame(game, null, { savable: { from: null } }) : { success: false, error: 'Game not found. Try rescanning.' };
  });
  ipcMain.handle('game-save-check', async (event, gameId) => {
    const game = getGame(gameId);
    return game ? checkWholeGame(game) : { success: false, error: 'Game not found. Try rescanning.' };
  });
  ipcMain.handle('game-save-now', async (event, gameId) => {
    const game = getGame(gameId);
    return game ? saveWholeGame(game) : { success: false, error: 'Game not found. Try rescanning.' };
  });
  ipcMain.handle('game-save-back', async (event, id) => {
    const save = typeof id === 'string' ? gameSaves.get(id) : null;
    if (!save) return { success: false, error: 'That save is gone' };
    const game = getGame(save.gameId);
    return game ? launchGame(game, null, { savable: { from: id } }) : { success: false, error: 'The game isn\'t in your library now' };
  });
  ipcMain.handle('game-save-delete', async (event, id) => {
    const save = typeof id === 'string' ? gameSaves.get(id) : null;
    if (!save) return { success: false, error: 'That save is gone' };
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: 'Delete Save',
      message: `Delete this saved moment of ${save.name}?`,
      detail: 'It can\'t be undone. Your saves inside the game are not touched.',
      buttons: ['Cancel', 'Delete'],
      defaultId: 0,
      cancelId: 0,
    });
    if (response !== 1) return { success: false, canceled: true };
    return gameSaves.remove(id);
  });
  ipcMain.handle('game-save-picture', (event, id) => {
    const picture = typeof id === 'string' ? gameSaves.picture(id) : null;
    return picture ? `data:${picture.type};base64,${picture.data.toString('base64')}` : null;
  });

  // Choose what the Launch button starts, without starting it.
  ipcMain.handle('set-launch-target', async (event, gameId, target) => {
    const game = getGame(gameId);
    if (!game) return { success: false, error: 'Game not found. Try rescanning.' };
    if (target === CUSTOM_TARGET) {
      if (!customCommandFor(game.id)) return { success: false, error: 'This game has no custom command' };
    } else if (target === STEAM_TARGET) {
      if (!game.appid) return { success: false, error: 'This game is not from Steam' };
    } else if (!game.executables.includes(target)) {
      return { success: false, error: 'Unknown executable' };
    } else if (!fs.existsSync(target)) {
      return { success: false, error: `Executable not found: ${target}` };
    }
    rememberLaunchTarget(game, target);
    return { success: true, ...launchInfo(game) };
  });

  // Custom launch command: { program, args, startIn }. Checked here (an existing .exe by full
  // path, arguments that parse, a "Start in" folder that exists), saved, and made the
  // Launch button's target. Extensions have no way to set one.
  ipcMain.handle('save-launch-command', async (event, gameId, input) => {
    const game = getGame(gameId);
    if (!game) return { success: false, error: 'Game not found. Try rescanning.' };
    let command;
    try {
      command = launchCommand.validateCommand(input);
      resolveCustomCommand(game, command); // placeholders have values, "Start in" exists
    } catch (err) {
      return { success: false, error: err.message };
    }
    const commands = store.get('customCommands', {});
    commands[game.id] = { ...command, active: true };
    store.set('customCommands', commands);
    refreshLaunchInfo(game);
    return { success: true, ...launchInfo(game) };
  });

  // Delete the custom command; the Launch button goes back to the game's own exe or Steam.
  ipcMain.handle('remove-launch-command', async (event, gameId) => {
    const game = getGame(gameId);
    if (!game) return { success: false, error: 'Game not found. Try rescanning.' };
    const commands = store.get('customCommands', {});
    delete commands[game.id];
    store.set('customCommands', commands);
    refreshLaunchInfo(game);
    return { success: true, ...launchInfo(game) };
  });

  // The command line a custom command would run, for the form's live preview. Starts nothing.
  ipcMain.handle('preview-launch-command', async (event, gameId, input) => {
    const game = getGame(gameId);
    if (!game) return { success: false, error: 'Game not found. Try rescanning.' };
    try {
      const resolved = resolveCustomCommand(game, launchCommand.validateCommand(input));
      return { success: true, commandLine: resolved.commandLine, cwd: resolved.cwd, argv: resolved.argv };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Arguments for one of the game's own targets (an exe of the game, or 'steam').
  ipcMain.handle('set-launch-args', async (event, gameId, target, args) => {
    const game = getGame(gameId);
    if (!game) return { success: false, error: 'Game not found. Try rescanning.' };
    if (target === STEAM_TARGET ? !game.appid : !game.executables.includes(target)) {
      return { success: false, error: 'Unknown launch option' };
    }
    let text;
    try {
      text = launchCommand.validateArgumentsText(args);
      launchCommand.expandArguments(text, placeholderVars(game));
    } catch (err) {
      return { success: false, error: err.message };
    }
    const all = store.get('launchArgs', {});
    const forGame = all[game.id] && typeof all[game.id] === 'object' ? { ...all[game.id] } : {};
    if (text) forGame[target] = text;
    else delete forGame[target];
    if (Object.keys(forGame).length > 0) all[game.id] = forGame;
    else delete all[game.id];
    store.set('launchArgs', all);
    refreshLaunchInfo(game);
    return { success: true, ...launchInfo(game) };
  });

  // The game's full screen shortcut (Game Streaming presses it on this PC): text such as 'F11' or
  // 'Alt+Enter', '' for none, null for the default (F11 while a custom command is the Launch button).
  ipcMain.handle('set-fullscreen-key', async (event, gameId, text) => {
    const game = getGame(gameId);
    if (!game) return { success: false, error: 'Game not found. Try rescanning.' };
    let value;
    try {
      if (text === null) value = undefined;
      else if (typeof text !== 'string') throw new Error('Type a shortcut such as F11 or Alt+Enter');
      else if (text.trim() === '' || /^none$/i.test(text.trim())) value = '';
      else value = fullscreenKey.parseFullscreenKey(text);
    } catch (err) {
      return { success: false, error: err.message };
    }
    const all = store.get('fullscreenKeys', {});
    if (value === undefined) delete all[game.id];
    else all[game.id] = value;
    store.set('fullscreenKeys', all);
    refreshLaunchInfo(game);
    return { success: true, ...launchInfo(game) };
  });

  // Run as administrator: 'default' (only if the game asks), 'yes' (always, with Windows' prompt)
  // or 'no' (never: as the current user even if it asks). For the game's exe or custom command.
  ipcMain.handle('set-run-as-admin', async (event, gameId, mode) => {
    const game = getGame(gameId);
    if (!game) return { success: false, error: 'Game not found. Try rescanning.' };
    if (!RUN_AS_ADMIN_MODES.includes(mode)) return { success: false, error: 'Unknown choice' };
    const all = store.get('runAsAdmin', {});
    if (mode === 'default') delete all[game.id];
    else all[game.id] = mode;
    store.set('runAsAdmin', all);
    refreshLaunchInfo(game);
    return { success: true, ...launchInfo(game) };
  });

  // File pickers for the custom command form: kind 'program' (.exe) or 'folder'. Returns { path } or { canceled }.
  ipcMain.handle('browse-launch-path', async (event, kind, current) => {
    const start = typeof current === 'string' && /^[A-Za-z]:\\/.test(current.trim()) ? current.trim() : undefined;
    const result = await dialog.showOpenDialog(mainWindow, kind === 'folder'
      ? { title: 'Start in folder', properties: ['openDirectory'], defaultPath: start }
      : { title: 'Choose program', properties: ['openFile'], defaultPath: start, filters: [{ name: 'Programs', extensions: ['exe'] }] });
    if (result.canceled || result.filePaths.length === 0) return { canceled: true };
    return { path: result.filePaths[0] };
  });

  ipcMain.handle('open-game-folder', async (event, gameId) => {
    const game = getGame(gameId);
    if (!game) return { success: false, error: 'Game not found. Try rescanning.' };
    const error = await shell.openPath(game.path);
    return error ? { success: false, error } : { success: true };
  });

  ipcMain.handle('load-cover-image', async (event, gameId, kind = 'cover') => loadCoverImage(gameId, kind));

  ipcMain.handle('load-exe-icon', async (event, gameId) => {
    const game = getGame(gameId);
    const exe = game && game.executables[0];
    if (!exe) return { error: 'No executable' };
    try {
      const icon = await app.getFileIcon(exe, { size: 'large' });
      return icon.isEmpty() ? { error: 'No icon' } : { dataUrl: icon.toDataURL() };
    } catch (err) {
      return { error: err.message };
    }
  });

  ipcMain.handle('run-uninstaller', async (event, gameId) => {
    const game = getKnownGame(gameId);
    const storeCopy = game && (game.stores || []).find(s => s.installed && s.canUninstall);
    if (!game || (!game.installed && !storeCopy)) return { success: false, error: 'Game not found. Try rescanning.' };

    if (storeCopy && storeCopy.store !== 'steam') {
      // Not every store asks before it uninstalls, so the app does.
      const { response } = await dialog.showMessageBox(mainWindow, {
        type: 'warning',
        title: 'Uninstall Game',
        message: `Uninstall "${game.name}" with ${storeCopy.label}?`,
        detail: `${storeCopy.label} opens and removes the game from this PC. You still own it and can install it again.`,
        buttons: ['Cancel', 'Uninstall'],
        defaultId: 0,
        cancelId: 0,
      });
      if (response !== 1) return { success: false, canceled: true };
      return openStore(storeCopy, 'uninstall', game);
    }
    // Steam asks itself, in its own small window.
    if (storeCopy) return openStore(storeCopy, 'uninstall', game);

    if (game.appid) {
      // Steam shows its own confirmation dialog.
      const result = await openSteamUrl(`steam://uninstall/${game.appid}`);
      if (result.success) followRemoval(game, { store: 'steam', label: 'Steam', ref: String(game.appid) });
      return { ...result, via: 'Steam' };
    }

    if (!game.uninstallerPath || !fs.existsSync(game.uninstallerPath)) {
      return { success: false, error: 'Uninstaller not found' };
    }

    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: 'Uninstall Game',
      message: `Run the uninstaller for "${game.name}"?`,
      detail: game.uninstallerPath,
      buttons: ['Cancel', 'Run Uninstaller'],
      defaultId: 0,
      cancelId: 0,
    });
    if (response !== 1) return { success: false, canceled: true };

    return startDetached(game.uninstallerPath);
  });

  // Steam's install dialog for a Steam game that isn't installed any more.
  ipcMain.handle('steam-install', async (event, gameId) => {
    const game = missingById.get(gameId);
    if (!game || !game.appid || !/^\d+$/.test(String(game.appid))) return { success: false, error: 'Not an uninstalled Steam game' };
    return openSteamUrl(`steam://install/${game.appid}`);
  });

  // The store's own app, at installing a game that isn't installed.
  ipcMain.handle('store-install', async (event, gameId, storeId) => {
    const game = typeof gameId === 'string' ? missingById.get(gameId) : null;
    const entry = game && (game.stores || []).find(s => s.store === storeId && !s.installed);
    if (!entry) return { success: false, error: 'That game can\'t be installed from there. Try rescanning.' };
    return openStore(entry, 'install', game);
  });
  // The store's own app, at an installed game that has an update.
  ipcMain.handle('store-update', async (event, gameId, storeId) => {
    const game = typeof gameId === 'string' ? getKnownGame(gameId) : null;
    const entry = game && (game.stores || []).find(s => s.store === storeId && s.installed);
    if (!entry) return { success: false, error: 'That game can\'t be updated from there. Try rescanning.' };
    return openStore(entry, 'update', game);
  });
  ipcMain.handle('store-installs', () => storeInstalls.list());
  ipcMain.handle('store-refresh', () => refreshStoreUpdates(UPDATES_WATCHED_MS));

  // Remove a game that isn't installed from the library for good (asks first).
  ipcMain.handle('forget-game', async (event, gameId) => {
    const game = typeof gameId === 'string' ? missingById.get(gameId) : null;
    if (!game) return { success: false, error: getGame(gameId) ? 'This game is installed' : 'Game not found' };
    if (isOwnedId(game.id)) return { success: false, error: 'You own this game, so it stays in the list. Hide it instead.' };
    const name = (store.get('gamesMetadata', {})[game.id] || {}).customName || game.name;
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: 'Remove from Library',
      message: `Remove "${name}" from your library?`,
      detail: 'Its play time, favorite, collections, custom name, genres and cover are deleted. '
        + 'Save backups are kept. If you install it again it comes back as a new game.\n\n' + game.path,
      buttons: ['Cancel', 'Remove'],
      defaultId: 0,
      cancelId: 0,
    });
    if (response !== 1) return { success: false, canceled: true };
    forgetGame(game.id);
    libraryChanged();
    if (extensions) extensions.emit('game-removed', { id: game.id, name: game.name });
    return { success: true };
  });

  ipcMain.handle('get-all-metadata', async () => {
    return { metadata: store.get('gamesMetadata', {}) };
  });

  ipcMain.handle('edit-game-metadata', async (event, gameId, metadata) => {
    if (!getKnownGame(gameId) || !metadata || typeof metadata !== 'object') {
      return { success: false, error: 'Invalid metadata' };
    }
    const clean = {};
    if ('genres' in metadata) {
      if (metadata.genres === null) {
        clean.genres = null; // revert to detected genres
      } else if (Array.isArray(metadata.genres)) {
        clean.genres = [...new Set(metadata.genres
          .filter(g => typeof g === 'string')
          .map(g => g.trim().slice(0, 40))
          .filter(Boolean))].slice(0, 20);
      } else {
        return { success: false, error: 'Invalid genres' };
      }
    }
    if ('customName' in metadata) {
      const name = typeof metadata.customName === 'string' ? metadata.customName.trim().slice(0, 200) : '';
      clean.customName = name || null;
    }
    const allGames = store.get('gamesMetadata', {});
    allGames[gameId] = { ...allGames[gameId], ...clean };
    store.set('gamesMetadata', allGames);
    return { success: true, metadata: allGames[gameId] };
  });

  // Favorites, recently played and hidden games (lists of game ids). These
  // were kept in the window's localStorage before; hadLists=false tells the
  // window to move its old copies here.
  ipcMain.handle('lists-get', async () => {
    return {
      hadLists: store.has('favorites'),
      favorites: backup.cleanIdList(store.get('favorites', [])),
      recentlyPlayed: backup.cleanIdList(store.get('recentlyPlayed', [])),
      hiddenGames: backup.cleanIdList(store.get('hiddenGames', [])),
    };
  });

  ipcMain.handle('lists-save', async (event, lists) => {
    if (!lists || typeof lists !== 'object') return { success: false, error: 'Invalid lists' };
    for (const key of ['favorites', 'recentlyPlayed', 'hiddenGames']) {
      if (key in lists) store.set(key, backup.cleanIdList(lists[key]));
    }
    if ('favorites' in lists || 'hiddenGames' in lists) libraryChanged();
    return { success: true };
  });

  ipcMain.handle('library-export', async (event, uiSettings) => {
    const date = new Date().toISOString().slice(0, 10);
    const result = await dialog.showSaveDialog(mainWindow, {
      title: 'Export Library Data',
      defaultPath: path.join(app.getPath('documents'), `game-library-backup-${date}.json`),
      filters: [{ name: 'Library backup', extensions: ['json'] }],
    });
    if (result.canceled || !result.filePath) return { success: false, canceled: true };
    try {
      const data = backup.createBackup(store, loadConfig().folders, uiSettings, coversForBackup(), extensionIds());
      fs.writeFileSync(result.filePath, JSON.stringify(data, null, 2));
      return { success: true, filePath: result.filePath };
    } catch (err) {
      return { success: false, error: `Could not save the backup: ${err.message}` };
    }
  });

  ipcMain.handle('library-import', async (event, currentUiSettings) => {
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: 'Import Library Data',
      properties: ['openFile'],
      filters: [{ name: 'Library backup', extensions: ['json'] }],
    });
    if (picked.canceled || picked.filePaths.length === 0) return { success: false, canceled: true };

    let data;
    try {
      const stat = fs.statSync(picked.filePaths[0]);
      if (stat.size > 300 * 1024 * 1024) throw new Error('This file is too large to be a library backup.');
      const parsed = JSON.parse(fs.readFileSync(picked.filePaths[0], 'utf8'));
      data = backup.readBackup(parsed, { cleanCollections });
    } catch (err) {
      const message = err instanceof SyntaxError ? 'This file is not a Game Library Manager backup.' : err.message;
      return { success: false, error: message };
    }

    const when = data.exportedAt && !Number.isNaN(Date.parse(data.exportedAt))
      ? ` from ${new Date(data.exportedAt).toLocaleString()}`
      : '';
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      buttons: ['Replace My Library Data', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      title: 'Import Library Data',
      message: `Replace your current library data with this backup${when}?`,
      detail: `The backup has ${backup.describeBackup(data)}.

` +
        'Your current data is saved to the "backups" folder first, so this can be undone by importing that file.',
    });
    if (response !== 0) return { success: false, canceled: true };

    try {
      const backupsDir = path.join(app.getPath('userData'), 'backups');
      fs.mkdirSync(backupsDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const safetyCopy = backup.createBackup(store, loadConfig().folders, currentUiSettings, coversForBackup(), extensionIds());
      fs.writeFileSync(path.join(backupsDir, `before-import-${stamp}.json`), JSON.stringify(safetyCopy, null, 2));
    } catch (err) {
      return { success: false, error: `Could not save a copy of your current data, so nothing was imported: ${err.message}` };
    }

    backup.applyBackup(store, data);
    for (const game of gamesById.values()) refreshLaunchInfo(game);
    saveConfig({ ...loadConfig(), folders: data.folders });
    forgetRemovedLibraries(data.folders);
    // Running extensions whose data was replaced start again from the imported data.
    if (extensions) {
      await extensions.restart(Object.keys(data.extensionData))
        .catch(err => console.error('Restarting extensions after import failed:', err));
    }
    try {
      restoreCoversFromBackup(data.customCovers);
    } catch (err) {
      console.error('Restoring covers failed:', err);
    }
    return { success: true, uiSettings: data.uiSettings };
  });

  ipcMain.handle('cover-choose', async (event, gameId) => {
    const game = getKnownGame(gameId); // the cover is saved in the app's own folder
    if (!game) return { success: false, error: 'Game not found. Try rescanning.' };
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: `Choose a Cover for ${game.name}`,
      properties: ['openFile'],
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'bmp', 'gif'] }],
    });
    if (picked.canceled || picked.filePaths.length === 0) return { success: false, canceled: true };
    const file = picked.filePaths[0];
    const encoded = encodeCover(nativeImage.createFromPath(file), path.extname(file).toLowerCase() === '.png');
    if (!encoded) return { success: false, error: 'Could not read that image. Use a PNG or JPG file.' };
    try {
      applyCustomCover(game, storeCustomCover(game.id, encoded));
    } catch (err) {
      return { success: false, error: `Could not save the cover: ${err.message}` };
    }
    return {
      success: true,
      dataUrl: imageDataUrl(game.coverImage, encoded.buffer),
      coverImage: game.coverImage,
      heroImage: game.heroImage,
    };
  });

  ipcMain.handle('cover-reset', async (event, gameId) => {
    const game = getKnownGame(gameId);
    if (!game) return { success: false, error: 'Game not found. Try rescanning.' };
    const covers = store.get('customCovers', {});
    if (covers[gameId]) {
      fs.rmSync(path.join(coversDir(), covers[gameId]), { force: true });
      delete covers[gameId];
      store.set('customCovers', covers);
    }
    removeCustomCover(game);
    return { success: true, coverImage: game.coverImage, heroImage: game.heroImage };
  });

  ipcMain.handle('saves-get', async (event, gameId) => {
    const game = getGame(gameId);
    if (!game) return { success: false, error: 'Game not found. Try rescanning.' };
    return { success: true, ...await saveInfo(game) };
  });

  ipcMain.handle('saves-open', async (event, gameId, folderPath) => {
    const game = getGame(gameId);
    if (!game) return { success: false, error: 'Game not found. Try rescanning.' };
    // Only open folders this game's save lookup actually returned.
    const { folders } = await saveFoldersFor(game);
    if (!folders.some(f => f.path === folderPath)) return { success: false, error: 'Unknown save folder' };
    const error = await shell.openPath(folderPath);
    return error ? { success: false, error } : { success: true };
  });

  ipcMain.handle('saves-choose', async (event, gameId) => {
    const game = getGame(gameId);
    if (!game) return { success: false, error: 'Game not found. Try rescanning.' };
    const { folders } = await saveFoldersFor(game);
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: `Choose the Save Folder for ${game.name}`,
      defaultPath: folders[0] ? folders[0].path : app.getPath('documents'),
      properties: ['openDirectory'],
    });
    if (picked.canceled || picked.filePaths.length === 0) return { success: false, canceled: true };
    const folder = picked.filePaths[0];
    if (saveLocator.isInside(folder, saveBackupBaseDir())) {
      return { success: false, error: 'That folder is inside your save backups folder.' };
    }
    const chosen = store.get('saveFolders', {});
    chosen[game.id] = [folder];
    store.set('saveFolders', chosen);
    return { success: true, ...await saveInfo(game) };
  });

  ipcMain.handle('saves-reset', async (event, gameId) => {
    const game = getGame(gameId);
    if (!game) return { success: false, error: 'Game not found. Try rescanning.' };
    const chosen = store.get('saveFolders', {});
    delete chosen[game.id];
    store.set('saveFolders', chosen);
    return { success: true, ...await saveInfo(game) };
  });

  ipcMain.handle('saves-backup', async (event, gameId) => {
    const game = getGame(gameId);
    if (!game) return { success: false, error: 'Game not found. Try rescanning.' };
    if (savesBackingUp.has(game.id)) return { success: false, error: 'A backup of this game is already running.' };
    savesBackingUp.add(game.id);
    let result;
    try {
      result = await backUpSaves(game);
    } finally {
      savesBackingUp.delete(game.id);
    }
    return { ...result, ...await saveInfo(game) };
  });

  ipcMain.handle('saves-list-backups', async (event, gameId) => {
    const game = getGame(gameId);
    if (!game) return { success: false, error: 'Game not found. Try rescanning.' };
    const backups = listSaveBackups(game).map(name => readBackupInfo(game, name)).filter(Boolean)
      .map(({ name, createdAt, bytes, beforeRestore, madeBy }) => ({ name, createdAt, bytes, beforeRestore, automatic: Boolean(madeBy) }));
    return { success: true, backups };
  });

  ipcMain.handle('saves-restore', async (event, gameId, name) => {
    const game = getGame(gameId);
    if (!game) return { success: false, error: 'Game not found. Try rescanning.' };
    if (typeof name !== 'string') return { success: false, error: 'Backup not found' };
    if (savesBackingUp.has(game.id)) return { success: false, error: 'A backup or restore of this game is already running.' };
    savesBackingUp.add(game.id);
    let result;
    try {
      result = await restoreSaves(game, name);
    } finally {
      savesBackingUp.delete(game.id);
    }
    return { ...result, ...await saveInfo(game) };
  });

  ipcMain.handle('saves-open-backups', async (event, gameId) => {
    const game = getGame(gameId);
    if (!game) return { success: false, error: 'Game not found. Try rescanning.' };
    const dir = gameSaveBackupDir(game);
    if (!fs.existsSync(dir)) return { success: false, error: 'No backups yet' };
    const error = await shell.openPath(dir);
    return error ? { success: false, error } : { success: true };
  });

  ipcMain.handle('save-backup-dir-get', async () => {
    return { dir: saveBackupBaseDir(), isDefault: !store.get('saveBackupDir', '') };
  });

  ipcMain.handle('save-backup-dir-choose', async () => {
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose Where to Keep Save Backups',
      defaultPath: saveBackupBaseDir(),
      properties: ['openDirectory', 'createDirectory'],
    });
    if (picked.canceled || picked.filePaths.length === 0) return { success: false, canceled: true };
    store.set('saveBackupDir', picked.filePaths[0]);
    return { success: true, dir: saveBackupBaseDir(), isDefault: false };
  });

  ipcMain.handle('save-backup-dir-reset', async () => {
    store.delete('saveBackupDir');
    return { success: true, dir: saveBackupBaseDir(), isDefault: true };
  });

  // User-made collections of games. Game ids are kept even when a game isn't in
  // the current scan (e.g. its drive is unplugged), so collections survive that.
  ipcMain.handle('collections-get', async () => {
    return { collections: cleanCollections(store.get('collections', [])) };
  });

  ipcMain.handle('collections-save', async (event, collections) => {
    if (!Array.isArray(collections)) return { success: false, error: 'Invalid collections' };
    const clean = cleanCollections(collections);
    store.set('collections', clean);
    libraryChanged();
    return { success: true, collections: clean };
  });
}

function cleanCollections(input) {
  if (!Array.isArray(input)) return [];
  const seenIds = new Set();
  const result = [];
  for (const c of input.slice(0, 200)) {
    if (!c || typeof c !== 'object') continue;
    const id = typeof c.id === 'string' && /^[a-z0-9]{1,40}$/i.test(c.id) ? c.id : null;
    const name = typeof c.name === 'string' ? c.name.trim().slice(0, 60) : '';
    if (!id || !name || seenIds.has(id)) continue;
    seenIds.add(id);
    const gameIds = Array.isArray(c.gameIds)
      ? [...new Set(c.gameIds.filter(g => typeof g === 'string' && g.length > 0 && g.length <= 1024))].slice(0, 5000)
      : [];
    result.push({ id, name, gameIds });
  }
  return result;
}

/** Like sendToRenderer, but held until the page has loaded (for events at startup). */
function sendWhenReady(channel, payload) {
  if (rendererReady) sendToRenderer(channel, payload);
  else queuedForRenderer.push([channel, payload]);
}

function showMainWindow() {
  hiddenToTray = false;
  stayInTray = false;
  hideTray();
  if (!mainWindow) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

// -----------------------------------------------------------------
// Staying reachable: host services, Start with Windows, closing to the tray
// -----------------------------------------------------------------

// Extensions that let other devices reach this PC, and when they are on
// (their extension is on and so is hosting in its settings).
const HOST_SERVICES = [
  { id: 'game-streaming', title: 'Game Streaming', on: s => s.hosting === true },
  { id: 'remote-desktop', title: 'Remote Desktop', on: s => s.hosting === true },
  { id: 'phone-streaming', title: 'Phone Streaming', on: s => s.enabled === true },
];

function hostServicesOn() {
  if (!extensions) return [];
  return HOST_SERVICES.filter((h) => {
    if (!extensions.isEnabled(h.id)) return false;
    const data = store.get(`ext:${h.id}`, {});
    const settings = data && typeof data === 'object' ? data.settings : null;
    return Boolean(settings && typeof settings === 'object' && h.on(settings));
  });
}

/** "Closing the window keeps the app in the tray": saved, or on while a host service is on. */
function closeKeepsInTray() {
  const saved = store.get('closeToTray');
  return typeof saved === 'boolean' ? saved : hostServicesOn().length > 0;
}

// Start with Windows: a login item (HKCU\...\Run) that starts the app with
// --background. Only for the installed app: a run from source would start a
// bare Electron, not this app.
const LOGIN_ITEM_ARGS = [BACKGROUND_ARG];
const LOGIN_ITEM_NAME = 'Game Library Manager'; // the value's name under Run

function startWithWindowsState() {
  if (process.platform !== 'win32') return { available: false, on: false, reason: 'Only on Windows.' };
  if (!app.isPackaged) {
    return { available: false, on: false, reason: 'Only in the installed app. A run from source (npm start) can\'t start with Windows.' };
  }
  // Found by name and program: Electron doesn't read back the quoted path's
  // arguments (launchItems[].args comes back empty), so openAtLogin, which
  // compares them, is always false.
  const s = app.getLoginItemSettings({ name: LOGIN_ITEM_NAME, args: LOGIN_ITEM_ARGS });
  const item = (s.launchItems || []).find(i => i.name === LOGIN_ITEM_NAME && i.path && samePath(i.path, process.execPath));
  return {
    available: true,
    on: Boolean(item),
    // Turned off in Task Manager → Startup apps: Windows won't run it.
    blocked: Boolean(item) && item.enabled === false,
  };
}

function backgroundState() {
  const saved = store.get('closeToTray');
  return {
    startWithWindows: startWithWindowsState(),
    closeToTray: closeKeepsInTray(),
    closeToTrayChosen: typeof saved === 'boolean',
    hostServices: hostServicesOn().map(h => h.title),
  };
}

function registerBackgroundHandlers() {
  ipcMain.handle('background-get', () => backgroundState());
  ipcMain.handle('background-set', (event, patch) => {
    if (!patch || typeof patch !== 'object') throw new Error('Bad settings');
    if (typeof patch.startWithWindows === 'boolean') {
      const current = startWithWindowsState();
      if (!current.available) throw new Error(current.reason);
      app.setLoginItemSettings({ openAtLogin: patch.startWithWindows, name: LOGIN_ITEM_NAME, args: LOGIN_ITEM_ARGS });
      store.set('startWithWindowsHinted', true); // chose it: no need to suggest it
    }
    if (typeof patch.closeToTray === 'boolean') store.set('closeToTray', patch.closeToTray);
    refreshTray();
    return backgroundState();
  });

  // Suggest Start with Windows once, when a host service is (or turns) on.
  const keys = ['extensions', ...HOST_SERVICES.map(h => `ext:${h.id}`)];
  for (const key of keys) {
    store.onDidChange(key, () => {
      suggestStartWithWindows();
      refreshTray();
    });
  }
}

function suggestStartWithWindows() {
  if (store.get('startWithWindowsHinted') === true) return;
  const on = hostServicesOn();
  if (on.length === 0) return;
  const login = startWithWindowsState();
  store.set('startWithWindowsHinted', true);
  if (login.on) return;
  sendWhenReady('background-hint', { services: on.map(h => h.title), available: login.available });
}

/** Hide the window to the tray. stay: keep running when a tracked game ends (host services, --background). */
function hideToTray({ stay = false, notice = true } = {}) {
  hiddenToTray = true;
  if (stay) stayInTray = true;
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
  showTray().then(() => {
    if (!notice || !tray || store.get('trayNoticeShown') === true) return;
    store.set('trayNoticeShown', true);
    tray.displayBalloon({
      iconType: 'info',
      title: 'Game Library Manager is still running',
      content: 'It keeps running here in the tray. Click its icon to open it, or right-click it to quit.',
    });
  }).catch(err => console.error('Tray failed:', err));
}

// -----------------------------------------------------------------
// Tray (while the window is hidden: a game is tracked, a host service is on, or a --background start)
// -----------------------------------------------------------------

let trayTimer = null;
let trayRefreshing = false;
let trayRefreshedAt = 0;

async function showTray() {
  if (!tray) {
    const icon = accentIconPath() || await app.getFileIcon(process.execPath, { size: 'small' });
    if (tray || !hiddenToTray) return; // reopened meanwhile
    tray = new Tray(icon);
    tray.on('click', showMainWindow);
    // Keep the status fresh: when the pointer is over the icon (before a right-click), and now and then.
    tray.on('mouse-move', () => { if (Date.now() - trayRefreshedAt > 1000) refreshTray(); });
    trayTimer = setInterval(refreshTray, 15000);
  }
  await refreshTray();
}

/** "Game Streaming: waiting for devices" from a host extension's own state (its 'state' handler). */
function describeHost(h, s) {
  if (!s || typeof s !== 'object') return 'starting';
  if (s.streaming && s.streaming.title) {
    return `streaming ${s.streaming.title}${s.streaming.to ? ` to ${s.streaming.to}` : ''}`;
  }
  if (h.id === 'phone-streaming') {
    if (s.error) return 'not reachable, open the app to see why';
    if (!s.running) return 'starting';
    const online = (Array.isArray(s.devices) ? s.devices : []).filter(d => d && d.online).map(d => d.name);
    return online.length ? `${online.join(', ')} connected` : 'waiting for phones';
  }
  const hosting = s.hosting || {};
  if (hosting.error) return 'not reachable, open the app to see why';
  if (!hosting.listening) return 'starting';
  const connected = (Array.isArray(s.clients) ? s.clients : []).filter(c => c && c.connected).map(c => c.name);
  return connected.length ? `${connected.join(', ')} connected` : 'waiting for devices';
}

async function trayStatusLines() {
  const lines = [];
  for (const h of hostServicesOn()) {
    let text;
    try {
      text = describeHost(h, await extensions.invoke(h.id, 'state', []));
    } catch {
      text = 'starting'; // extension not running (yet)
    }
    lines.push(`${h.title}: ${text}`);
  }
  if (playtime && (playtime.isTracking() || !stayInTray)) {
    const names = playtime.playingIds().map(id => (gamesById.get(id) || { name: path.basename(id) }).name);
    lines.push(names.length > 0 ? `Tracking play time: ${names.join(', ')}` : 'Waiting for the game to start');
  }
  return lines;
}

async function refreshTray() {
  if (!tray || trayRefreshing) return;
  trayRefreshing = true;
  trayRefreshedAt = Date.now();
  try {
    const lines = (await trayStatusLines()).map(line => (line.length > 80 ? `${line.slice(0, 79)}…` : line));
    if (!tray) return;
    const tracking = playtime && playtime.isTracking();
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Open Game Library', click: showMainWindow },
      ...(lines.length ? [{ type: 'separator' }, ...lines.map(label => ({ label, enabled: false }))] : []),
      { type: 'separator' },
      { label: tracking ? 'Stop tracking and quit' : 'Quit', click: () => { quitting = true; app.quit(); } },
    ]));
    tray.setToolTip(['Game Library Manager', ...lines].join('\n').slice(0, 127)); // Windows tooltip limit
  } catch (err) {
    console.error('Tray update failed:', err);
  } finally {
    trayRefreshing = false;
  }
}

function updateTrayTooltip() {
  refreshTray();
}

function hideTray() {
  clearInterval(trayTimer);
  trayTimer = null;
  if (tray) {
    tray.destroy();
    tray = null;
  }
}

let lastPlayingKey = '';
let afterExitRunning = 0; // after-exit handlers still working (the tray waits for them before quitting)

/**
 * A launch from the app is over (from the play time tracker, or a failed launch):
 * tell extensions with 'session-ended' (played sessions only) and their
 * onAfterExit handlers. ended.launch says what was started (see launchGame).
 */
async function afterExit(ended) {
  if (!extensions) return;
  afterExitRunning++;
  try {
    await extensionsStarted;
    const game = gamesForExtensions().find(g => g.id === ended.id);
    if (!game) return; // not in the current scan (e.g. removed while it ran)
    // ended.launch: what launchGame started ({ launchWith, launched }); missing for a session
    // saved by an older version, which only knew the Launch button's target.
    const launch = ended.launch && typeof ended.launch === 'object' ? ended.launch : null;
    const fallbackWith = game.launchCommand ? (game.launchCommand.program || game.launchTarget) : null;
    const info = {
      ...game,
      launchedWith: (launch && launch.launchWith) || fallbackWith || null,
      launched: (launch && launch.launched) || null,
      outcome: ended.outcome,
      session: ended.session,
      appWasClosed: ended.appWasClosed,
    };
    if (ended.outcome === 'played') extensions.emit('session-ended', info);
    if (!quitting) await extensions.runAfterExit(info);
  } catch (err) {
    console.error('After-exit handling failed:', err);
  } finally {
    afterExitRunning--;
    if (playtime) onTrackingChanged();
  }
}

/** Tell extensions when the set of games being played changes. */
function notifyPlayingChanged() {
  if (!extensions || !playtime) return;
  const playing = playtime.playingIds().sort();
  const key = playing.join('|');
  if (key === lastPlayingKey) return;
  lastPlayingKey = key;
  extensions.emit('playing-changed', { playing });
}

/** Called whenever play time changes: quit once nothing is left to track from the tray. */
function onTrackingChanged() {
  updateTrayTooltip();
  if (hiddenToTray && !stayInTray && !playtime.isTracking() && afterExitRunning === 0) {
    quitting = true;
    app.quit();
  }
}

// -----------------------------------------------------------------
// Desktop shortcuts
// -----------------------------------------------------------------

function launchArgFrom(argv) {
  const arg = (argv || []).find(a => typeof a === 'string' && a.startsWith(LAUNCH_ARG));
  return arg ? arg.slice(LAUNCH_ARG.length).replace(/^"|"$/g, '') : null;
}

function withArgFrom(argv) {
  const arg = (argv || []).find(a => typeof a === 'string' && a.startsWith(WITH_ARG));
  const id = arg ? arg.slice(WITH_ARG.length) : '';
  return /^[a-z0-9][a-z0-9-]{0,63}$/.test(id) ? id : null;
}

/** Removes characters Windows doesn't allow in file names. */
function safeFileName(name) {
  const clean = String(name)
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '')
    .trim()
    .replace(/[. ]+$/, '')
    .slice(0, 80);
  return clean || 'Game';
}

function createDesktopShortcut(game) {
  if (!game) return { success: false, error: 'Game not found. Try rescanning.' };
  if (process.platform !== 'win32') return { success: false, error: 'Desktop shortcuts are only supported on Windows' };

  const metadata = store.get('gamesMetadata', {})[game.id] || {};
  const name = safeFileName(metadata.customName || game.name);
  const shortcutPath = path.join(app.getPath('desktop'), `${name}.lnk`);
  const launchArg = `${LAUNCH_ARG}"${game.id}"`;
  // Running from source, electron.exe also needs the app folder.
  const args = app.isPackaged ? launchArg : `"${app.getAppPath()}" ${launchArg}`;
  // The game's own exe has its icon; a custom command's program (an emulator) would not be the game's.
  const ownTarget = resolveOwnTarget(game);
  const exeForIcon = (ownTarget && ownTarget !== STEAM_TARGET && ownTarget)
    || game.executables[0] || process.execPath;

  const ok = shell.writeShortcutLink(shortcutPath, 'create', {
    target: process.execPath,
    args,
    cwd: path.dirname(process.execPath),
    description: `Play ${name} through Game Library Manager (tracks play time)`,
    icon: exeForIcon,
    iconIndex: 0,
  });
  if (!ok) return { success: false, error: 'Windows refused to create the shortcut' };
  return { success: true, path: shortcutPath, fromSource: !app.isPackaged };
}

/** Handles a --launch-game request from a desktop shortcut. */
async function launchFromShortcut(gameId, requestedExtension = null) {
  if (gamesById.size === 0 || scanPromise) await runScan();
  const game = getGame(gameId) || [...gamesById.values()].find(g => samePath(g.id, gameId)) || null;

  if (!game) {
    const remembered = missingById.get(gameId) || [...missingById.values()].find(g => samePath(g.id, gameId));
    showMainWindow();
    if (remembered) {
      dialog.showMessageBox(mainWindow, {
        type: 'error',
        title: 'Game not installed',
        message: `${remembered.name} is not installed.`,
        detail: remembered.missingReason === 'library-offline'
          ? `Its library folder can't be reached right now:\n${remembered.library}\n\nConnect the drive and try again.`
          : `It's still in your library, marked as uninstalled. Install it again to the same folder to play it from here.\n\n${remembered.path}`,
      });
      return;
    }
    dialog.showMessageBox(mainWindow, {
      type: 'error',
      title: 'Game not found',
      message: 'This shortcut points to a game that is no longer in your library.',
      detail: `${gameId}\n\nIt may have been moved or uninstalled, or its library folder removed in Settings. Make a new shortcut from the game's window.`,
    });
    return;
  }

  const result = await launchGame(game, null, { requestedExtension });
  sendWhenReady('shortcut-launch', { id: game.id, name: game.name, ...result });
  if (!result.success) {
    showMainWindow();
    dialog.showMessageBox(mainWindow, {
      type: 'error',
      title: 'Could not launch',
      message: `${game.name} could not be launched.`,
      detail: result.error || '',
    });
  }
}

// -----------------------------------------------------------------
// Accent colour and app icon
// -----------------------------------------------------------------

// Shared with the installer, which saves the colour picked during setup here
// and reads it back to preselect the current colour when reinstalling.
const ACCENT_REG_KEY = 'HKCU\\Software\\GameLibraryManager';
const ACCENT_ICON_DIR = path.join(app.getPath('userData'), 'icons');
const APP_SHORTCUT_NAME = 'Game Library Manager.lnk';

function getAccent() {
  return accent.normalizeHex(store.get('accentColor')) || accent.DEFAULT_ACCENT;
}

function readRegistryValue(name) {
  if (process.platform !== 'win32') return null;
  try {
    const out = execFileSync('reg', ['query', ACCENT_REG_KEY, '/v', name],
      { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const match = out.match(new RegExp(`${name}\\s+REG_SZ\\s+(.*)`));
    return match ? match[1].trim() : null;
  } catch {
    return null; // not set yet
  }
}

function writeRegistryValue(name, value) {
  if (process.platform !== 'win32') return;
  execFile('reg', ['add', ACCENT_REG_KEY, '/v', name, '/t', 'REG_SZ', '/d', value, '/f'], { windowsHide: true }, (err) => {
    if (err) console.error(`Could not save ${name} to the registry:`, err.message);
  });
}

/** If a colour was picked in the installer since the app last ran, use it. */
function adoptInstallerAccent() {
  const fromInstaller = accent.normalizeHex(readRegistryValue('AccentColor'));
  if (fromInstaller && fromInstaller !== getAccent()) store.set('accentColor', fromInstaller);
}

/** The .ico for the current accent, drawn the first time it's needed. Null if it can't be written. */
function accentIconPath(hex = getAccent()) {
  try {
    const file = path.join(ACCENT_ICON_DIR, `accent-${hex.slice(1)}.ico`);
    if (!fs.existsSync(file)) {
      fs.mkdirSync(ACCENT_ICON_DIR, { recursive: true });
      fs.writeFileSync(file, accent.iconIco(hex));
    }
    return file;
  } catch (err) {
    console.error('Could not make the accent icon:', err);
    return null;
  }
}

/** The app's own Desktop, Start menu and pinned taskbar shortcuts (not game shortcuts). */
function appShortcutPaths() {
  const appData = app.getPath('appData');
  const paths = [
    path.join(app.getPath('desktop'), APP_SHORTCUT_NAME),
    path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', APP_SHORTCUT_NAME),
  ];
  const pinnedDir = path.join(appData, 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar');
  try {
    for (const name of fs.readdirSync(pinnedDir)) {
      if (name.toLowerCase().endsWith('.lnk')) paths.push(path.join(pinnedDir, name));
    }
  } catch {
    // no pinned items
  }
  return paths;
}

/**
 * Whether this copy may change the user's own shortcuts and the installer's
 * saved icon: not when its data is in a temporary folder (a test run with
 * its own data), whose icon would vanish with it and leave the shortcuts
 * showing a blank page.
 */
function ownsShortcuts() {
  const temp = path.resolve(os.tmpdir()).toLowerCase() + path.sep;
  return !path.resolve(app.getPath('userData')).toLowerCase().startsWith(temp);
}

/**
 * Points the app's shortcuts at the accent icon, where they don't already
 * (also a shortcut whose icon went missing). Only touches shortcuts that
 * start this exe.
 */
function updateAppShortcutIcons(iconPath) {
  if (process.platform !== 'win32' || !ownsShortcuts()) return 0;
  let updated = 0;
  for (const file of appShortcutPaths()) {
    let link;
    try {
      link = shell.readShortcutLink(file);
    } catch {
      continue; // missing or unreadable
    }
    if (!link.target || !samePath(link.target, process.execPath)) continue;
    if ((link.args || '').includes(LAUNCH_ARG)) continue; // a game shortcut keeps the game's icon
    if (link.icon && samePath(link.icon, iconPath) && fs.existsSync(link.icon)) continue; // already right
    if (shell.writeShortcutLink(file, 'update', { icon: iconPath, iconIndex: 0 })) updated++;
  }
  return updated;
}

/** Deletes icons drawn for earlier accents. */
function removeOldAccentIcons(keepPath) {
  try {
    for (const name of fs.readdirSync(ACCENT_ICON_DIR)) {
      const file = path.join(ACCENT_ICON_DIR, name);
      if (/^accent-[0-9a-f]{6}\.ico$/.test(name) && !samePath(file, keepPath)) fs.unlinkSync(file);
    }
  } catch (err) {
    console.error('Could not tidy old accent icons:', err.message);
  }
}

/**
 * Recolours the window and tray icon, and (when the accent changed) the
 * app's shortcuts, then remembers the colour for the installer.
 */
function applyAccentIcon() {
  const hex = getAccent();
  const iconPath = accentIconPath(hex);
  if (!iconPath) return;
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setIcon(iconPath);
  if (tray) tray.setImage(iconPath);
  // Every time, not only when the accent changed: a shortcut whose icon went
  // missing (or that something else changed) is put right.
  const updated = updateAppShortcutIcons(iconPath);
  if (updated) console.log(`Accent ${hex}: updated ${updated} app shortcut(s)`);
  if (store.get('accentIconApplied') === hex) return;
  removeOldAccentIcons(iconPath);
  if (ownsShortcuts()) {
    writeRegistryValue('AccentColor', hex);
    writeRegistryValue('AccentIcon', iconPath);
  }
  store.set('accentIconApplied', hex);
}

// -----------------------------------------------------------------
// Extensions (see src/extensions/host.js and extensions/README.md)
// -----------------------------------------------------------------

/**
 * Games as extensions see them: the scan results plus the user's own name and
 * genres. Installed games only, unless includeUninstalled (ctx.games.list({ includeUninstalled: true })).
 */
function gamesForExtensions({ includeUninstalled = false } = {}) {
  const metadata = store.get('gamesMetadata', {});
  const games = includeUninstalled ? [...gamesById.values(), ...missingById.values()] : [...gamesById.values()];
  return games.map(game => gameForExtensions(game, metadata));
}

/**
 * One game as extensions see it. They get the read-only launchCommand summary,
 * not the custom command or launch arguments themselves (customCommand, launchArgs).
 */
function gameForExtensions(game, metadata = store.get('gamesMetadata', {})) {
  const meta = metadata[game.id] || {};
  const { customCommand, launchArgs, fullscreenKey: fullscreenKeySetting, runAsAdmin, ...rest } = game;
  return {
    ...rest,
    launchCommand: game.launchCommand ? { ...game.launchCommand } : null,
    customName: typeof meta.customName === 'string' && meta.customName ? meta.customName : null,
    customGenres: Array.isArray(meta.genres) ? meta.genres : null,
  };
}

/** Ids of every extension found, for the library backup (which saves each one's storage). */
function extensionIds() {
  if (!extensions) return [];
  return [...extensions.discover().keys()];
}

/** ctx.saves: the app's save backups, for extensions. Every call checks the game id against the scan. */
function savesForExtensions() {
  const backupList = (game) => listSaveBackups(game).map(name => readBackupInfo(game, name)).filter(Boolean)
    .map(({ name, createdAt, bytes, beforeRestore, madeBy }) => ({
      name, createdAt, bytes, kind: beforeRestore ? 'before-restore' : madeBy ? 'auto' : 'manual', madeBy,
    }));
  const savesChanged = (game) => sendToRenderer('saves-changed', { gameId: game.id });
  return {
    async folders(gameId) {
      const game = getGame(gameId);
      if (!game) return null;
      return saveFoldersFor(game);
    },
    async backups(gameId) {
      const game = getGame(gameId);
      return game ? backupList(game) : null;
    },
    async backUp(gameId, madeBy) {
      const game = getGame(gameId);
      if (!game) return { success: false, error: 'Game not found' };
      if (savesBackingUp.has(game.id)) return { success: false, busy: true, error: 'A backup or restore of this game is already running' };
      savesBackingUp.add(game.id);
      try {
        const result = await backUpSaves(game, { madeBy });
        return result.success ? { ...result, name: path.basename(result.path) } : result;
      } finally {
        savesBackingUp.delete(game.id);
        savesChanged(game);
      }
    },
    async deleteBackup(gameId, name, madeBy) {
      const game = getGame(gameId);
      if (!game) return { success: false, error: 'Game not found' };
      if (typeof name !== 'string' || !listSaveBackups(game).includes(name)) return { success: false, error: 'Backup not found' };
      const info = readBackupInfo(game, name);
      if (!info || info.madeBy !== madeBy) return { success: false, error: 'Only backups this extension made can be deleted' };
      if (savesBackingUp.has(game.id)) return { success: false, busy: true, error: 'A backup or restore of this game is running' };
      try {
        await fs.promises.rm(path.join(gameSaveBackupDir(game), name), { recursive: true, force: true });
      } catch (err) {
        return { success: false, error: `Could not delete the backup: ${err.message}` };
      }
      savesChanged(game);
      return { success: true };
    },
  };
}

/**
 * ctx.library (src/extensions/library.js). Changes made by an extension are sent
 * to the page, which keeps its own copy; every change is passed to extensions
 * as 'library-changed'.
 */
let extensionLibrary = null;
function libraryForExtensions() {
  extensionLibrary = createExtensionLibrary({
    store,
    getGame: getKnownGame, // favorites and collections may hold games that aren't installed
    cleanIdList: backup.cleanIdList,
    cleanCollections,
    onChange(state, { fromPage }) {
      if (!fromPage) sendToRenderer('library-changed', { favorites: state.favorites, hiddenGames: state.hidden, collections: state.collections });
      if (extensions) extensions.emit('library-changed', state);
    },
  });
  return extensionLibrary;
}

function libraryChanged() {
  if (extensionLibrary) extensionLibrary.pageChanged();
}

/**
 * The app's own per-game settings a streaming client may change (see
 * ctx.gameSettings in extensions/README.md): which of the game's own targets
 * the Launch button starts (its scanned executables, or Steam: a fixed set,
 * offered by path inside the game folder) and whether it's a favorite.
 * Never a custom command, arguments, "Start in", shortcuts or save folders.
 */
function appGameSettings() {
  const targetValue = (game, target) => (target === STEAM_TARGET ? STEAM_TARGET : path.relative(game.path, target) || path.basename(target));
  const ownTargets = game => [...(game.appid ? [STEAM_TARGET] : []), ...game.executables.filter(exe => fs.existsSync(exe))];
  const installed = (gameId) => {
    const game = getGame(gameId);
    if (!game) throw new Error('Game not found. Try rescanning.');
    return game;
  };
  return [{
    id: 'game',
    title: 'Game',
    order: 10,
    fields(seen) {
      const game = installed(seen.id);
      const targets = ownTargets(game);
      const custom = customCommandFor(game.id);
      return [
        ...(targets.length ? [{
          key: 'launchTarget',
          label: 'Starts with',
          type: 'enum',
          options: targets.map(t => ({ value: targetValue(game, t), label: t === STEAM_TARGET ? 'Steam' : targetValue(game, t) })),
          help: custom && custom.active ? 'A custom launch command (set on this PC) starts the game now. Choosing one of these switches back to it; the command is kept.' : undefined,
        }] : []),
        { key: 'favorite', label: 'Favorite', type: 'boolean' },
      ];
    },
    get(gameId) {
      const game = installed(gameId);
      return {
        launchTarget: game.launchTarget === CUSTOM_TARGET || !game.launchTarget ? null : targetValue(game, game.launchTarget),
        favorite: extensionLibrary ? extensionLibrary.state().favorites.includes(gameId) : false,
      };
    },
    set(gameId, values) {
      const game = installed(gameId);
      if ('launchTarget' in values) {
        const target = ownTargets(game).find(t => targetValue(game, t) === values.launchTarget);
        if (!target) throw new Error('That program is no longer in the game folder. Try rescanning.');
        rememberLaunchTarget(game, target);
      }
      if ('favorite' in values && extensionLibrary) {
        const result = extensionLibrary.setListMember('favorites', gameId, values.favorite);
        if (result && result.success === false) throw new Error(result.error || 'Could not change the favorite');
      }
    },
  }];
}

function createExtensionHost() {
  extensions = new ExtensionHost({
    store,
    bundledDir: path.join(PROJECT_ROOT, 'extensions'),
    installedDir: path.join(app.getPath('userData'), 'extensions'),
    dataDir: path.join(app.getPath('userData'), 'extension-data'),
    getGames: gamesForExtensions,
    getPlayingIds: () => (playtime ? playtime.playingIds() : []),
    getGamePrograms: gameId => (playtime ? playtime.programs(gameId) : []),
    sendToRenderer,
    ipcMain,
    steamGenres: Object.values(STEAM_GENRES),
    saves: savesForExtensions(),
    library: libraryForExtensions(),
    notify: (toast) => sendWhenReady('ext-notify', toast),
    launchGame: async (gameId, byName, { noElevation = false, exe = null } = {}) => {
      const game = getGame(gameId);
      if (!game) return { success: false, error: 'Game not found. Try rescanning.' };
      if (exe !== null && !game.executables.includes(exe)) return { success: false, error: 'That program is not one of the game\'s executables' };
      // An exe chosen by the extension is a one-off: the Launch button keeps its own target.
      const result = await launchGame(game, exe, { noElevation, remember: exe === null });
      // Tell the window, as a shortcut launch does, so it shows the game as played.
      sendWhenReady('shortcut-launch', { id: game.id, name: game.name, ...result, by: byName });
      return result;
    },
    gameImage: async (gameId, kind) => {
      const result = await loadCoverImage(gameId, kind);
      return (result && result.dataUrl) || null;
    },
    appGameSettings: appGameSettings(),
    onStoresChanged: () => sendToRenderer('stores-changed'),
  });

  protocol.handle(EXT_SCHEME, async (request) => {
    const target = extensions.resolveFile(request.url);
    if (!target) return new Response('Not found', { status: 404 });
    try {
      const body = await fs.promises.readFile(target.file);
      return new Response(body, { headers: { 'content-type': target.type } });
    } catch {
      return new Response('Not found', { status: 404 });
    }
  });

  ipcMain.handle('ext-list', async () => {
    await extensionsStarted;
    extensions.discover();
    return extensions.list();
  });

  ipcMain.handle('ext-set-enabled', async (event, id, on) => {
    if (typeof id !== 'string') return { success: false, error: 'Invalid extension' };
    const result = await extensions.setEnabled(id, Boolean(on));
    return { ...result, extensions: extensions.list() };
  });

  ipcMain.handle('ext-install', async () => {
    const pick = await dialog.showOpenDialog(mainWindow, {
      title: 'Install extension from folder',
      properties: ['openDirectory'],
    });
    if (pick.canceled || pick.filePaths.length === 0) return { success: false, canceled: true };
    const src = pick.filePaths[0];
    const check = extensions.inspect(src);
    if (!check.success) return { success: false, error: `Not a valid extension: ${check.error}` };
    const confirm = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      buttons: ['Install', 'Cancel'],
      defaultId: 0,
      cancelId: 1,
      title: 'Install extension',
      message: `Install "${check.manifest.name}" ${check.manifest.version}?`,
      detail: 'Extensions run with the same access to your PC as Game Library Manager itself. Only install extensions you trust.',
    });
    if (confirm.response !== 0) return { success: false, canceled: true };
    const result = await extensions.install(src);
    return { ...result, extensions: extensions.list() };
  });

  ipcMain.handle('ext-remove', async (event, id) => {
    if (typeof id !== 'string') return { success: false, error: 'Invalid extension' };
    const result = await extensions.remove(id);
    return { ...result, extensions: extensions.list() };
  });

  // The page can't reload itself (will-navigate blocks it), so an extension turned off reloads it from here.
  ipcMain.handle('ext-reload-window', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      rendererReady = false; // hold ctx.notify toasts until the reloaded page is there
      mainWindow.webContents.reload();
    }
  });

  ipcMain.handle('ext-open-folder', async () => {
    try {
      fs.mkdirSync(extensions.installedDir, { recursive: true });
    } catch (err) {
      return { success: false, error: err.message };
    }
    const error = await shell.openPath(extensions.installedDir);
    return error ? { success: false, error } : { success: true };
  });

  ipcMain.handle('ext-invoke', async (event, id, channel, args) => {
    if (typeof id !== 'string' || typeof channel !== 'string') throw new Error('Invalid extension call');
    return extensions.invoke(id, channel, args);
  });

  extensionsStarted = extensions.start().catch(err => console.error('Extensions failed to start:', err));
}

function registerAccentHandlers() {
  ipcMain.handle('accent-get', () => ({ color: getAccent(), presets: accent.ACCENT_PRESETS }));
  ipcMain.handle('accent-set', (event, color) => {
    const hex = accent.normalizeHex(color);
    if (!hex) return { success: false, error: 'That is not a valid colour' };
    store.set('accentColor', hex);
    applyAccentIcon();
    return { success: true, color: hex };
  });
}

// -----------------------------------------------------------------
// Startup
// -----------------------------------------------------------------

// Only one copy of the app runs; a second start (e.g. from a shortcut while
// the app is open) hands its arguments to the running one.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (event, argv) => {
    const gameId = launchArgFrom(argv);
    if (!gameId && argv.includes(BACKGROUND_ARG)) return; // already running: nothing to show
    if (gameId) {
      launchFromShortcut(gameId, withArgFrom(argv)).catch(err => console.error('Shortcut launch failed:', err));
    } else {
      showMainWindow();
    }
  });

  app.whenReady().then(() => {
    if (store.get('libraryFormat') !== LIBRARY_FORMAT) store.set('libraryFormat', LIBRARY_FORMAT);
    playtime = new PlaytimeTracker(store, (update) => {
      const game = getKnownGame(update.id);
      if (game) game.playtime = { totalMs: update.totalMs, sessions: update.sessions, lastPlayed: update.lastPlayed, playingSince: update.playingSince, pausedSince: update.pausedSince };
      sendToRenderer('playtime', update);
      onTrackingChanged();
      notifyPlayingChanged();
    }, {}, (ended) => afterExit(ended));
    registerIPCHandlers();
    registerAccentHandlers();
    registerBackgroundHandlers();
    updater.setup({
      store,
      ipcMain,
      sendToRenderer,
      canQuit: () => !playtime.isTracking(),
      quit: () => { quitting = true; app.quit(); },
    });
    gameSaves.recover().catch(err => console.error('Could not look through the saved games:', err));
    gamePause.rescue().catch(err => console.error('Could not bring back a paused game:', err));
    createExtensionHost();
    adoptInstallerAccent();
    const gameId = launchArgFrom(process.argv);
    // Started with Windows (--background): in the tray, no window and no focus.
    const background = !gameId && process.argv.includes(BACKGROUND_ARG);
    createWindow({ minimized: Boolean(gameId), hidden: background });
    applyAccentIcon();
    if (background) hideToTray({ stay: true, notice: false });
    if (gameId) launchFromShortcut(gameId, withArgFrom(process.argv)).catch(err => console.error('Shortcut launch failed:', err));
    extensionsStarted.then(() => {
      suggestStartWithWindows();
      setTimeout(refreshTray, 1500); // the host services are listening by now
    }).catch(() => {});
  });
}

app.on('before-quit', () => {
  quitting = true;
  hideTray();
  storeInstalls.stop();
  storeQuit.stop();
  gamePause.stop(); // paused games go on
  gameSaves.stopCheck();
  if (playtime) playtime.stop();
  if (extensions) extensions.shutdown().catch(err => console.error('Extension shutdown failed:', err));
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});
