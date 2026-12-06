// Export and import of everything the user has set up in the library:
// folders, favorites, recently played, hidden games, collections, play time,
// edited names and genres, custom covers, chosen save folders, launch choices,
// custom launch commands, launch arguments and full screen shortcuts,
// and each extension's saved data (its 'ext:<id>' store key). Which extensions
// are turned on is not included. (Save file backups themselves are not included.)
// Also what is remembered of every game ever scanned ('knownGames'), so
// uninstalled games stay in the library after an import.
// Caches that are cheap to rebuild (folder sizes) are left out.

const launchCommand = require('./launch-command');
const fullscreenKey = require('./fullscreen-key');

const BACKUP_FORMAT = 'game-library-manager-backup';
const BACKUP_VERSION = 1;

const MAX_ID_LENGTH = 1024;
const MAX_LIST = 5000;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const EXTENSION_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_EXTENSION_DATA_CHARS = 20 * 1024 * 1024;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isGameId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH && !UNSAFE_KEYS.has(value);
}

/** A list of game ids: strings only, no duplicates, capped. */
function cleanIdList(input) {
  if (!Array.isArray(input)) return [];
  return [...new Set(input.filter(isGameId))].slice(0, MAX_LIST);
}

/** Builds a plain object from `input`, keeping entries that `cleanValue` accepts (returns undefined to drop). */
function cleanMap(input, cleanValue) {
  const result = {};
  if (!isPlainObject(input)) return result;
  for (const [key, value] of Object.entries(input)) {
    if (!isGameId(key)) continue;
    const clean = cleanValue(value);
    if (clean !== undefined) result[key] = clean;
  }
  return result;
}

function cleanGenres(input) {
  if (input === null) return null;
  if (!Array.isArray(input)) return undefined;
  return [...new Set(input
    .filter(g => typeof g === 'string')
    .map(g => g.trim().slice(0, 40))
    .filter(Boolean))].slice(0, 20);
}

function cleanCustomName(input) {
  const name = typeof input === 'string' ? input.trim().slice(0, 200) : '';
  return name || null;
}

/** One game's edited metadata; also used when the user edits a game in the app. */
function cleanMetadataEntry(input) {
  if (!isPlainObject(input)) return undefined;
  const clean = {};
  if ('genres' in input) {
    const genres = cleanGenres(input.genres);
    if (genres !== undefined) clean.genres = genres;
  }
  if ('customName' in input) clean.customName = cleanCustomName(input.customName);
  return Object.keys(clean).length > 0 ? clean : undefined;
}

function nonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function cleanPlaytimeEntry(input) {
  if (!isPlainObject(input)) return undefined;
  const lastPlayed = typeof input.lastPlayed === 'number' && Number.isFinite(input.lastPlayed) && input.lastPlayed > 0
    ? input.lastPlayed
    : null;
  return {
    totalMs: nonNegative(input.totalMs),
    sessions: Math.floor(nonNegative(input.sessions)),
    lastPlayed,
  };
}

function cleanLaunchTarget(input) {
  return typeof input === 'string' && input.length > 0 && input.length <= MAX_ID_LENGTH ? input : undefined;
}

/**
 * A custom launch command from a backup, checked exactly as when the user saves
 * one (launchCommand.validateCommand: an existing .exe by full path, arguments
 * that parse, a well-formed "Start in"). One whose program isn't on this PC is
 * dropped (and counted by readBackup). Returns undefined to drop.
 */
function cleanCustomCommand(input) {
  if (!isPlainObject(input)) return undefined;
  try {
    return { ...launchCommand.validateCommand(input), active: input.active === true };
  } catch {
    return undefined;
  }
}

/** Launch arguments of a game's own targets: { <exe path or 'steam'>: text }. */
function cleanLaunchArgs(input) {
  if (!isPlainObject(input)) return undefined;
  const clean = {};
  for (const [target, text] of Object.entries(input).slice(0, 50)) {
    if (UNSAFE_KEYS.has(target) || target.length > MAX_ID_LENGTH) continue;
    if (target !== 'steam' && !/^[A-Za-z]:\\.+\.exe$/i.test(target)) continue;
    try {
      const args = launchCommand.validateArgumentsText(text);
      if (args) clean[target] = args;
    } catch {
      // arguments that don't parse are left out
    }
  }
  return Object.keys(clean).length > 0 ? clean : undefined;
}

/** A game's full screen shortcut ('' = none), checked as when the user saves one. */
function cleanFullscreenKey(input) {
  if (input === '') return '';
  try {
    return typeof input === 'string' ? fullscreenKey.parseFullscreenKey(input) : undefined;
  } catch {
    return undefined;
  }
}

// Backups made before AI genre detection became the 'ai-genres' extension have
// top-level aiGenreSettings / aiGenreCache; they're imported into its storage.
function cleanLegacyAiCacheEntry(input) {
  if (!isPlainObject(input)) return undefined;
  const genres = cleanGenres(input.genres);
  return {
    genres: Array.isArray(genres) ? genres : [],
    isGame: typeof input.isGame === 'boolean' ? input.isGame : null,
    model: typeof input.model === 'string' ? input.model.slice(0, 200) : null,
    at: nonNegative(input.at),
  };
}

function cleanFolders(input) {
  if (!Array.isArray(input)) return [];
  return [...new Set(input
    .filter(f => typeof f === 'string')
    .map(f => f.trim())
    .filter(f => f.length > 0 && f.length <= MAX_ID_LENGTH))].slice(0, 200);
}

const MAX_COVER_BASE64 = 8 * 1024 * 1024;

/** A custom cover from a backup file: { ext, data (base64) } -> { ext, buffer } */
function cleanCoverEntry(input) {
  if (!isPlainObject(input) || typeof input.data !== 'string' || input.data.length > MAX_COVER_BASE64) return undefined;
  const ext = input.ext === '.png' ? '.png' : '.jpg';
  const buffer = Buffer.from(input.data, 'base64');
  return buffer.length > 0 ? { ext, buffer } : undefined;
}

function cleanSaveFolderList(input) {
  const folders = cleanFolders(input).slice(0, 10);
  return folders.length > 0 ? folders : undefined;
}

/** Display preferences kept by the window (default view, sort order, tile size). */
function cleanUiSettings(input) {
  if (!isPlainObject(input)) return {};
  const clean = {};
  for (const key of ['defaultView', 'sortOrder']) {
    if (typeof input[key] === 'string' && input[key].length <= 100) clean[key] = input[key];
  }
  if (typeof input.tileSize === 'number' && Number.isFinite(input.tileSize)) clean.tileSize = input.tileSize;
  return clean;
}

function cleanLegacyAiSettings(input) {
  if (!isPlainObject(input)) return {};
  const endpoint = typeof input.endpoint === 'string' ? input.endpoint.trim().slice(0, 200) : '';
  const model = typeof input.model === 'string' ? input.model.trim().slice(0, 200) : '';
  return {
    enabled: input.enabled === true && Boolean(model),
    endpoint,
    ...(model ? { model } : {}),
  };
}

function cleanText(input, max) {
  return typeof input === 'string' && input.length > 0 ? input.slice(0, max) : undefined;
}

/** What is remembered of a scanned game ('knownGames' in the store; see rememberGames in main.js). */
function cleanKnownGame(input) {
  if (!isPlainObject(input)) return undefined;
  const library = cleanText(input.library, MAX_ID_LENGTH);
  if (!library) return undefined;
  const clean = { library };
  for (const key of ['name', 'folderName', 'libraryLabel']) {
    const text = cleanText(input[key], 300);
    if (text) clean[key] = text;
  }
  for (const key of ['coverImage', 'heroImage', 'launchTarget']) {
    const text = cleanText(input[key], MAX_ID_LENGTH);
    if (text) clean[key] = text;
  }
  clean.source = input.source === 'steam' ? 'steam' : 'folder';
  if ((typeof input.appid === 'string' || typeof input.appid === 'number') && /^\d{1,12}$/.test(String(input.appid))) clean.appid = String(input.appid);
  for (const key of ['folderSize', 'lastPlayed', 'lastSeen', 'firstSeen']) {
    if (nonNegative(input[key]) > 0) clean[key] = input[key];
  }
  const genres = cleanGenres(input.genres);
  if (Array.isArray(genres)) clean.genres = genres;
  return clean;
}

/**
 * Extension storage from a backup: { <id>: { ...json } }. Values are plain JSON
 * (they came from JSON.parse); each extension checks its own data when it reads it.
 */
function cleanExtensionData(input) {
  const result = {};
  if (!isPlainObject(input)) return result;
  for (const [id, data] of Object.entries(input)) {
    if (!EXTENSION_ID.test(id) || !isPlainObject(data)) continue;
    if (JSON.stringify(data).length > MAX_EXTENSION_DATA_CHARS) continue;
    result[id] = data;
  }
  return result;
}

/**
 * Collects the backup file's contents.
 * @param {import('electron-store')} store
 * @param {string[]} folders the library folder list
 * @param {object} uiSettings display preferences sent by the window
 * @param {object} [customCovers] gameId -> { ext, data (base64) }
 * @param {string[]} [extensionIds] extensions whose storage ('ext:<id>') is included
 */
function createBackup(store, folders, uiSettings, customCovers = {}, extensionIds = []) {
  const extensionData = {};
  for (const id of extensionIds) {
    if (EXTENSION_ID.test(id) && store.has(`ext:${id}`)) extensionData[id] = store.get(`ext:${id}`);
  }
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    data: {
      folders: cleanFolders(folders),
      favorites: cleanIdList(store.get('favorites', [])),
      recentlyPlayed: cleanIdList(store.get('recentlyPlayed', [])),
      hiddenGames: cleanIdList(store.get('hiddenGames', [])),
      collections: store.get('collections', []),
      gamesMetadata: store.get('gamesMetadata', {}),
      playtime: store.get('playtime', {}),
      launchTargets: store.get('launchTargets', {}),
      customCommands: store.get('customCommands', {}),
      launchArgs: store.get('launchArgs', {}),
      fullscreenKeys: store.get('fullscreenKeys', {}),
      knownGames: store.get('knownGames', {}),
      extensionData,
      customCovers,
      saveFolders: store.get('saveFolders', {}),
      saveBackupDir: store.get('saveBackupDir', ''),
      uiSettings: cleanUiSettings(uiSettings),
    },
  };
}

/**
 * Checks a parsed backup file and returns its cleaned data, or throws an Error
 * with a message fit to show the user.
 * @param {unknown} parsed
 * @param {{ cleanCollections: Function }} helpers
 */
function readBackup(parsed, { cleanCollections }) {
  if (!isPlainObject(parsed) || parsed.format !== BACKUP_FORMAT || !isPlainObject(parsed.data)) {
    throw new Error('This file is not a Game Library Manager backup.');
  }
  if (typeof parsed.version !== 'number' || parsed.version > BACKUP_VERSION) {
    throw new Error('This backup was made by a newer version of Game Library Manager.');
  }
  const d = parsed.data;

  const extensionData = cleanExtensionData(d.extensionData);
  if (!extensionData['ai-genres'] && (isPlainObject(d.aiGenreSettings) || isPlainObject(d.aiGenreCache))) {
    extensionData['ai-genres'] = {
      aiGenreSettings: cleanLegacyAiSettings(d.aiGenreSettings),
      aiGenreCache: cleanMap(d.aiGenreCache, cleanLegacyAiCacheEntry),
    };
  }

  return {
    exportedAt: typeof parsed.exportedAt === 'string' ? parsed.exportedAt : null,
    folders: cleanFolders(d.folders),
    favorites: cleanIdList(d.favorites),
    recentlyPlayed: cleanIdList(d.recentlyPlayed).slice(0, 50),
    hiddenGames: cleanIdList(d.hiddenGames),
    collections: cleanCollections(d.collections),
    gamesMetadata: cleanMap(d.gamesMetadata, cleanMetadataEntry),
    playtime: cleanMap(d.playtime, cleanPlaytimeEntry),
    launchTargets: cleanMap(d.launchTargets, cleanLaunchTarget),
    customCommands: cleanMap(d.customCommands, cleanCustomCommand),
    // Commands left out because they didn't pass the checks (usually: the program isn't on this PC).
    skippedCommands: isPlainObject(d.customCommands)
      ? Object.keys(d.customCommands).length - Object.keys(cleanMap(d.customCommands, cleanCustomCommand)).length
      : 0,
    launchArgs: cleanMap(d.launchArgs, cleanLaunchArgs),
    fullscreenKeys: cleanMap(d.fullscreenKeys, cleanFullscreenKey),
    // null: a backup from before uninstalled games were kept; the current ones stay.
    knownGames: isPlainObject(d.knownGames) ? cleanMap(d.knownGames, cleanKnownGame) : null,
    extensionData,
    customCovers: cleanMap(d.customCovers, cleanCoverEntry),
    saveFolders: cleanMap(d.saveFolders, cleanSaveFolderList),
    saveBackupDir: typeof d.saveBackupDir === 'string' ? d.saveBackupDir.trim().slice(0, MAX_ID_LENGTH) : '',
    uiSettings: cleanUiSettings(d.uiSettings),
  };
}

/** Writes cleaned backup data (from readBackup) into the store. Folders, covers and UI settings are saved by the caller. */
function applyBackup(store, data) {
  store.set('favorites', data.favorites);
  store.set('recentlyPlayed', data.recentlyPlayed);
  store.set('hiddenGames', data.hiddenGames);
  store.set('collections', data.collections);
  store.set('gamesMetadata', data.gamesMetadata);
  store.set('playtime', data.playtime);
  store.set('launchTargets', data.launchTargets);
  store.set('customCommands', data.customCommands);
  store.set('launchArgs', data.launchArgs);
  store.set('fullscreenKeys', data.fullscreenKeys);
  if (data.knownGames) store.set('knownGames', data.knownGames);
  // Only extensions the backup has data for are replaced; others keep theirs.
  for (const [id, extData] of Object.entries(data.extensionData)) store.set(`ext:${id}`, extData);
  store.set('saveFolders', data.saveFolders);
  if (data.saveBackupDir) store.set('saveBackupDir', data.saveBackupDir);
  else store.delete('saveBackupDir');
}

/** Short summary of what a backup holds, for the import confirmation. */
function describeBackup(data) {
  const playedGames = Object.values(data.playtime).filter(p => p.totalMs > 0).length;
  const parts = [
    `${data.folders.length} game folder${data.folders.length === 1 ? '' : 's'}`,
    `${data.favorites.length} favorite${data.favorites.length === 1 ? '' : 's'}`,
    `${data.collections.length} collection${data.collections.length === 1 ? '' : 's'}`,
    `play time for ${playedGames} game${playedGames === 1 ? '' : 's'}`,
    `${data.hiddenGames.length} hidden game${data.hiddenGames.length === 1 ? '' : 's'}`,
  ];
  const covers = Object.keys(data.customCovers).length;
  if (covers > 0) parts.push(`${covers} custom cover${covers === 1 ? '' : 's'}`);
  const commands = Object.keys(data.customCommands).length;
  if (commands > 0) parts.push(`${commands} custom launch command${commands === 1 ? '' : 's'}`);
  if (data.skippedCommands > 0) {
    parts.push(`${data.skippedCommands} custom launch command${data.skippedCommands === 1 ? '' : 's'} left out because the program isn't on this PC or isn't valid`);
  }
  return parts.join(', ');
}

module.exports = {
  createBackup,
  readBackup,
  applyBackup,
  describeBackup,
  cleanIdList,
  cleanMetadataEntry,
};
