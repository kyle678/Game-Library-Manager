/**
 * Extension host (main process).
 *
 * Developer guide: extensions/README.md (lifecycle, manifest, the ctx and
 * window.glm APIs, data, packaging, examples). Keep it in step with this file
 * and extensions-ui.js.
 *
 * An extension is a folder with a manifest.json.
 * Extensions come from two places:
 *   - bundled:   <app>/extensions/<id>/ (shipped with the app, off by default)
 *   - installed: %APPDATA%\game-library-manager\extensions\<id>\ (wins over a bundled copy with the same id)
 *
 * SECURITY: extensions are trusted local code. Their main script runs in the
 * main process with full Node access and their renderer script runs in the app
 * page. There is no sandbox and no permission system. Only install extensions
 * you wrote yourself or fully trust.
 *
 * Which extensions are on is saved in the store under 'extensions' (id -> boolean).
 * Each extension's own data is saved under 'ext:<id>'.
 *
 * Extensions can suggest genres (ctx.genres) and a cover, banner and description
 * (ctx.metadata) for games. The host keeps them in memory only, per extension,
 * and drops them when the extension is turned off; the app shows them only where
 * the user hasn't set their own.
 *
 * Extensions can declare per-game settings (ctx.gameSettings) with a typed
 * schema: booleans, enums with fixed options and numbers with min/max/step,
 * nothing else. The app checks every value against the schema before the
 * extension's set() sees it, so a streaming client can be offered them
 * (see listGameSettings / setGameSettings).
 *
 * Folders whose name starts with "_" or "." are skipped (extensions/_template is
 * a starter for authors, not an extension).
 */
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

const API_VERSION = 1;
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const EVENTS = ['games-scanned', 'game-launched', 'playing-changed', 'session-ended', 'library-changed', 'game-removed', 'game-moved', 'app-quit'];
const DEACTIVATE_TIMEOUT_MS = 5000;
const STORE_LIST_TIMEOUT_MS = 15000;
const MAX_STORE_GAMES = 20000;
const BEFORE_LAUNCH_TIMEOUT_MS = 10000;
const AFTER_EXIT_TIMEOUT_MS = 2 * 60 * 1000;
const MAX_SUGGESTED_GENRES = 20;
const LAUNCH_OPTION_MAX_LEN = 60;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_DESCRIPTION = 500;
const MAX_NOTIFY = 300;
const NOTIFY_TYPES = ['info', 'success', 'error'];
const PROVIDE_NAME_PATTERN = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const APP_SETTINGS_ID = '@app'; // the app's own per-game settings groups (not an extension id: those have no "@")
const APP_SETTINGS_NAME = 'Game Library Manager';
const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };

const MIME_TYPES = {
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
};

/** Is `target` inside `dir` (not equal to it)? */
function isInside(dir, target) {
  const rel = path.relative(dir, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** Deep copy and freeze, so extensions can't change the app's own game objects. */
function frozenCopy(value) {
  const copy = structuredClone(value);
  const freeze = (v) => {
    if (v && typeof v === 'object' && !Object.isFrozen(v)) {
      Object.freeze(v);
      for (const key of Object.keys(v)) freeze(v[key]);
    }
    return v;
  };
  return freeze(copy);
}

/** Clean a genre suggestion from an extension, or throw. */
function cleanSuggestion(input) {
  if (!input || typeof input !== 'object') throw new Error('suggest(gameId, { genres, source, notAGame? })');
  if (!Array.isArray(input.genres)) throw new Error('"genres" must be an array of strings');
  const genres = [...new Set(input.genres
    .filter(g => typeof g === 'string')
    .map(g => g.trim().slice(0, 40))
    .filter(Boolean))].slice(0, MAX_SUGGESTED_GENRES);
  const source = typeof input.source === 'string' ? input.source.trim().slice(0, 100) : '';
  if (!source) throw new Error('"source" must be a non-empty string');
  return { genres, source, notAGame: input.notAGame === true };
}

/**
 * Check an image an extension suggests: a data: URL, or a file inside one of
 * `roots` (the extension's data folder or its own folder). At most MAX_IMAGE_BYTES.
 * Returns { dataUrl } or { file, type }; throws when it isn't acceptable.
 */
function cleanImage(value, field, roots) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !value) throw new Error(`"${field}" must be a data: URL or a file path`);
  if (value.startsWith('data:')) {
    if (value.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 40) throw new Error(`"${field}" is larger than ${MAX_IMAGE_BYTES / 1024 / 1024} MB`);
    if (!/^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(value)) {
      throw new Error(`"${field}" must be a base64 PNG, JPEG, GIF or WebP data: URL`);
    }
    return { dataUrl: value };
  }
  const full = path.resolve(value);
  if (!path.isAbsolute(value) || !roots.some(root => isInside(root, full))) {
    throw new Error(`"${field}" must be a full path inside ctx.dataPath or the extension's folder`);
  }
  const type = IMAGE_TYPES[path.extname(full).toLowerCase()];
  if (!type) throw new Error(`"${field}" must be a .png, .jpg, .gif or .webp file`);
  let stat;
  try { stat = fs.statSync(full); } catch { throw new Error(`"${field}" file not found: ${full}`); }
  if (!stat.isFile()) throw new Error(`"${field}" is not a file: ${full}`);
  if (stat.size > MAX_IMAGE_BYTES) throw new Error(`"${field}" is larger than ${MAX_IMAGE_BYTES / 1024 / 1024} MB`);
  return { file: full, type };
}

/** Clean a metadata suggestion (cover, hero, description) from an extension, or throw. */
function cleanMetadata(input, roots) {
  if (!input || typeof input !== 'object') throw new Error('suggest(gameId, { source, cover?, hero?, description? })');
  const source = typeof input.source === 'string' ? input.source.trim().slice(0, 100) : '';
  if (!source) throw new Error('"source" must be a non-empty string');
  let description = null;
  if (input.description !== undefined && input.description !== null) {
    if (typeof input.description !== 'string') throw new Error('"description" must be a string');
    description = input.description.replace(/\s+/g, ' ').trim().slice(0, MAX_DESCRIPTION) || null;
  }
  const cover = cleanImage(input.cover, 'cover', roots);
  const hero = cleanImage(input.hero, 'hero', roots);
  if (!cover && !hero && !description) throw new Error('Suggest at least one of "cover", "hero" or "description"');
  return { source, cover, hero, description };
}

/**
 * Suggestions for games from extensions, kept in memory per extension. The one
 * shown for a game comes from the running extension whose id sorts first.
 * Changes reach the page in one batch per tick on `channel`.
 */
class SuggestionStore {
  /**
   * @param {string} channel renderer channel for updates: [{ id, suggestion | null }]
   * @param {(channel: string, payload: any) => void} send
   * @param {(value: object, extId: string) => object} toPublic what the page sees of a suggestion
   */
  constructor(channel, send, toPublic) {
    this.channel = channel;
    this.send = send;
    this.toPublic = toPublic;
    this.byExtension = new Map(); // extension id -> Map(game id -> value)
    this.changed = new Set();
    this.flushTimer = null;
  }

  set(extId, gameId, value) {
    let map = this.byExtension.get(extId);
    if (!value) {
      if (!map || !map.delete(gameId)) return;
    } else {
      if (!map) this.byExtension.set(extId, map = new Map());
      map.set(gameId, value);
    }
    this._queue(gameId);
  }

  clear(extId) {
    const map = this.byExtension.get(extId);
    if (!map) return;
    this.byExtension.delete(extId);
    for (const gameId of map.keys()) this._queue(gameId);
  }

  /** The winning suggestion for a game: { extId, value }, or null. */
  winner(gameId) {
    for (const extId of [...this.byExtension.keys()].sort()) {
      const value = this.byExtension.get(extId).get(gameId);
      if (value) return { extId, value };
    }
    return null;
  }

  /** What the page sees of the winning suggestion, or null. */
  publicFor(gameId) {
    const win = this.winner(gameId);
    return win ? this.toPublic(win.value, win.extId) : null;
  }

  _queue(gameId) {
    this.changed.add(gameId);
    if (this.flushTimer) return;
    this.flushTimer = setImmediate(() => {
      this.flushTimer = null;
      const updates = [...this.changed].map(id => ({ id, suggestion: this.publicFor(id) }));
      this.changed.clear();
      this.send(this.channel, updates);
    });
  }
}

/** "key" or "key.path.inside" -> the value in the store, or undefined. */
function readStorePath(store, dotted) {
  const [key, ...rest] = dotted.split('.');
  if (!store.has(key)) return undefined;
  let value = store.get(key);
  for (const part of rest) {
    if (!value || typeof value !== 'object' || !Object.prototype.hasOwnProperty.call(value, part)) return undefined;
    value = value[part];
  }
  return value;
}

// ---------------------------------------------------------------
// Per-game settings groups (ctx.gameSettings): a declared schema
// ---------------------------------------------------------------

const GAME_SETTINGS_ID_PATTERN = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const GAME_SETTINGS_KEY_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
const GAME_SETTINGS_TYPES = ['boolean', 'enum', 'number'];
const GAME_SETTINGS_MAX_FIELDS = 100;
const GAME_SETTINGS_MAX_OPTIONS = 100;
const GAME_SETTINGS_GET_TIMEOUT_MS = 5000;
const GAME_SETTINGS_SET_TIMEOUT_MS = 60000;
const DEFAULT_GAME_SETTINGS_ORDER = 100;

const shortText = (value, max) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '');

/** Check and copy one field of a settings group's schema, or throw. */
function cleanSettingsField(input, seen) {
  if (!input || typeof input !== 'object') throw new Error('Each field is an object { key, label, type, ... }');
  const key = input.key;
  if (typeof key !== 'string' || !GAME_SETTINGS_KEY_PATTERN.test(key)) throw new Error(`Field key "${key}" may only use letters, digits, "_", "." and "-" (at most 64)`);
  if (seen.has(key)) throw new Error(`Field "${key}" is declared twice`);
  seen.add(key);
  if (!GAME_SETTINGS_TYPES.includes(input.type)) throw new Error(`Field "${key}": type is one of ${GAME_SETTINGS_TYPES.join(', ')}`);
  const label = shortText(input.label, 80);
  if (!label) throw new Error(`Field "${key}" needs a label`);
  const field = { key, label, type: input.type };
  const help = shortText(input.help, 300);
  if (help) field.help = help;
  if (input.type === 'enum') {
    if (!Array.isArray(input.options) || input.options.length === 0 || input.options.length > GAME_SETTINGS_MAX_OPTIONS) {
      throw new Error(`Field "${key}": options is a list of 1 to ${GAME_SETTINGS_MAX_OPTIONS} choices`);
    }
    const values = new Set();
    field.options = input.options.map((o) => {
      const option = typeof o === 'object' && o !== null ? o : { value: o, label: String(o) };
      const v = option.value;
      const ok = (typeof v === 'string' && v.length <= 200) || (typeof v === 'number' && Number.isFinite(v));
      if (!ok) throw new Error(`Field "${key}": each option value is a short string or a finite number`);
      if (values.has(v)) throw new Error(`Field "${key}": option ${JSON.stringify(v)} is listed twice`);
      values.add(v);
      return { value: v, label: shortText(option.label, 120) || String(v) };
    });
  } else if (input.type === 'number') {
    const { min, max } = input;
    if (!Number.isFinite(min) || !Number.isFinite(max) || min > max) throw new Error(`Field "${key}": a number needs finite min and max (min <= max)`);
    field.min = min;
    field.max = max;
    if (input.step !== undefined) {
      if (!Number.isFinite(input.step) || input.step <= 0) throw new Error(`Field "${key}": step is a number above 0`);
      field.step = input.step;
    }
    const unit = shortText(input.unit, 12);
    if (unit) field.unit = unit;
  }
  return field;
}

/** Check and copy a group's field list, or throw. */
function cleanSettingsFields(fields) {
  if (!Array.isArray(fields)) throw new Error('fields must be an array (or a function of the game returning one)');
  if (fields.length > GAME_SETTINGS_MAX_FIELDS) throw new Error(`At most ${GAME_SETTINGS_MAX_FIELDS} fields`);
  const seen = new Set();
  return fields.map(f => cleanSettingsField(f, seen));
}

/** Is `value` allowed for `field`? */
function settingValueOk(field, value) {
  if (field.type === 'boolean') return typeof value === 'boolean';
  if (field.type === 'enum') return field.options.some(o => o.value === value);
  if (typeof value !== 'number' || !Number.isFinite(value) || value < field.min || value > field.max) return false;
  if (field.step === undefined) return true;
  const steps = (value - field.min) / field.step;
  return Math.abs(steps - Math.round(steps)) < 1e-9;
}

/**
 * A change sent for a group: a plain object of known keys with allowed values.
 * Throws a message that names the problem; nothing is changed then.
 */
function cleanSettingsChange(fields, values) {
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error('Values must be an object of { key: value }');
  const keys = Object.keys(values);
  if (keys.length === 0) throw new Error('No values to change');
  if (keys.length > GAME_SETTINGS_MAX_FIELDS) throw new Error('Too many values');
  const byKey = new Map(fields.map(f => [f.key, f]));
  const out = {};
  for (const key of keys) {
    const field = byKey.get(key);
    if (!field) throw new Error(`Unknown setting "${key}"`);
    const value = values[key];
    if (!settingValueOk(field, value)) {
      const want = field.type === 'boolean' ? 'on or off'
        : field.type === 'enum' ? `one of ${field.options.map(o => JSON.stringify(o.value)).join(', ')}`
          : `a number from ${field.min} to ${field.max}${field.step !== undefined ? ` in steps of ${field.step}` : ''}`;
      throw new Error(`"${field.label}" must be ${want}`);
    }
    out[key] = value;
  }
  return out;
}

/** What get() returned, kept to the declared keys; a value that isn't allowed is null. */
function cleanSettingsValues(fields, values) {
  const v = values && typeof values === 'object' ? values : {};
  const out = {};
  for (const f of fields) out[f.key] = Object.prototype.hasOwnProperty.call(v, f.key) && settingValueOk(f, v[f.key]) ? v[f.key] : null;
  return out;
}

/** Check a group passed to ctx.gameSettings.register, or throw. */
function cleanSettingsGroup(def) {
  if (!def || typeof def !== 'object') throw new Error('register({ id, title, fields, get, set })');
  if (typeof def.id !== 'string' || !GAME_SETTINGS_ID_PATTERN.test(def.id)) throw new Error('register: id is lowercase letters, digits, "." and "-"');
  const title = shortText(def.title, 80);
  if (!title) throw new Error('register: title is a non-empty string');
  if (typeof def.get !== 'function' || typeof def.set !== 'function') throw new Error('register: get(gameId) and set(gameId, values) are functions');
  if (def.order !== undefined && !Number.isFinite(def.order)) throw new Error('register: order is a number');
  const fields = typeof def.fields === 'function' ? def.fields : cleanSettingsFields(def.fields);
  return { id: def.id, title, order: def.order === undefined ? DEFAULT_GAME_SETTINGS_ORDER : def.order, fields, get: def.get, set: def.set };
}

function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms / 1000} s`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Read and check <dir>/manifest.json.
 * @returns {{ manifest?: object, error?: string }}
 */
function readManifest(dir) {
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  } catch (err) {
    return { error: err.code === 'ENOENT' ? 'No manifest.json' : `Invalid manifest.json: ${err.message}` };
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return { error: 'manifest.json must be an object' };

  const str = (key, required) => {
    const v = manifest[key];
    if (v === undefined && !required) return null;
    if (typeof v !== 'string' || v.trim() === '') throw new Error(`"${key}" must be a non-empty string`);
    return v.trim();
  };
  const file = (key, required) => {
    const rel = str(key, required);
    if (rel === null) return null;
    const full = path.resolve(dir, rel);
    if (!isInside(dir, full)) throw new Error(`"${key}" must point inside the extension folder`);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) throw new Error(`"${key}" file not found: ${rel}`);
    return rel.replace(/\\/g, '/');
  };

  try {
    const id = str('id', true);
    if (!ID_PATTERN.test(id)) throw new Error('"id" may only use a-z, 0-9 and "-"');
    const apiVersion = manifest.apiVersion;
    if (apiVersion !== API_VERSION) {
      throw new Error(`Needs extension API version ${apiVersion}; this app provides version ${API_VERSION}`);
    }
    const clean = {
      id,
      name: str('name', true),
      version: str('version', true),
      description: str('description', false) || '',
      apiVersion,
      main: file('main', true),
      renderer: file('renderer', false),
      styles: file('styles', false),
      legacyStoreKeys: Array.isArray(manifest.legacyStoreKeys)
        ? manifest.legacyStoreKeys.filter(k => typeof k === 'string' && k)
        : [],
      enableIfLegacy: typeof manifest.enableIfLegacy === 'string' && manifest.enableIfLegacy.trim()
        ? manifest.enableIfLegacy.trim()
        : null,
      // Optional label for the extension's own kind of launch. Anything that isn't
      // text or is empty counts as no option (never an error); cut to 60 characters.
      launchOption: typeof manifest.launchOption === 'string' && manifest.launchOption.trim()
        ? manifest.launchOption.trim().slice(0, LAUNCH_OPTION_MAX_LEN)
        : null,
    };
    return { manifest: clean };
  } catch (err) {
    return { error: err.message };
  }
}

/** One game of a store's owned list, checked, or null. */
function cleanStoreGame(game) {
  if (!game || typeof game !== 'object') return null;
  const ref = String(game.ref === undefined || game.ref === null ? '' : game.ref);
  const name = typeof game.name === 'string' ? game.name.trim().slice(0, 200) : '';
  if (!ref || ref.length > 300 || !name) return null;
  const installed = game.installed === true;
  return {
    ref,
    name,
    genres: Array.isArray(game.genres) ? game.genres.filter(g => typeof g === 'string' && g).slice(0, MAX_SUGGESTED_GENRES) : [],
    access: ['family', 'none'].includes(game.access) ? game.access : 'own',
    installed,
    installDir: installed && typeof game.installDir === 'string' && path.isAbsolute(game.installDir) ? game.installDir : null,
    size: Number.isFinite(game.size) && game.size > 0 ? Math.round(game.size) : null,
    sizeIsEstimate: game.sizeIsEstimate === true,
    unfinishedDir: !installed && typeof game.unfinishedDir === 'string' && path.isAbsolute(game.unfinishedDir) ? game.unfinishedDir : null,
  };
}

class ExtensionHost {
  /**
   * @param {object} opts
   * @param {import('electron-store')} opts.store
   * @param {string} opts.bundledDir   folder of bundled extensions
   * @param {string} opts.installedDir folder of installed extensions
   * @param {string} opts.dataDir      parent of each extension's data folder
   * @param {(opts?: { includeUninstalled?: boolean }) => object[]} opts.getGames current game list:
   *   installed games, plus remembered ones that aren't installed (installed: false) when asked
   * @param {() => string[]} [opts.getPlayingIds] ids of games being played right now
   * @param {(gameId: string) => string[]} [opts.getGamePrograms] exact paths of the programs outside a
   *   game's folder that count as it running (a custom launch command's, as started and as seen running)
   * @param {(channel: string, payload: any) => void} opts.sendToRenderer
   * @param {import('electron').IpcMain} opts.ipcMain
   * @param {string[]} [opts.steamGenres] Steam's genre names (ctx.genres.steam)
   * @param {object} [opts.saves] the app's save backups (ctx.saves): { folders(gameId),
   *   backups(gameId), backUp(gameId, madeBy), deleteBackup(gameId, name, madeBy) }
   * @param {object} [opts.library] favorites, hidden games and collections (ctx.library):
   *   { state(), setListMember(list, gameId, on), addToCollection(collectionId, gameId),
   *   removeFromCollection(collectionId, gameId), createCollection(name, gameIds) }.
   *   It checks game ids against the scan and tells the page.
   * @param {(toast: { id, message, type }) => void} [opts.notify] show a toast in the
   *   page, held until it has loaded (ctx.notify)
   * @param {(gameId: string, byName: string) => Promise<object>} [opts.launchGame] launch an
   *   installed game the way the app does (ctx.games.launch), for the extension named
   *   byName: resolves to { success, error? }
   * @param {(gameId: string, kind: 'cover'|'hero') => Promise<string|null>} [opts.gameImage]
   *   the cover or banner the app shows for a game, as a data: URL, or null (ctx.games.image)
   * @param {() => void} [opts.onStoresChanged] a store was added, removed or changed its list (ctx.stores)
   * @param {object[]} [opts.appGameSettings] the app's own per-game settings groups, as
   *   ctx.gameSettings.register takes them (shown as "Game Library Manager")
   */
  constructor({ store, bundledDir, installedDir, dataDir, getGames, getPlayingIds = () => [], getGamePrograms = () => [], sendToRenderer, ipcMain, steamGenres = [], saves = null, library = null, notify = null, launchGame = null, gameImage = null, appGameSettings = [], onStoresChanged = () => {} }) {
    this.onStoresChanged = onStoresChanged;
    this.store = store;
    this.bundledDir = bundledDir;
    this.installedDir = installedDir;
    this.dataDir = dataDir;
    this.getGames = getGames;
    this.getPlayingIds = getPlayingIds;
    this.getGamePrograms = getGamePrograms;
    this.sendToRenderer = sendToRenderer;
    this.ipcMain = ipcMain;
    this.steamGenres = Object.freeze([...steamGenres]);
    this.saves = saves;
    this.library = library;
    this.notify = notify;
    this.launchGame = launchGame;
    this.gameImage = gameImage;
    this.appGameSettings = new Map(appGameSettings.map((def) => {
      const group = cleanSettingsGroup(def);
      return [group.id, group];
    }));
    this.events = new EventEmitter();
    this.events.setMaxListeners(0);
    this.known = new Map();   // id -> { id, dir, source, manifest?, error?, shadowsBundled }
    this.active = new Map();  // id -> { module, ctx, disposers: Function[], handlers: Map }
    this.activationErrors = new Map(); // id -> message from the last failed activation
    const send = (channel, payload) => this.sendToRenderer(channel, payload);
    // Genres: { genres, source, notAGame }
    this.genreSuggestions = new SuggestionStore('genre-suggestions', send, (value, extId) => ({ ...value, extensionId: extId }));
    // Cover, banner and description: { source, cover, hero, description, rev }. The page
    // gets only whether there is an image; it asks for it with load-cover-image.
    this.metadataSuggestions = new SuggestionStore('metadata-suggestions', send, (value, extId) => ({
      source: value.source,
      description: value.description,
      cover: Boolean(value.cover),
      hero: Boolean(value.hero),
      rev: value.rev,
      extensionId: extId,
    }));
    this.metadataRev = 0;
  }

  // ---------------------------------------------------------------
  // Discovery
  // ---------------------------------------------------------------

  _scanDir(dir, source) {
    const found = [];
    let names = [];
    try {
      names = fs.readdirSync(dir, { withFileTypes: true })
        .filter(d => d.isDirectory() && !/^[_.]/.test(d.name)) // _template etc. aren't extensions
        .map(d => d.name);
    } catch {
      return found; // folder doesn't exist yet
    }
    for (const name of names) {
      const extDir = path.join(dir, name);
      const { manifest, error } = readManifest(extDir);
      let err = error || null;
      if (manifest && manifest.id !== name) err = `Folder name "${name}" must match the id "${manifest.id}"`;
      found.push({ id: manifest && !err ? manifest.id : name, dir: extDir, source, manifest: err ? null : manifest, error: err });
    }
    return found;
  }

  /** Re-read both extension folders. Installed copies replace bundled ones with the same id. */
  discover() {
    const known = new Map();
    for (const ext of this._scanDir(this.bundledDir, 'bundled')) known.set(ext.id, { ...ext, shadowsBundled: false });
    for (const ext of this._scanDir(this.installedDir, 'installed')) {
      known.set(ext.id, { ...ext, shadowsBundled: known.has(ext.id) });
    }
    this.known = known;
    return known;
  }

  _enabledMap() {
    const saved = this.store.get('extensions', {});
    return saved && typeof saved === 'object' ? saved : {};
  }

  isEnabled(id) {
    return this._enabledMap()[id] === true; // off unless turned on (bundled ones too)
  }

  _setEnabledFlag(id, on) {
    const map = { ...this._enabledMap() };
    if (on) map[id] = true;
    else delete map[id];
    this.store.set('extensions', map);
  }

  /**
   * Rebuild the launch options list (the 'launchOptions' store key, which other
   * apps read from config.json): one { extension, label } per extension that is
   * known, turned on, not broken and has a launchOption in its manifest, sorted
   * by extension id. Saved only when it differs from what's stored.
   */
  syncLaunchOptions() {
    const options = [...this.known.values()]
      .filter(ext => ext.manifest && ext.manifest.launchOption && this.isEnabled(ext.id) && !this.activationErrors.has(ext.id))
      .map(ext => ({ extension: ext.id, label: ext.manifest.launchOption }))
      .sort((a, b) => a.extension.localeCompare(b.extension));
    if (JSON.stringify(this.store.get('launchOptions')) !== JSON.stringify(options)) this.store.set('launchOptions', options);
  }

  /** What the Settings page shows. */
  list() {
    return [...this.known.values()]
      .map(ext => ({
        id: ext.id,
        name: ext.manifest ? ext.manifest.name : ext.id,
        version: ext.manifest ? ext.manifest.version : '',
        description: ext.manifest ? ext.manifest.description : '',
        source: ext.source,
        shadowsBundled: ext.shadowsBundled,
        enabled: this.isEnabled(ext.id),
        active: this.active.has(ext.id),
        error: ext.error || this.activationErrors.get(ext.id) || null,
        renderer: ext.manifest && ext.manifest.renderer ? `glm-ext://${ext.id}/${ext.manifest.renderer}?v=${encodeURIComponent(ext.manifest.version)}` : null,
        styles: ext.manifest && ext.manifest.styles ? `glm-ext://${ext.id}/${ext.manifest.styles}?v=${encodeURIComponent(ext.manifest.version)}` : null,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  // ---------------------------------------------------------------
  // Activation
  // ---------------------------------------------------------------

  /** Activate every extension that is turned on. Called once at startup. */
  async start() {
    this.discover();
    for (const ext of this.known.values()) this._enableIfLegacy(ext);
    for (const id of this.known.keys()) {
      if (this.isEnabled(id)) await this._activate(id);
    }
    this.syncLaunchOptions();
  }

  _storageKey(id) {
    return `ext:${id}`;
  }

  /** Bundled extensions that replaced built-in features take over the feature's old store keys once. */
  _migrateLegacyKeys(ext) {
    if (ext.source !== 'bundled' || ext.manifest.legacyStoreKeys.length === 0) return;
    const key = this._storageKey(ext.id);
    if (this.store.has(key)) return;
    const data = {};
    for (const legacy of ext.manifest.legacyStoreKeys) {
      if (this.store.has(legacy)) data[legacy] = this.store.get(legacy);
    }
    // The old keys are left in place, so an older version of the app still finds them.
    this.store.set(key, data);
  }

  /**
   * A bundled extension that replaced a built-in feature the user had turned on
   * is turned on once, the first time this version runs (before it has any
   * storage of its own), so the feature doesn't silently disappear.
   */
  _enableIfLegacy(ext) {
    if (ext.source !== 'bundled' || !ext.manifest || !ext.manifest.enableIfLegacy) return;
    if (this.store.has(this._storageKey(ext.id)) || this.isEnabled(ext.id)) return;
    if (readStorePath(this.store, ext.manifest.enableIfLegacy) === true) {
      console.log(`Turning on extension ${ext.id}: the built-in feature it replaces was on`);
      this._setEnabledFlag(ext.id, true);
    }
  }

  _createContext(ext, record) {
    const { id } = ext;
    const host = this;
    const key = this._storageKey(id);
    const prefix = `[ext:${id}]`;
    const track = (fn) => { record.disposers.push(fn); return fn; };

    const dataPath = path.join(this.dataDir, id);

    return Object.freeze({
      id,
      version: ext.manifest.version,
      apiVersion: API_VERSION,
      extensionPath: ext.dir,
      dataPath,
      ensureDataPath() {
        fs.mkdirSync(dataPath, { recursive: true });
        return dataPath;
      },
      storage: Object.freeze({
        get(name, fallback) {
          const all = host.store.get(key, {});
          return name in all ? structuredClone(all[name]) : fallback;
        },
        set(name, value) {
          const all = host.store.get(key, {});
          all[name] = value;
          host.store.set(key, all);
        },
        delete(name) {
          const all = host.store.get(key, {});
          delete all[name];
          host.store.set(key, all);
        },
        getAll() {
          return structuredClone(host.store.get(key, {}));
        },
      }),
      games: Object.freeze({
        /**
         * Installed games from the last scan (read-only copies). With
         * { includeUninstalled: true }, also the remembered games that aren't
         * installed (installed: false).
         */
        list(options) {
          return frozenCopy(host._games(options));
        },
        /** One game, or null. Installed games only, unless { includeUninstalled: true }. */
        get(gameId, options) {
          const game = host._games(options).find(g => g.id === gameId);
          return game ? frozenCopy(game) : null;
        },
        /** Ids of the games launched from the app that are running right now. */
        playing() {
          return Object.freeze([...host.getPlayingIds()]);
        },
        /**
         * The exact program paths outside the game's folder that count as it
         * running now: a custom launch command's program, as started and as
         * Windows really runs it (an app alias may run another file). Empty for
         * a game that isn't being waited for or played, or that was launched
         * another way. Read-only; never a folder.
         */
        programs(gameId) {
          if (typeof gameId !== 'string') return Object.freeze([]);
          const list = host.getGamePrograms(gameId);
          return Object.freeze(Array.isArray(list) ? list.filter(p => typeof p === 'string') : []);
        },
        /**
         * Launch an installed game as the app's Play button does: its last-used
         * target, before-launch handlers, play time and 'game-launched'.
         * options.noElevation: start it without administrator rights and never
         * show Windows' admin prompt (for launches nobody at this PC can approve,
         * such as a stream); a game that asks for admin only out of habit runs
         * anyway, one that really needs it may fail or exit.
         * options.exe: start this one of game.executables instead, without making
         * it the target of the app's Launch button (e.g. a mod loader).
         * Without options.exe, a custom launch command that is the Launch button's
         * target runs (game.launchCommand.custom); extensions can't set one.
         * Resolves to { success, error? }. Refused after the extension is turned off.
         */
        async launch(gameId, options = {}) {
          if (!host.active.has(id)) return { success: false, error: 'Extension is not running' };
          if (!host.launchGame) return { success: false, error: 'Launching is not available' };
          if (typeof gameId !== 'string' || !host._games().some(g => g.id === gameId)) {
            return { success: false, error: 'Game not found or not installed' };
          }
          try {
            const noElevation = Boolean(options && options.noElevation === true);
            const exe = options && typeof options.exe === 'string' ? options.exe : null;
            const result = await host.launchGame(gameId, ext.manifest.name || id, { noElevation, exe });
            return { success: Boolean(result && result.success), ...(result && result.error ? { error: String(result.error) } : {}) };
          } catch (err) {
            return { success: false, error: String((err && err.message) || err) };
          }
        },
        /**
         * The cover ('cover', default) or banner ('hero') the app shows for a game,
         * as a data: URL, or null when there's none (the exe icon isn't included).
         */
        async image(gameId, kind = 'cover') {
          if (!host.gameImage || typeof gameId !== 'string') return null;
          if (kind !== 'cover' && kind !== 'hero') throw new Error("image(gameId, kind): kind is 'cover' or 'hero'");
          return host.gameImage(gameId, kind);
        },
      }),
      genres: Object.freeze({
        /** Steam's genre names, the ones Steam games are tagged with. */
        steam: host.steamGenres,
        /**
         * Suggest genres for a game. Shown (and used by the genre filter) only while
         * the game has no hand-edited or Steam genres, and only while this
         * extension is on. Not saved: set them again from your own storage in activate().
         */
        suggest(gameId, suggestion) {
          if (typeof gameId !== 'string' || !gameId) throw new Error('suggest(gameId, suggestion) needs a game id');
          const clean = cleanSuggestion(suggestion);
          if (host.active.has(id)) host.genreSuggestions.set(id, gameId, clean);
        },
        /** Remove this extension's suggestion for a game. */
        clear(gameId) {
          if (typeof gameId === 'string') host.genreSuggestions.set(id, gameId, null);
        },
        /** Remove all of this extension's suggestions. */
        clearAll() {
          host.genreSuggestions.clear(id);
        },
      }),
      metadata: Object.freeze({
        /**
         * Suggest a cover, banner (hero) image and/or short description for a game.
         * Images are a data: URL or a file inside ctx.dataPath (or the extension's
         * folder), at most MAX_IMAGE_BYTES. Shown only where the user hasn't set
         * their own, and only while this extension is on. Not saved.
         */
        suggest(gameId, suggestion) {
          if (typeof gameId !== 'string' || !gameId) throw new Error('suggest(gameId, suggestion) needs a game id');
          const clean = cleanMetadata(suggestion, [dataPath, ext.dir]);
          if (host.active.has(id)) host.metadataSuggestions.set(id, gameId, { ...clean, rev: ++host.metadataRev });
        },
        clear(gameId) {
          if (typeof gameId === 'string') host.metadataSuggestions.set(id, gameId, null);
        },
        clearAll() {
          host.metadataSuggestions.clear(id);
        },
      }),
      library: Object.freeze({
        /** Ids of the user's favorite games (frozen array). */
        favorites() {
          return Object.freeze([...host._library('state').favorites]);
        },
        /** Ids of hidden games (frozen array). */
        hidden() {
          return Object.freeze([...host._library('state').hidden]);
        },
        /** The user's collections: frozen [{ id, name, gameIds }]. */
        collections() {
          return frozenCopy(host._library('state').collections);
        },
        setFavorite(gameId, on) {
          return host._libraryWrite(id, 'setListMember', 'favorites', gameId, on === true);
        },
        setHidden(gameId, on) {
          return host._libraryWrite(id, 'setListMember', 'hidden', gameId, on === true);
        },
        addToCollection(collectionId, gameId) {
          return host._libraryWrite(id, 'addToCollection', collectionId, gameId);
        },
        removeFromCollection(collectionId, gameId) {
          return host._libraryWrite(id, 'removeFromCollection', collectionId, gameId);
        },
        /** Make a new collection (name must be new), optionally with games in it. */
        createCollection(name, gameIds = []) {
          return host._libraryWrite(id, 'createCollection', name, gameIds);
        },
      }),
      /** Show a toast in the app window ('info', 'success' or 'error'). Held until the page has loaded. */
      notify(message, type = 'info') {
        if (!host.active.has(id) || !host.notify) return;
        const text = String(message === undefined || message === null ? '' : message).trim().slice(0, MAX_NOTIFY);
        if (!text) return;
        host.notify({ id, message: text, type: NOTIFY_TYPES.includes(type) ? type : 'info' });
      },
      /** Subscribe to one of EVENTS. Returns an unsubscribe function. */
      on(event, listener) {
        if (!EVENTS.includes(event)) throw new Error(`Unknown event "${event}"`);
        if (typeof listener !== 'function') throw new Error('listener must be a function');
        const wrapped = (payload) => {
          try {
            const result = listener(payload);
            if (result && typeof result.catch === 'function') result.catch(err => console.error(prefix, `${event} handler failed:`, err));
          } catch (err) {
            console.error(prefix, `${event} handler failed:`, err);
          }
        };
        host.events.on(event, wrapped);
        const off = () => host.events.off(event, wrapped);
        track(off);
        return off;
      },
      ipc: Object.freeze({
        /** Answer window.api.ext.invoke(id, channel, ...args) from this extension's renderer script. */
        handle(channel, handler) {
          if (typeof channel !== 'string' || typeof handler !== 'function') throw new Error('handle(channel, handler)');
          if (record.handlers.has(channel)) throw new Error(`Handler for "${channel}" already exists`);
          record.handlers.set(channel, handler);
          track(() => {
            if (record.handlers.get(channel) === handler) record.handlers.delete(channel);
          });
        },
        /** Send to this extension's window.api.ext.on(id, channel, cb) listeners. */
        send(channel, payload) {
          if (!host.active.has(id)) return;
          host.sendToRenderer('ext-event', { id, channel, payload });
        },
      }),
      extensions: Object.freeze({
        /**
         * Let other extensions call fn(...args) as ctx.extensions.call(thisId, name, ...args).
         * Removed when this extension is turned off. Providing a name twice throws.
         */
        provide(name, fn) {
          if (typeof name !== 'string' || !PROVIDE_NAME_PATTERN.test(name)) {
            throw new Error('provide(name, fn): name is lowercase letters, digits, "." and "-"');
          }
          if (typeof fn !== 'function') throw new Error('provide(name, fn) needs a function');
          if (record.provides.has(name)) throw new Error(`"${name}" is already provided`);
          record.provides.set(name, fn);
          track(() => {
            if (record.provides.get(name) === fn) record.provides.delete(name);
          });
        },
        /**
         * Call what extension extId provides as `name`. Arguments and the result are
         * copied (structuredClone). Rejects when that extension isn't running or
         * doesn't provide `name`, when fn throws, and after this extension is turned off.
         */
        call(extId, name, ...args) {
          return host._callProvided(record, extId, name, args);
        },
        /** Does running extension extId provide `name` right now? */
        has(extId, name) {
          const target = host.active.get(extId);
          return Boolean(host.active.get(id) === record && target && target.provides.has(name));
        },
      }),
      gameSettings: Object.freeze({
        /**
         * Declare a per-game settings group the app may show, also to streaming
         * clients: { id, title, order?, fields, get(gameId), set(gameId, values) }.
         * fields: [{ key, label, type: 'boolean'|'enum'|'number', options?, min?, max?,
         * step?, unit?, help? }], or a function of the (read-only) game returning
         * them. set() receives only declared keys with values the schema allows.
         * Removed when the extension is turned off. Returns an unregister function.
         */
        register(def) {
          const group = cleanSettingsGroup(def);
          if (record.gameSettings.has(group.id)) throw new Error(`Game settings group "${group.id}" already exists`);
          record.gameSettings.set(group.id, group);
          const off = () => { if (record.gameSettings.get(group.id) === group) record.gameSettings.delete(group.id); };
          track(off);
          return off;
        },
        /**
         * Every running extension's groups for a game, with their values (see
         * listGameSettings). Hidden games are refused unless { includeHidden: true }.
         */
        list(gameId, options) {
          if (!host.active.has(id)) return Promise.reject(new Error('Extension is not running'));
          return host.listGameSettings(gameId, options);
        },
        /** Change values of group "<extensionId>/<groupId>" for a game (see setGameSettings). */
        set(gameId, groupKey, values, options) {
          if (!host.active.has(id)) return Promise.reject(new Error('Extension is not running'));
          return host.setGameSettings(gameId, groupKey, values, options);
        },
      }),
      stores: Object.freeze({
        /**
         * Add a game store, so games owned there show in the library even when they
         * aren't installed: { id, label, games(), installUrl(ref), uninstallUrl?(ref),
         * updateUrl?(ref), updates?(), image?(ref, kind), progress?(ref, since),
         * asks?(ref), window? }. games() is asked at every scan and resolves to
         * [{ ref, name, genres?, access?, installed?, installDir? }]; the URLs open the
         * store's own app; updates() resolves to the refs of installed games with an update waiting; image() resolves to an image file's path, or null; progress()
         * says how an install begun since then is doing, as { state, done?, total? } or null;
         * window is { process, title, dialogs?, closes? }, the store's window (see README).
         * Removed when the extension is turned off. Returns an unregister function.
         */
        register(def) {
          if (!def || !ID_PATTERN.test(def.id || '') || typeof def.label !== 'string' || !def.label.trim()) throw new Error('stores.register: needs an id and a label');
          if (typeof def.games !== 'function' || typeof def.installUrl !== 'function') throw new Error('stores.register: needs games() and installUrl(ref)');
          if (host._store(def.id)) throw new Error(`Store "${def.id}" already exists`);
          const entry = { ...def, label: def.label.trim().slice(0, 24) };
          record.stores.set(def.id, entry);
          host.onStoresChanged();
          const off = () => {
            if (record.stores.get(def.id) !== entry) return;
            record.stores.delete(def.id);
            host.onStoresChanged();
          };
          track(off);
          return off;
        },
        /** This extension's list changed (a setting, say): ask the app to read it again. */
        refresh() {
          if (host.active.get(id) === record && record.stores.size > 0) host.onStoresChanged();
        },
      }),
      /**
       * Run handler(game) just before a game is started from the app. The launch
       * waits for it (all extensions' handlers run at once, for at most
       * BEFORE_LAUNCH_TIMEOUT_MS together). Errors are logged; the game still starts.
       * Returns an unsubscribe function.
       */
      onBeforeLaunch(handler) {
        if (typeof handler !== 'function') throw new Error('onBeforeLaunch(handler) needs a function');
        record.beforeLaunch.add(handler);
        const off = () => record.beforeLaunch.delete(handler);
        track(off);
        return off;
      },
      /**
       * Run handler(game) once a game started from the app is over: it exited,
       * never started, or failed to launch. `game` has `launchedWith`, `outcome`,
       * `session` and `appWasClosed` (see runAfterExit). Handlers run at once and
       * the app waits for them (at most AFTER_EXIT_TIMEOUT_MS) before it quits
       * from the tray. Errors are logged. Returns an unsubscribe function.
       */
      onAfterExit(handler) {
        if (typeof handler !== 'function') throw new Error('onAfterExit(handler) needs a function');
        record.afterExit.add(handler);
        const off = () => record.afterExit.delete(handler);
        track(off);
        return off;
      },
      saves: Object.freeze({
        /** The game's save folders: { manual, folders: [{ path, source, exists }] }, or null for an unknown game. */
        folders(gameId) {
          return host._saves('folders', gameId);
        },
        /** The game's save backups, newest first: [{ name, createdAt, bytes, kind, madeBy }], or null. */
        backups(gameId) {
          return host._saves('backups', gameId);
        },
        /**
         * Back up the game's saves now, marked as made by this extension. Never asks
         * the user anything: saves over 1 GB are refused. Resolves to
         * { success, name?, path?, bytes?, error?, busy? }.
         */
        backUp(gameId) {
          return host._saves('backUp', gameId, id);
        },
        /** Delete a backup this extension made (others' and the user's are refused). */
        deleteBackup(gameId, name) {
          return host._saves('deleteBackup', gameId, name, id);
        },
      }),
      /** Run fn when the extension is turned off (after deactivate()). */
      onDispose(fn) {
        if (typeof fn === 'function') track(fn);
      },
      log: Object.freeze({
        info: (...args) => console.log(prefix, ...args),
        warn: (...args) => console.warn(prefix, ...args),
        error: (...args) => console.error(prefix, ...args),
      }),
    });
  }

  // ---------------------------------------------------------------
  // Stores (ctx.stores)
  // ---------------------------------------------------------------

  _store(storeId) {
    for (const record of this.active.values()) {
      const store = record.stores.get(storeId);
      if (store) return store;
    }
    return null;
  }

  /** Every store's owned games: [{ id, label, canUninstall, games, error }]. A store that fails has none, and an error. */
  ownedGames() {
    const stores = [...this.active.values()].flatMap(r => [...r.stores.values()]);
    return Promise.all(stores.map(async (store) => {
      const result = { id: store.id, label: store.label, canUninstall: typeof store.uninstallUrl === 'function', games: [], error: null };
      let timer;
      try {
        const games = await Promise.race([
          Promise.resolve().then(() => store.games()),
          new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('Reading the list took too long')), STORE_LIST_TIMEOUT_MS); }),
        ]);
        if (!Array.isArray(games)) throw new Error('The list could not be read');
        result.games = games.slice(0, MAX_STORE_GAMES).map(cleanStoreGame).filter(Boolean);
      } catch (err) {
        console.error(`Store ${store.id} failed:`, err);
        result.error = String((err && err.message) || err);
      } finally {
        clearTimeout(timer);
      }
      return result;
    }));
  }

  /** Installed games with an update waiting: Map of store id -> refs. A store that fails has none. */
  storeUpdates() {
    return this._storeRefs('updates', s => typeof s.updateUrl === 'function');
  }

  /** Games being installed in their store's app right now, whoever started it: the same. */
  storeDownloads() {
    return this._storeRefs('downloading', s => typeof s.progress === 'function');
  }

  async _storeRefs(method, also) {
    const stores = [...this.active.values()].flatMap(r => [...r.stores.values()]).filter(s => typeof s[method] === 'function' && also(s));
    return new Map(await Promise.all(stores.map(async (store) => {
      let timer;
      try {
        const refs = await Promise.race([
          Promise.resolve().then(() => store[method]()),
          new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('It took too long')), STORE_LIST_TIMEOUT_MS); }),
        ]);
        return [store.id, new Set(Array.isArray(refs) ? refs.map(String) : [])];
      } catch (err) {
        console.error(`Store ${store.id}: ${method} failed:`, err);
        return [store.id, new Set()];
      } finally {
        clearTimeout(timer);
      }
    })));
  }

  /** The address that opens the store's own app at installing ('install'), updating or uninstalling a game, or null. */
  storeUrl(storeId, action, ref) {
    const store = this._store(storeId);
    const make = store && { install: store.installUrl, update: store.updateUrl, uninstall: store.uninstallUrl }[action];
    const url = typeof make === 'function' ? make.call(store, ref) : null;
    // Only links that belong to a store's app: never a web page, a file or a script.
    return typeof url === 'string' && /^(?!https?:|file:|javascript:|data:)[a-z][a-z0-9+.-]{2,}:\/\//i.test(url) ? url : null;
  }

  /** The store's own program: { program: 'steam.exe', quitUrl }, or null when it isn't to be closed. */
  storeApp(storeId) {
    const store = this._store(storeId);
    const app = store && store.app;
    if (!app || !/^[\w .-]{1,60}\.exe$/i.test(app.program || '') || typeof store.busy !== 'function') return null;
    return { program: app.program, quitUrl: typeof app.quitUrl === 'string' && /^(?!https?:|file:|javascript:|data:)[a-z][a-z0-9+.-]{2,}:\/\//i.test(app.quitUrl) ? app.quitUrl : null };
  }

  /** Is the store downloading anything? When it can't be told, yes. */
  async storeBusy(storeId) {
    try {
      return await this._store(storeId).busy() !== false;
    } catch (err) {
      console.warn(`Store ${storeId}: can't tell whether it is downloading:`, err.message);
      return true;
    }
  }

  /** How an install through a store is doing: { state, done?, total? }, or null when nothing is known. */
  async storeProgress(storeId, ref, since, resumed = false) {
    const store = this._store(storeId);
    return store && typeof store.progress === 'function' ? store.progress(ref, since, resumed) : null;
  }

  /** May the store ask something more before it installs this game (an agreement)? */
  async storeAsks(storeId, ref) {
    const store = this._store(storeId);
    return Boolean(store && typeof store.asks === 'function' && await store.asks(ref));
  }

  /** The store's window, for keeping it in place during an install: { process, title, dialogs, closes }, or null. */
  async storeWindow(storeId) {
    const store = this._store(storeId);
    const w = store && (typeof store.window === 'function' ? await store.window() : store.window);
    if (!w || !/^[\w .-]{1,64}$/.test(w.process || '') || typeof w.title !== 'string' || !w.title) return null;
    return { process: w.process, title: w.title.slice(0, 200), dialogs: w.dialogs === true, closes: w.closes === 'minimize' ? 'minimize' : w.closes === true };
  }

  /** A store's cover or banner for a game, as a file path, or null. */
  async storeImage(storeId, ref, kind) {
    const store = this._store(storeId);
    if (!store || typeof store.image !== 'function') return null;
    try {
      const file = await store.image(ref, kind);
      return typeof file === 'string' && path.isAbsolute(file) ? file : null;
    } catch (err) {
      console.warn(`Store ${storeId}: no image for ${ref}:`, err.message);
      return null;
    }
  }

  /** Games for ctx.games: installed ones (installed !== false) unless options.includeUninstalled is true. */
  _games(options) {
    const includeUninstalled = Boolean(options && options.includeUninstalled === true);
    const games = this.getGames({ includeUninstalled });
    return includeUninstalled ? games : games.filter(g => g.installed !== false);
  }

  /** Forget cached modules from the extension's folder, so turning it on again loads fresh code. */
  _clearRequireCache(dir) {
    for (const file of Object.keys(require.cache)) {
      // Only real file paths: built-in entries such as 'electron' would otherwise
      // resolve against the working folder and be dropped when it is inside `dir`.
      if (path.isAbsolute(file) && isInside(dir, file)) delete require.cache[file];
    }
  }

  async _activate(id) {
    if (this.active.has(id)) return { success: true };
    const ext = this.known.get(id);
    if (!ext) return { success: false, error: 'Extension not found' };
    if (!ext.manifest) return { success: false, error: ext.error || 'Invalid extension' };
    this.activationErrors.delete(id);

    const record = { module: null, ctx: null, disposers: [], handlers: new Map(), provides: new Map(), gameSettings: new Map(), stores: new Map(), beforeLaunch: new Set(), afterExit: new Set() };
    try {
      this._migrateLegacyKeys(ext);
      this._clearRequireCache(ext.dir);
      const mod = require(path.join(ext.dir, ext.manifest.main));
      record.module = mod;
      record.ctx = this._createContext(ext, record);
      record.disposers.push(() => this.genreSuggestions.clear(id));
      record.disposers.push(() => this.metadataSuggestions.clear(id));
      this.active.set(id, record);
      if (typeof mod.activate === 'function') await mod.activate(record.ctx);
      console.log(`Extension ${id} ${ext.manifest.version} activated (${ext.source})`);
      return { success: true };
    } catch (err) {
      console.error(`Extension ${id} failed to activate:`, err);
      const message = `Failed to start: ${err.message}`;
      this.activationErrors.set(id, message);
      await this._deactivate(id);
      return { success: false, error: message };
    }
  }

  async _deactivate(id) {
    const record = this.active.get(id);
    if (!record) return;
    this.active.delete(id);
    if (record.module && typeof record.module.deactivate === 'function') {
      try {
        await Promise.race([
          Promise.resolve(record.module.deactivate()),
          new Promise((resolve) => setTimeout(resolve, DEACTIVATE_TIMEOUT_MS)),
        ]);
      } catch (err) {
        console.error(`Extension ${id} failed to deactivate cleanly:`, err);
      }
    }
    for (const dispose of record.disposers.splice(0).reverse()) {
      try { dispose(); } catch (err) { console.error(`Extension ${id} cleanup failed:`, err); }
    }
    const ext = this.known.get(id);
    if (ext) this._clearRequireCache(ext.dir);
    console.log(`Extension ${id} deactivated`);
  }

  async setEnabled(id, on) {
    this.discover();
    if (!this.known.has(id)) return { success: false, error: 'Extension not found' };
    if (on) {
      const result = await this._activate(id);
      if (!result.success) return result;
      this._setEnabledFlag(id, true);
    } else {
      this._setEnabledFlag(id, false);
      this.activationErrors.delete(id);
      await this._deactivate(id);
    }
    this.syncLaunchOptions();
    return { success: true };
  }

  /** Turn running extensions off and on again, e.g. after their storage was replaced by an import. */
  async restart(ids) {
    for (const id of ids) {
      if (!this.active.has(id)) continue;
      await this._deactivate(id);
      await this._activate(id);
    }
    this.syncLaunchOptions();
  }

  // ---------------------------------------------------------------
  // Genre suggestions
  // ---------------------------------------------------------------

  /**
   * The genre suggestion the app shows for a game: from the first running extension
   * (by id) that has one, as { genres, source, notAGame, extensionId }, or null.
   */
  genreSuggestion(gameId) {
    return this.genreSuggestions.publicFor(gameId);
  }

  /**
   * The metadata suggestion the page sees for a game: { source, description,
   * cover, hero (booleans), rev, extensionId }, or null.
   */
  metadataSuggestion(gameId) {
    return this.metadataSuggestions.publicFor(gameId);
  }

  /**
   * The suggested image for a game as a data: URL, or null. kind is 'cover' or
   * 'hero'. Files are read now and checked again against the size limit.
   */
  async metadataImage(gameId, kind) {
    const win = this.metadataSuggestions.winner(gameId);
    const image = win && win.value[kind === 'hero' ? 'hero' : 'cover'];
    if (!image) return null;
    if (image.dataUrl) return image.dataUrl;
    try {
      const buffer = await fs.promises.readFile(image.file);
      if (buffer.length > MAX_IMAGE_BYTES) throw new Error('larger than the limit');
      return `data:${image.type};base64,${buffer.toString('base64')}`;
    } catch (err) {
      console.error(`[ext:${win.extId}]`, `suggested ${kind} image ${image.file} can't be read:`, err.message);
      return null;
    }
  }

  // ---------------------------------------------------------------
  // Calls between extensions (ctx.extensions)
  // ---------------------------------------------------------------

  /**
   * ctx.extensions.call from the extension whose activation is `caller` (a ctx
   * from an earlier activation is refused too). Copies in and out, so neither
   * side sees the other's objects.
   */
  async _callProvided(caller, extId, name, args) {
    if (![...this.active.values()].includes(caller)) throw new Error('Extension is not running');
    const target = this.active.get(extId);
    if (!target) throw new Error(`Extension "${extId}" is not running`);
    const fn = target.provides.get(name);
    if (!fn) throw new Error(`Extension "${extId}" does not provide "${name}"`);
    const copied = structuredClone(args);
    let result;
    try {
      result = await fn(...copied);
    } catch (err) {
      throw new Error(`${extId} ${name}: ${(err && err.message) || err}`);
    }
    return structuredClone(result);
  }

  // ---------------------------------------------------------------
  // Per-game settings (ctx.gameSettings)
  // ---------------------------------------------------------------

  /** Every group there is now: the app's own, then running extensions'. [{ key, extensionId, extensionName, group }] */
  _settingsGroups() {
    const out = [];
    for (const group of this.appGameSettings.values()) {
      out.push({ key: `${APP_SETTINGS_ID}/${group.id}`, extensionId: APP_SETTINGS_ID, extensionName: APP_SETTINGS_NAME, group });
    }
    for (const [extId, record] of this.active) {
      const ext = this.known.get(extId);
      for (const group of record.gameSettings.values()) {
        out.push({ key: `${extId}/${group.id}`, extensionId: extId, extensionName: ext && ext.manifest ? ext.manifest.name : extId, group });
      }
    }
    return out;
  }

  /** The installed game a settings call is for, or throw (unknown, not installed, or hidden). */
  _settingsGame(gameId, { includeHidden = false } = {}) {
    const game = typeof gameId === 'string' ? this._games().find(g => g.id === gameId) : null;
    if (!game) throw new Error('That game is not installed');
    if (!includeHidden && this.library && this._library('state').hidden.includes(gameId)) throw new Error('That game is not installed');
    return game;
  }

  async _settingsFields(entry, game) {
    const { group } = entry;
    if (typeof group.fields !== 'function') return group.fields;
    return cleanSettingsFields(await group.fields(frozenCopy(game)));
  }

  async _settingsValues(entry, fields, gameId) {
    const values = await withTimeout(Promise.resolve().then(() => entry.group.get(gameId)), GAME_SETTINGS_GET_TIMEOUT_MS, `${entry.extensionName}: reading settings`);
    return structuredClone(cleanSettingsValues(fields, values));
  }

  /**
   * The settings groups for an installed game, by order then title:
   * [{ group: '<extensionId>/<groupId>', extensionId, extensionName, title, order, fields, values, error? }].
   * A group that fails is listed with its error (and no fields); the others aren't affected.
   * Hidden games are refused unless options.includeHidden.
   */
  async listGameSettings(gameId, options = {}) {
    const game = this._settingsGame(gameId, options);
    const groups = await Promise.all(this._settingsGroups().map(async (entry) => {
      const base = { group: entry.key, extensionId: entry.extensionId, extensionName: entry.extensionName, title: entry.group.title, order: entry.group.order };
      try {
        const fields = await this._settingsFields(entry, game);
        if (!fields.length) return null; // nothing for this game
        return { ...base, fields: structuredClone(fields), values: await this._settingsValues(entry, fields, game.id) };
      } catch (err) {
        console.error(`[ext:${entry.extensionId}]`, `game settings "${entry.group.id}" failed:`, err);
        return { ...base, fields: [], values: {}, error: `Could not load: ${(err && err.message) || err}` };
      }
    }));
    return groups.filter(Boolean).sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));
  }

  /**
   * Change some values of one group for an installed game. The game, the group
   * (its extension must be running) and every key and value are checked against
   * the schema first; set() gets only what passed. Resolves to { values, error? }:
   * the group's values read again afterwards (error: set() failed, the values
   * show what is saved now). Throws when the change is refused before set().
   */
  async setGameSettings(gameId, groupKey, values, options = {}) {
    const game = this._settingsGame(gameId, options);
    const entry = typeof groupKey === 'string' ? this._settingsGroups().find(e => e.key === groupKey) : null;
    if (!entry) throw new Error('Those settings are not available (their extension may be off)');
    const fields = await this._settingsFields(entry, game);
    const change = cleanSettingsChange(fields, values);
    let error = null;
    try {
      await withTimeout(Promise.resolve().then(() => entry.group.set(game.id, structuredClone(change))), GAME_SETTINGS_SET_TIMEOUT_MS, `${entry.extensionName}: saving settings`);
    } catch (err) {
      error = String((err && err.message) || err);
    }
    let now = {};
    try {
      // The extension may have been turned off meanwhile: then nothing more is read.
      const still = this._settingsGroups().find(e => e.key === groupKey && e.group === entry.group);
      if (still) now = await this._settingsValues(entry, await this._settingsFields(entry, game), game.id);
    } catch (err) {
      error = error || String((err && err.message) || err);
    }
    return error ? { values: now, error } : { values: now };
  }

  // ---------------------------------------------------------------
  // Library (favorites, hidden games, collections)
  // ---------------------------------------------------------------

  _library(method, ...args) {
    if (!this.library) throw new Error('The library is not available');
    return this.library[method](...args);
  }

  /** A write from an extension: refused once it's off; the app checks ids and tells the page. */
  _libraryWrite(extId, method, ...args) {
    if (!this.active.has(extId)) return { success: false, error: 'Extension is not running' };
    try {
      return structuredClone(this._library(method, ...args));
    } catch (err) {
      return { success: false, error: err.message };
    }
  }

  // ---------------------------------------------------------------
  // Install / remove
  // ---------------------------------------------------------------

  /** Check a folder before installing it. */
  inspect(srcDir) {
    const { manifest, error } = readManifest(srcDir);
    if (error) return { success: false, error };
    return { success: true, manifest };
  }

  /**
   * Copy srcDir (which has a valid manifest) to <installedDir>/<id>, replacing an
   * installed copy with the same id. Re-activates it if it was on.
   */
  async install(srcDir) {
    const check = this.inspect(srcDir);
    if (!check.success) return check;
    const { id } = check.manifest;
    const dest = path.join(this.installedDir, id);
    if (path.resolve(srcDir).toLowerCase() === path.resolve(dest).toLowerCase()) {
      return { success: false, error: 'That folder is already the installed copy' };
    }
    const wasActive = this.active.has(id);
    await this._deactivate(id);
    try {
      fs.mkdirSync(this.installedDir, { recursive: true });
      const tmp = `${dest}.installing-${process.pid}`;
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.cpSync(srcDir, tmp, { recursive: true, filter: (src) => !/[\\/](\.git|node_modules[\\/]\.cache)$/.test(src) });
      fs.rmSync(dest, { recursive: true, force: true });
      fs.renameSync(tmp, dest);
    } catch (err) {
      this.discover();
      if (wasActive) await this._activate(id);
      return { success: false, error: `Could not copy the extension: ${err.message}` };
    }
    this.discover();
    if (wasActive || this.isEnabled(id)) await this._activate(id);
    this.syncLaunchOptions();
    return { success: true, id, name: check.manifest.name, wasActive };
  }

  /** Delete an installed extension. Its saved data is kept. */
  async remove(id) {
    this.discover();
    const ext = this.known.get(id);
    if (!ext || ext.source !== 'installed') return { success: false, error: 'Only installed extensions can be removed' };
    const wasActive = this.active.has(id);
    await this._deactivate(id);
    try {
      fs.rmSync(ext.dir, { recursive: true, force: true });
    } catch (err) {
      return { success: false, error: `Could not delete the extension folder: ${err.message}` };
    }
    this.discover();
    // A bundled copy with the same id is now the one used; keep it off.
    this._setEnabledFlag(id, false);
    this.syncLaunchOptions();
    return { success: true, wasActive };
  }

  // ---------------------------------------------------------------
  // Events, IPC, files
  // ---------------------------------------------------------------

  emit(event, payload) {
    if (!EVENTS.includes(event)) throw new Error(`Unknown event "${event}"`);
    const frozen = payload === undefined ? undefined : frozenCopy(payload);
    this.events.emit(event, frozen);
  }

  /**
   * Run every running extension's onBeforeLaunch handlers for `game` (which has
   * `launchWith`: the program's path or 'steam', and `launched`:
   * { kind, program, args, cwd }) and wait for them, at most
   * BEFORE_LAUNCH_TIMEOUT_MS. Never throws.
   */
  async runBeforeLaunch(game) {
    const calls = [];
    for (const [id, record] of this.active) {
      for (const handler of record.beforeLaunch) {
        const payload = frozenCopy(game);
        calls.push(Promise.resolve()
          .then(() => handler(payload))
          .catch(err => console.error(`[ext:${id}]`, 'before-launch handler failed:', err)));
      }
    }
    if (calls.length === 0) return;
    let timer;
    const timedOut = await Promise.race([
      Promise.all(calls).then(() => false),
      new Promise((resolve) => { timer = setTimeout(() => resolve(true), BEFORE_LAUNCH_TIMEOUT_MS); }),
    ]);
    clearTimeout(timer);
    if (timedOut) console.warn(`Before-launch handlers took over ${BEFORE_LAUNCH_TIMEOUT_MS / 1000}s; starting the game anyway`);
  }

  /**
   * Run every running extension's onAfterExit handlers for `game`, which has
   * launchedWith, outcome ('played' | 'short' | 'not-started' | 'launch-failed'),
   * session ({ start, end, durationMs } or null) and appWasClosed. Waits at most
   * AFTER_EXIT_TIMEOUT_MS. Never throws.
   */
  async runAfterExit(game) {
    const calls = [];
    for (const [id, record] of this.active) {
      for (const handler of record.afterExit) {
        const payload = frozenCopy(game);
        calls.push(Promise.resolve()
          .then(() => handler(payload))
          .catch(err => console.error(`[ext:${id}]`, 'after-exit handler failed:', err)));
      }
    }
    if (calls.length === 0) return;
    let timer;
    const timedOut = await Promise.race([
      Promise.all(calls).then(() => false),
      new Promise((resolve) => { timer = setTimeout(() => resolve(true), AFTER_EXIT_TIMEOUT_MS); }),
    ]);
    clearTimeout(timer);
    if (timedOut) console.warn(`After-exit handlers took over ${AFTER_EXIT_TIMEOUT_MS / 1000}s; not waiting any longer`);
  }

  /** ctx.saves calls, passed to the app (which checks the game id). */
  async _saves(method, ...args) {
    if (!this.saves) throw new Error('Save backups are not available');
    if (typeof args[0] !== 'string' || !args[0]) throw new Error(`saves.${method} needs a game id`);
    return structuredClone(await this.saves[method](...args));
  }

  /** Renderer -> extension main. */
  async invoke(id, channel, args) {
    const record = this.active.get(id);
    if (!record) throw new Error(`Extension "${id}" is not running`);
    const handler = record.handlers.get(channel);
    if (!handler) throw new Error(`Extension "${id}" has no handler for "${channel}"`);
    return handler(...(Array.isArray(args) ? args : []));
  }

  /** The file behind glm-ext://<id>/<path>, only for extensions that are running. */
  resolveFile(url) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    const id = parsed.hostname;
    if (!this.active.has(id)) return null;
    const ext = this.known.get(id);
    if (!ext) return null;
    const rel = decodeURIComponent(parsed.pathname).replace(/^\/+/, '');
    const full = path.resolve(ext.dir, rel);
    if (!isInside(ext.dir, full)) return null;
    return { file: full, type: MIME_TYPES[path.extname(full).toLowerCase()] || 'application/octet-stream' };
  }

  /**
   * Turn everything off on quit (without changing which are enabled). Every
   * deactivate() is called right away, so synchronous cleanup is done before this returns.
   */
  shutdown() {
    this.emit('app-quit');
    return Promise.all([...this.active.keys()].map(id => this._deactivate(id)));
  }
}

module.exports = { ExtensionHost, readManifest, API_VERSION, MIME_TYPES, cleanSettingsGroup, cleanSettingsChange, cleanSettingsValues };
