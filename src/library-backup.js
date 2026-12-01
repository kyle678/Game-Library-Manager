// Export and import of everything the user has set up in the library:
// folders, favorites, recently played, hidden games, collections, play time,
// edited names and genres, custom covers, chosen save folders, launch choices,
// AI settings and AI answers. (Save file backups themselves are not included.)
// Caches that are cheap to rebuild (folder sizes) are left out.

const BACKUP_FORMAT = 'game-library-manager-backup';
const BACKUP_VERSION = 1;

const MAX_ID_LENGTH = 1024;
const MAX_LIST = 5000;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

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

function cleanAiCacheEntry(input) {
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

/**
 * Collects the backup file's contents.
 * @param {import('electron-store')} store
 * @param {string[]} folders the library folder list
 * @param {object} uiSettings display preferences sent by the window
 * @param {object} [customCovers] gameId -> { ext, data (base64) }
 */
function createBackup(store, folders, uiSettings, customCovers = {}) {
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
      aiGenreSettings: store.get('aiGenreSettings', {}),
      aiGenreCache: store.get('aiGenreCache', {}),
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
 * @param {{ cleanCollections: Function, isValidAiEndpoint: (endpoint: string) => boolean }} helpers
 */
function readBackup(parsed, { cleanCollections, isValidAiEndpoint }) {
  if (!isPlainObject(parsed) || parsed.format !== BACKUP_FORMAT || !isPlainObject(parsed.data)) {
    throw new Error('This file is not a Game Library Manager backup.');
  }
  if (typeof parsed.version !== 'number' || parsed.version > BACKUP_VERSION) {
    throw new Error('This backup was made by a newer version of Game Library Manager.');
  }
  const d = parsed.data;

  let aiGenreSettings = {};
  if (isPlainObject(d.aiGenreSettings)) {
    const endpoint = typeof d.aiGenreSettings.endpoint === 'string' ? d.aiGenreSettings.endpoint.trim().slice(0, 200) : '';
    const model = typeof d.aiGenreSettings.model === 'string' ? d.aiGenreSettings.model.trim().slice(0, 200) : '';
    const endpointOk = !endpoint || isValidAiEndpoint(endpoint);
    aiGenreSettings = {
      enabled: d.aiGenreSettings.enabled === true && endpointOk && Boolean(model),
      endpoint: endpointOk ? endpoint : '',
      ...(model ? { model } : {}),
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
    aiGenreSettings,
    aiGenreCache: cleanMap(d.aiGenreCache, cleanAiCacheEntry),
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
  store.set('aiGenreSettings', data.aiGenreSettings);
  store.set('aiGenreCache', data.aiGenreCache);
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
