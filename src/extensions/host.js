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
 * Extensions can suggest genres for games (ctx.genres). The host keeps them in
 * memory only, per extension, and drops them when the extension is turned off;
 * the app shows them for games that have no Steam or hand-edited genres.
 */
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

const API_VERSION = 1;
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const EVENTS = ['games-scanned', 'game-launched', 'playing-changed', 'session-ended', 'app-quit'];
const DEACTIVATE_TIMEOUT_MS = 5000;
const BEFORE_LAUNCH_TIMEOUT_MS = 10000;
const AFTER_EXIT_TIMEOUT_MS = 2 * 60 * 1000;
const MAX_SUGGESTED_GENRES = 20;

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
    };
    return { manifest: clean };
  } catch (err) {
    return { error: err.message };
  }
}

class ExtensionHost {
  /**
   * @param {object} opts
   * @param {import('electron-store')} opts.store
   * @param {string} opts.bundledDir   folder of bundled extensions
   * @param {string} opts.installedDir folder of installed extensions
   * @param {string} opts.dataDir      parent of each extension's data folder
   * @param {() => object[]} opts.getGames current game list
   * @param {() => string[]} [opts.getPlayingIds] ids of games being played right now
   * @param {(channel: string, payload: any) => void} opts.sendToRenderer
   * @param {import('electron').IpcMain} opts.ipcMain
   * @param {string[]} [opts.steamGenres] Steam's genre names (ctx.genres.steam)
   * @param {object} [opts.saves] the app's save backups (ctx.saves): { folders(gameId),
   *   backups(gameId), backUp(gameId, madeBy), deleteBackup(gameId, name, madeBy) }
   */
  constructor({ store, bundledDir, installedDir, dataDir, getGames, getPlayingIds = () => [], sendToRenderer, ipcMain, steamGenres = [], saves = null }) {
    this.store = store;
    this.bundledDir = bundledDir;
    this.installedDir = installedDir;
    this.dataDir = dataDir;
    this.getGames = getGames;
    this.getPlayingIds = getPlayingIds;
    this.sendToRenderer = sendToRenderer;
    this.ipcMain = ipcMain;
    this.steamGenres = Object.freeze([...steamGenres]);
    this.saves = saves;
    this.events = new EventEmitter();
    this.events.setMaxListeners(0);
    this.known = new Map();   // id -> { id, dir, source, manifest?, error?, shadowsBundled }
    this.active = new Map();  // id -> { module, ctx, disposers: Function[], handlers: Map }
    this.activationErrors = new Map(); // id -> message from the last failed activation
    this.suggestions = new Map(); // extension id -> Map(game id -> { genres, source, notAGame })
    this.changedSuggestions = new Set(); // game ids whose suggestion changed since the last push
    this.suggestionFlush = null;
  }

  // ---------------------------------------------------------------
  // Discovery
  // ---------------------------------------------------------------

  _scanDir(dir, source) {
    const found = [];
    let names = [];
    try {
      names = fs.readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name);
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
        /** All games from the last scan (read-only copies). */
        list() {
          return frozenCopy(host.getGames());
        },
        get(gameId) {
          const game = host.getGames().find(g => g.id === gameId);
          return game ? frozenCopy(game) : null;
        },
        /** Ids of the games launched from the app that are running right now. */
        playing() {
          return Object.freeze([...host.getPlayingIds()]);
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
          host._setSuggestion(id, gameId, cleanSuggestion(suggestion));
        },
        /** Remove this extension's suggestion for a game. */
        clear(gameId) {
          if (typeof gameId === 'string') host._setSuggestion(id, gameId, null);
        },
        /** Remove all of this extension's suggestions. */
        clearAll() {
          host._clearSuggestions(id);
        },
      }),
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
          record.handlers.set(channel, handler);
          track(() => record.handlers.delete(channel));
        },
        /** Send to this extension's window.api.ext.on(id, channel, cb) listeners. */
        send(channel, payload) {
          if (!host.active.has(id)) return;
          host.sendToRenderer('ext-event', { id, channel, payload });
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

  /** Forget cached modules from the extension's folder, so turning it on again loads fresh code. */
  _clearRequireCache(dir) {
    for (const file of Object.keys(require.cache)) {
      if (isInside(dir, file)) delete require.cache[file];
    }
  }

  async _activate(id) {
    if (this.active.has(id)) return { success: true };
    const ext = this.known.get(id);
    if (!ext) return { success: false, error: 'Extension not found' };
    if (!ext.manifest) return { success: false, error: ext.error || 'Invalid extension' };
    this.activationErrors.delete(id);

    const record = { module: null, ctx: null, disposers: [], handlers: new Map(), beforeLaunch: new Set(), afterExit: new Set() };
    try {
      this._migrateLegacyKeys(ext);
      this._clearRequireCache(ext.dir);
      const mod = require(path.join(ext.dir, ext.manifest.main));
      record.module = mod;
      record.ctx = this._createContext(ext, record);
      record.disposers.push(() => this._clearSuggestions(id));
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
    return { success: true };
  }

  /** Turn running extensions off and on again, e.g. after their storage was replaced by an import. */
  async restart(ids) {
    for (const id of ids) {
      if (!this.active.has(id)) continue;
      await this._deactivate(id);
      await this._activate(id);
    }
  }

  // ---------------------------------------------------------------
  // Genre suggestions
  // ---------------------------------------------------------------

  _setSuggestion(extId, gameId, suggestion) {
    if (!this.active.has(extId)) return;
    let map = this.suggestions.get(extId);
    if (!suggestion) {
      if (!map || !map.delete(gameId)) return;
    } else {
      if (!map) this.suggestions.set(extId, map = new Map());
      map.set(gameId, suggestion);
    }
    this._queueSuggestionPush(gameId);
  }

  _clearSuggestions(extId) {
    const map = this.suggestions.get(extId);
    if (!map) return;
    this.suggestions.delete(extId);
    for (const gameId of map.keys()) this._queueSuggestionPush(gameId);
  }

  /** Changes are sent to the page in one batch, so restoring a whole cache is one message. */
  _queueSuggestionPush(gameId) {
    this.changedSuggestions.add(gameId);
    if (this.suggestionFlush) return;
    this.suggestionFlush = setImmediate(() => {
      this.suggestionFlush = null;
      const updates = [...this.changedSuggestions].map(id => ({ id, suggestion: this.genreSuggestion(id) }));
      this.changedSuggestions.clear();
      this.sendToRenderer('genre-suggestions', updates);
    });
  }

  /**
   * The suggestion the app shows for a game: from the first running extension
   * (by id) that has one, as { genres, source, notAGame, extensionId }, or null.
   */
  genreSuggestion(gameId) {
    for (const extId of [...this.suggestions.keys()].sort()) {
      const suggestion = this.suggestions.get(extId).get(gameId);
      if (suggestion) return { ...suggestion, extensionId: extId };
    }
    return null;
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
   * `launchWith`: the exe path or 'steam') and wait for them, at most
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

module.exports = { ExtensionHost, readManifest, API_VERSION, MIME_TYPES };
