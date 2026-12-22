// ===================================
// Extensions - the window.glm API for extension scripts, loading them, and
// Settings → Extensions. Loaded after renderer.js and uses its helpers
// (escapeHtml, showNotification, displayName, allGames, modalGameId, ...).
//
// Extensions are trusted local code: their scripts run in this page with the
// same access as the app's own code. See extensions/README.md.
// ===================================

const GLM_API_VERSION = 1;
const EXT_REOPEN_KEY = 'glmReopenSettings';

const extSettingsSections = new Map(); // section id -> { id, title, render, onOpen, el }
const extDetailSections = new Map();   // section id -> { id, render, onClick, onChange, onInput }
const extGenreActions = new Map();     // action id -> { id, render, onClick }
const extLaunchActions = new Map();    // action id -> { id, label, title, when, onClick } (buttons under Launch)
const extDetailOpenListeners = new Map(); // cb -> { includeUninstalled }
const extOverlayStack = [];            // open glm overlays, last = top
const extLoadedAssets = new Set();     // extension ids whose script/styles are in this page
let extList = [];

function extLog(id, ...args) {
  console.error(`[ext:${id}]`, ...args);
}

/**
 * Which extension a Settings or game panel section belongs to: the extension
 * whose page script is running right now (registration at script start), else
 * the extension whose id the section id is or starts with ("<id>", "<id>:x", "<id>-x").
 */
function extOwnerOf(sectionId) {
  const running = document.currentScript && document.currentScript.dataset.extension;
  if (running) return running;
  let best = null;
  for (const ext of extList) {
    const id = ext.id;
    if (sectionId === id || sectionId.startsWith(`${id}:`) || sectionId.startsWith(`${id}-`)) {
      if (!best || id.length > best.length) best = id;
    }
  }
  return best;
}

function extName(extId) {
  const ext = extList.find(e => e.id === extId);
  return ext ? ext.name : null;
}

// ===================================
// Settings sections
// ===================================

function mountExtSettingsSection(section) {
  const el = document.createElement('details');
  el.className = 'setting-group setting-fold ext-settings-section';
  el.dataset.extSection = section.id;
  el.innerHTML = `<summary class="ext-settings-title">${escapeHtml(section.title)}</summary><div class="ext-settings-body"></div>`;
  section.el = el;
  placeExtSettingsSections();
  section.body = el.querySelector('.ext-settings-body');
  try {
    section.render(section.body);
  } catch (err) {
    extLog(section.id, 'settings section failed to render:', err);
  }
}

function openExtSettingsSection(section) {
  if (typeof section.onOpen !== 'function' || !section.body) return;
  try {
    const result = section.onOpen(section.body);
    if (result && typeof result.catch === 'function') result.catch(err => extLog(section.id, 'onOpen failed:', err));
  } catch (err) {
    extLog(section.id, 'onOpen failed:', err);
  }
}

/**
 * Put every Settings section in its extension's row on the Extensions page
 * (rows are re-rendered often; the section elements are moved, not rebuilt,
 * so what's typed in them stays). Sections whose extension isn't known go
 * under "More extension settings".
 */
function placeExtSettingsSections() {
  const other = document.getElementById('extSettingsSections');
  const counts = new Map();
  for (const section of extSettingsSections.values()) counts.set(section.owner, (counts.get(section.owner) || 0) + 1);
  for (const section of extSettingsSections.values()) {
    const mount = section.owner
      ? document.querySelector(`.ext-row[data-ext-id="${CSS.escape(section.owner)}"] .ext-settings-mount`)
      : null;
    // A single section sits under its extension's name already; more than one keep their titles, and fold.
    const untitled = Boolean(mount) && counts.get(section.owner) === 1;
    if (untitled) section.el.open = true;
    else if (section.el.classList.contains('untitled')) section.el.open = false;
    section.el.classList.toggle('untitled', untitled);
    const target = mount || other;
    if (target && section.el.parentNode !== target) target.appendChild(section.el);
  }
  for (const row of document.querySelectorAll('.ext-row')) {
    const has = Boolean(row.querySelector('.ext-settings-mount > *'));
    row.querySelector('.ext-settings')?.toggleAttribute('hidden', !has);
  }
  const otherGroup = document.getElementById('extOtherSettings');
  if (otherGroup) otherGroup.hidden = !other || other.children.length === 0;
}

/** Called by openSettings() in renderer.js. */
function extensionsOnSettingsOpen() {
  for (const section of extSettingsSections.values()) openExtSettingsSection(section);
  renderExtensionList();
  refreshExtensionList();
}

// ===================================
// Game detail sections (slot under the Launch button)
// ===================================

function extDetailSectionHTML(section, game) {
  let html;
  try {
    html = section.render(game);
  } catch (err) {
    extLog(section.id, 'game detail section failed to render:', err);
    return '';
  }
  if (!html) return '';
  let meta = '';
  if (typeof section.summary === 'function') {
    try {
      const value = section.summary(game);
      if (typeof value === 'string') meta = value.trim().slice(0, 60);
    } catch (err) {
      extLog(section.id, 'game detail section summary failed:', err);
    }
  }
  return panelSectionHTML({
    key: `ext:${section.id}`,
    title: section.title,
    meta,
    bodyClass: 'ext-detail-section',
    bodyAttrs: ` data-ext-section="${escapeHtml(section.id)}"`,
    body: html,
  });
}

/**
 * Is this extension contribution for this game? Games that aren't installed get
 * only the sections, genre buttons, menu items and panel listeners registered
 * with includeUninstalled: true, so older extensions never see them there.
 */
function extWantsGame(entry, game) {
  return Boolean(game) && (game.installed !== false || entry.includeUninstalled === true);
}

/** Called by renderGameDetail() in renderer.js. */
function extensionDetailSlotHTML(game) {
  return [...extDetailSections.values()].filter(s => extWantsGame(s, game)).map(s => extDetailSectionHTML(s, game)).join('');
}

function refreshExtensionDetailSlot() {
  const slot = document.getElementById('modalExtensions');
  const game = allGames.find(g => g.id === modalGameId);
  if (slot && game) slot.innerHTML = extensionDetailSlotHTML(game);
  const launchSlot = document.getElementById('modalLaunchActions');
  if (launchSlot && game) {
    launchSlot.innerHTML = extensionLaunchActionsHTML(game);
    launchSlot.hidden = !launchSlot.innerHTML;
  }
  if (game) refreshModalGenres(game); // genre buttons from extensions (left alone while editing)
}

// ===================================
// Launch buttons (under the game panel's Launch button)
// ===================================

/** Called by renderGameDetail() in renderer.js: extensions' other ways to start the game. */
function extensionLaunchActionsHTML(game) {
  if (!game || game.installed === false) return '';
  const view = glmGameView(game);
  return [...extLaunchActions.values()].map((action) => {
    try {
      if (typeof action.when === 'function' && !action.when(view)) return '';
      const label = typeof action.label === 'function' ? action.label(view) : action.label;
      if (typeof label !== 'string' || !label.trim()) return '';
      const title = typeof action.title === 'function' ? action.title(view) : action.title;
      return `<button type="button" class="action-btn secondary ext-launch-action" data-ext-launch-action="${escapeHtml(action.id)}"
        ${typeof title === 'string' && title ? `title="${escapeHtml(title.slice(0, 200))}"` : ''}>▶ ${escapeHtml(label.trim().slice(0, 40))}</button>`;
    } catch (err) {
      extLog(action.id, 'launch button failed to render:', err);
      return '';
    }
  }).join('');
}

function setupExtensionLaunchActionEvents() {
  modalContent.addEventListener('click', (e) => {
    const button = e.target.closest('[data-ext-launch-action]');
    if (!button) return;
    const action = extLaunchActions.get(button.dataset.extLaunchAction);
    const game = allGames.find(g => g.id === modalGameId);
    if (!action || !game || game.installed === false) return;
    try {
      const result = action.onClick(glmGameView(game));
      if (result && typeof result.catch === 'function') result.catch(err => extLog(action.id, 'launch button failed:', err));
    } catch (err) {
      extLog(action.id, 'launch button failed:', err);
    }
  });
}

// ===================================
// Genre row buttons (after "Edit genres" in the game panel)
// ===================================

/** Called by genresRowHTML() in renderer.js. */
function extensionGenreActionsHTML(game) {
  const view = glmGameView(game);
  return [...extGenreActions.values()].filter(a => extWantsGame(a, game)).map((action) => {
    try {
      const html = action.render(view);
      return html ? `<span class="ext-genre-action" data-ext-genre-action="${escapeHtml(action.id)}">${html}</span>` : '';
    } catch (err) {
      extLog(action.id, 'genre action failed to render:', err);
      return '';
    }
  }).join('');
}

/** Called by openGameDetail() in renderer.js. */
function extensionsOnGameDetailOpen(game) {
  for (const [listener, options] of extDetailOpenListeners) {
    if (!extWantsGame(options, game)) continue;
    try {
      const result = listener(glmGameView(game));
      if (result && typeof result.catch === 'function') result.catch(err => console.error('onGameDetailOpen listener failed:', err));
    } catch (err) {
      console.error('onGameDetailOpen listener failed:', err);
    }
  }
}

function setupExtensionGenreActionEvents() {
  modalContent.addEventListener('click', (e) => {
    const wrapper = e.target.closest('[data-ext-genre-action]');
    if (!wrapper) return;
    const action = extGenreActions.get(wrapper.dataset.extGenreAction);
    const game = allGames.find(g => g.id === modalGameId);
    if (!action || typeof action.onClick !== 'function' || !extWantsGame(action, game)) return;
    try {
      const result = action.onClick(e, glmGameView(game));
      if (result && typeof result.catch === 'function') result.catch(err => extLog(action.id, 'genre action failed:', err));
    } catch (err) {
      extLog(action.id, 'genre action failed:', err);
    }
  });
}

function setupExtensionDetailEvents() {
  for (const type of ['click', 'change', 'input']) {
    modalContent.addEventListener(type, (e) => {
      const wrapper = e.target.closest('[data-ext-section]');
      if (!wrapper) return;
      const section = extDetailSections.get(wrapper.dataset.extSection);
      const handler = section && section[`on${type[0].toUpperCase()}${type.slice(1)}`];
      const game = allGames.find(g => g.id === modalGameId);
      if (typeof handler !== 'function' || !extWantsGame(section, game)) return;
      try {
        handler(e, glmGameView(game));
      } catch (err) {
        extLog(section.id, `${type} handler failed:`, err);
      }
    });
  }
}

// ===================================
// Overlays
// ===================================

function glmOpenOverlay({ html = '', className = '', onClose } = {}) {
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay ext-overlay';
  overlay.innerHTML = `
    <div class="modal ${escapeHtml(className)}">
      <button class="modal-close" type="button" title="Close (Esc)">×</button>
      <div class="settings-content"></div>
    </div>`;
  const body = overlay.querySelector('.settings-content');
  body.innerHTML = html;
  let closed = false;
  const handle = {
    element: overlay,
    body,
    close() {
      if (closed) return;
      closed = true;
      const i = extOverlayStack.indexOf(handle);
      if (i >= 0) extOverlayStack.splice(i, 1);
      overlay.remove();
      if (typeof onClose === 'function') {
        try { onClose(); } catch (err) { console.error('Overlay onClose failed:', err); }
      }
    },
  };
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) handle.close();
  });
  overlay.querySelector('.modal-close').addEventListener('click', () => handle.close());
  document.body.appendChild(overlay);
  extOverlayStack.push(handle);
  return handle;
}

// Toasts from extensions' main scripts (ctx.notify). The main process holds them until the page has loaded.
window.api.ext.onNotify(({ message, type }) => {
  showNotification(String(message), ['info', 'success', 'error'].includes(type) ? type : 'info');
});

// Escape closes the top extension overlay only, not the Settings or game panel under it.
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || extOverlayStack.length === 0) return;
  e.stopPropagation();
  e.preventDefault();
  extOverlayStack[extOverlayStack.length - 1].close();
}, true);

// ===================================
// window.glm - the API extension scripts use (documented in extensions/README.md)
// ===================================

/** A copy of a game for extensions, so they can't change the app's own objects by accident. */
function glmGameView(game) {
  if (!game) return null;
  // Like ctx.games in the main process: the launchCommand summary, not the custom command or arguments.
  const { customCommand, launchArgs, ...rest } = game;
  return Object.freeze({
    ...rest,
    launchCommand: game.launchCommand ? Object.freeze({ ...game.launchCommand }) : null,
    displayName: displayName(game),
    favorite: favorites.has(game.id),
    hidden: hiddenGames.has(game.id),
  });
}

// Sort, filter and badge callbacks run for every game, often several times in
// one render; each game's view is made once per task (until the next microtask).
let glmViewCache = null;
function glmViewFor(game) {
  if (!glmViewCache) {
    glmViewCache = new Map();
    queueMicrotask(() => { glmViewCache = null; });
  }
  let view = glmViewCache.get(game);
  if (!view) {
    view = glmGameView(game);
    glmViewCache.set(game, view);
  }
  return view;
}

/**
 * Ids of library contributions are "<extension id>:<name>", so two extensions
 * can't clash and errors name the extension. Returns the extension id, or throws.
 */
function glmOwner(kind, id) {
  const match = typeof id === 'string' && /^([a-z0-9][a-z0-9-]{0,63}):([A-Za-z0-9][A-Za-z0-9_.-]{0,63})$/.exec(id);
  if (!match) throw new Error(`${kind} id must be "<extension id>:<name>", e.g. "my-extension:rating" (got ${JSON.stringify(id)})`);
  if (!extList.some(e => e.id === match[1] && e.active)) throw new Error(`${kind} "${id}": extension "${match[1]}" is not running`);
  return match[1];
}

function glmText(value, max, what) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${what} must be a non-empty string`);
  return value.trim().slice(0, max);
}

function glmFunction(value, what, optional = false) {
  if (optional && value === undefined) return undefined;
  if (typeof value !== 'function') throw new Error(`${what} must be a function`);
  return value;
}

const GLM_MAX_FILTER_OPTIONS = 200;

/** An extension's filter options ([{ value, label }] or strings) as the filter bar's [[value, label]], 'all' first. */
function glmFilterOptions(list, allLabel) {
  if (!Array.isArray(list)) throw new TypeError(`options must be an array (got ${typeof list})`);
  const options = [['all', allLabel]];
  const seen = new Set(['all']);
  for (const option of list.slice(0, GLM_MAX_FILTER_OPTIONS)) {
    const value = typeof option === 'string' ? option : option && option.value;
    const label = typeof option === 'string' ? option : option && option.label;
    if (typeof value !== 'string' || !value || seen.has(value)) continue;
    seen.add(value);
    options.push([value.slice(0, 200), String(label === undefined || label === null ? value : label).slice(0, 80)]);
  }
  return options;
}

const extGamesChangedListeners = new Set();
let extGamesChangedTimer = null;

/** Called by renderer.js whenever games or the user's lists change. Coalesced to one call per tick. */
function extensionsOnGamesChanged() {
  if (extGamesChangedTimer || extGamesChangedListeners.size === 0) return;
  extGamesChangedTimer = setTimeout(() => {
    extGamesChangedTimer = null;
    for (const listener of extGamesChangedListeners) {
      try {
        const result = listener();
        if (result && typeof result.catch === 'function') result.catch(err => console.error('onGamesChanged listener failed:', err));
      } catch (err) {
        console.error('onGamesChanged listener failed:', err);
      }
    }
  }, 0);
}

// Names glm.has() knows. The ones from 'has' on were added in app version 1.2.0.
const GLM_FEATURES = new Set([
  'registerSettingsSection', 'registerGameDetailSection', 'registerGenreAction', 'refreshGameDetail',
  'onGameDetailOpen', 'openOverlay', 'notify', 'escapeHtml', 'getGame', 'getGames', 'currentGameId',
  'displayName', 'effectiveGenres', 'invoke', 'on',
  'has', 'registerSortOption', 'registerFilter', 'registerTileBadge', 'registerToolbarButton',
  'registerGameMenuItem', 'onGamesChanged', 'refreshLibrary', 'getCollections',
  'registerLaunchAction', // 1.5.6
]);

function glmUnregister(map, id) {
  return () => {
    const entry = map.get(id);
    if (!entry) return;
    map.delete(id);
    if (entry.el) entry.el.remove();
    if (map === extDetailSections || map === extGenreActions || map === extLaunchActions) refreshExtensionDetailSlot();
  };
}

window.glm = Object.freeze({
  apiVersion: GLM_API_VERSION,

  /**
   * Add a settings section, shown in the extension's own row on Settings →
   * Extensions (under "Settings"). title defaults to the extension's name.
   * @param {{ id: string, title?: string, render: (el: HTMLElement) => void, onOpen?: (el: HTMLElement) => void }} section
   * @returns {() => void} unregister
   */
  registerSettingsSection(section) {
    if (!section || typeof section.id !== 'string' || typeof section.render !== 'function') {
      throw new Error('registerSettingsSection needs { id, title, render }');
    }
    if (extSettingsSections.has(section.id)) throw new Error(`Settings section "${section.id}" already exists`);
    const owner = extOwnerOf(section.id);
    const entry = { ...section, owner, title: section.title || extName(owner) || section.id };
    extSettingsSections.set(entry.id, entry);
    mountExtSettingsSection(entry);
    if (settingsOverlay.style.display !== 'none') openExtSettingsSection(entry);
    return glmUnregister(extSettingsSections, entry.id);
  },

  /**
   * Add a collapsible section to the game detail panel. render(game) returns its
   * HTML ('' for no section) and runs every time the panel renders. title (default:
   * the extension's name) heads it; summary(game) returns a short text shown on the
   * header, so a closed section still says something. Events inside the section go
   * to onClick / onChange / onInput (event, game).
   * @returns {() => void} unregister
   */
  registerGameDetailSection(section) {
    if (!section || typeof section.id !== 'string' || typeof section.render !== 'function') {
      throw new Error('registerGameDetailSection needs { id, render }');
    }
    if (extDetailSections.has(section.id)) throw new Error(`Game detail section "${section.id}" already exists`);
    const owner = extOwnerOf(section.id);
    const title = typeof section.title === 'string' && section.title.trim()
      ? section.title.trim().slice(0, 40)
      : (extName(owner) || section.id);
    extDetailSections.set(section.id, { ...section, owner, title, includeUninstalled: section.includeUninstalled === true });
    refreshExtensionDetailSlot();
    return glmUnregister(extDetailSections, section.id);
  },

  /**
   * Add a button (or any HTML) to the genres row of the game panel, after
   * "Edit genres". render(game) returns HTML ('' for nothing) and runs every
   * time the row renders; clicks inside it go to onClick(event, game).
   * @param {{ id: string, render: (game: object) => string, onClick?: (event: MouseEvent, game: object) => void }} action
   * @returns {() => void} unregister
   */
  registerGenreAction(action) {
    if (!action || typeof action.id !== 'string' || typeof action.render !== 'function') {
      throw new Error('registerGenreAction needs { id, render }');
    }
    if (extGenreActions.has(action.id)) throw new Error(`Genre action "${action.id}" already exists`);
    extGenreActions.set(action.id, { ...action, includeUninstalled: action.includeUninstalled === true });
    refreshExtensionDetailSlot();
    return glmUnregister(extGenreActions, action.id);
  },

  /**
   * Add a button under the game panel's Launch button, for another way to
   * start the game (a mod loader, say). Installed games only. label is a
   * string or (game) => string (shown after "▶ ", at most 40 characters);
   * when(game) falsy leaves the button out; title is its tooltip. The app's
   * own Launch button is unchanged by it.
   * @param {{ id: string, label: string|Function, title?: string|Function, when?: Function, onClick: (game: object) => void }} action
   * @returns {() => void} unregister
   */
  registerLaunchAction(action) {
    if (!action || typeof action.id !== 'string' || typeof action.onClick !== 'function'
      || (typeof action.label !== 'string' && typeof action.label !== 'function')) {
      throw new Error('registerLaunchAction needs { id, label, onClick }');
    }
    if (extLaunchActions.has(action.id)) throw new Error(`Launch action "${action.id}" already exists`);
    extLaunchActions.set(action.id, { ...action });
    refreshExtensionDetailSlot();
    return glmUnregister(extLaunchActions, action.id);
  },

  /** The genres the app shows for a game: hand-edited, else Steam's, else a suggestion. */
  effectiveGenres(game) {
    return game ? [...effectiveGenres(game)] : [];
  },

  /** Re-render the extension sections and genre buttons of the open game panel (after async data arrives). */
  refreshGameDetail: refreshExtensionDetailSlot,

  /**
   * cb(game) whenever an installed game's detail panel opens (any game's with
   * { includeUninstalled: true }). Returns an unsubscribe function.
   */
  onGameDetailOpen(cb, options) {
    if (typeof cb !== 'function') throw new Error('onGameDetailOpen needs a function');
    extDetailOpenListeners.set(cb, { includeUninstalled: Boolean(options && options.includeUninstalled === true) });
    return () => extDetailOpenListeners.delete(cb);
  },

  /** Open a modal on top of everything. Escape, the × button and a backdrop click close it. */
  openOverlay: glmOpenOverlay,

  notify(message, type = 'info') {
    showNotification(String(message), ['info', 'success', 'error'].includes(type) ? type : 'info');
  },
  escapeHtml,
  /** A game, or null. Installed games only, unless { includeUninstalled: true }. */
  getGame(id, options) {
    const game = allGames.find(g => g.id === id);
    return game && extWantsGame(options || {}, game) ? glmGameView(game) : null;
  },
  /** Installed games, plus those that aren't installed (installed: false) with { includeUninstalled: true }. */
  getGames(options) {
    return allGames.filter(g => extWantsGame(options || {}, g)).map(glmGameView);
  },
  /** Id of the game whose detail panel is open, or null. */
  currentGameId() {
    return modalGameId;
  },
  /** The name the app shows for a game (its custom name if it has one). */
  displayName(game) {
    return game && game.displayName ? game.displayName : displayName(game);
  },

  /** Call / listen to the extension's own main-process code (ctx.ipc). */
  invoke(extId, channel, ...args) {
    const result = window.api.ext.invoke(extId, channel, ...args);
    // The answer may fill in a form in Settings: once that's done, unsaved values go back in.
    const keep = () => setTimeout(settingsDraft.keep);
    result.then(keep, keep);
    return result;
  },
  on: (extId, channel, cb) => window.api.ext.on(extId, channel, (...args) => {
    setTimeout(settingsDraft.keep);
    return cb(...args);
  }),

  // -----------------------------------------------------------------
  // The library view (app version 1.2.0 and later; check with glm.has(name)).
  // Every id is "<extension id>:<name>". Callbacks get frozen game views; one
  // that throws or returns something unexpected is logged and left out, and a
  // sort, filter or badge that keeps failing is switched off until the window reloads.
  // -----------------------------------------------------------------

  /** Does this version of the app have glm.<name>? */
  has(name) {
    return GLM_FEATURES.has(name);
  },

  /**
   * Add a sort field to the sort menu and Settings → Default Sort. compare(a, b)
   * returns a number like Array.prototype.sort's; ties are sorted by name.
   * The user can reverse it (compare negated). defaultDirection ('asc' or
   * 'desc', default 'asc') says which way compare's own order runs: shown as
   * the ↑/↓ arrow.
   * @param {{ id: string, label: string, compare: (a: object, b: object) => number, defaultDirection?: 'asc' | 'desc' }} option
   * @returns {() => void} unregister
   */
  registerSortOption({ id, label, compare, defaultDirection = 'asc' } = {}) {
    const owner = glmOwner('Sort option', id);
    glmFunction(compare, 'compare');
    if (defaultDirection !== 'asc' && defaultDirection !== 'desc') throw new Error('defaultDirection must be "asc" or "desc"');
    return sortOptions.add({
      id,
      owner,
      label: glmText(label, 40, 'label'),
      defaultDirection,
      compare: (a, b) => compare(glmViewFor(a), glmViewFor(b)),
    });
  },

  /**
   * Add a filter to the filter bar, combined with the genre and folder filters.
   * type 'select' (default): options is an array of { value, label } (or strings),
   * or a function (games) => that array, run whenever the filter bar refreshes;
   * test(game, value) runs for the chosen value (never for "all").
   * type 'toggle': a button; test(game, true) runs while it's on.
   * @returns {() => void} unregister
   */
  registerFilter({ id, label, type = 'select', options, allLabel, title, test } = {}) {
    const owner = glmOwner('Filter', id);
    if (type !== 'select' && type !== 'toggle') throw new Error('type must be "select" or "toggle"');
    glmFunction(test, 'test');
    const entry = {
      id,
      owner,
      type,
      label: glmText(label, 40, 'label'),
      title: typeof title === 'string' ? title.slice(0, 200) : undefined,
      test: (game, value) => test(glmViewFor(game), value),
    };
    if (type === 'select') {
      const all = typeof allLabel === 'string' && allLabel.trim() ? allLabel.trim().slice(0, 80) : 'All';
      if (typeof options === 'function') {
        entry.options = games => glmFilterOptions(options(games.map(glmViewFor)), all);
      } else {
        const fixed = glmFilterOptions(options, all); // throws now if it isn't an array
        entry.options = () => fixed;
      }
    }
    return libraryFilters.add(entry);
  },

  /**
   * Add a small badge to grid tiles and list rows. render(game) returns text,
   * { text, title?, tone? } (tone: 'accent', 'info', 'success', 'warning',
   * 'danger' or 'muted'), or nothing for no badge. Text, not HTML; at most 24
   * characters shown. Runs for every tile on every render: keep it cheap.
   * @returns {() => void} unregister
   */
  registerTileBadge({ id, render } = {}) {
    const owner = glmOwner('Tile badge', id);
    glmFunction(render, 'render');
    return tileBadges.add({ id, owner, render: game => render(glmViewFor(game)) });
  },

  /**
   * Add a button to the toolbar beside the layout and sort buttons. icon is a
   * short text (a symbol or emoji, at most 4 characters); title is its tooltip.
   * isActive() (optional) shows it pressed; it's checked after each click and
   * glm.refreshLibrary().
   * @returns {() => void} unregister
   */
  registerToolbarButton({ id, title, icon, onClick, isActive } = {}) {
    const owner = glmOwner('Toolbar button', id);
    glmFunction(onClick, 'onClick');
    glmFunction(isActive, 'isActive', true);
    return toolbarButtons.add({
      id,
      owner,
      title: glmText(title, 100, 'title'),
      icon: Array.from(glmText(icon, 16, 'icon')).slice(0, 4).join(''),
      onClick: event => onClick(event),
      isActive,
    });
  },

  /**
   * Add an item to the menu shown when a tile or list row is right-clicked,
   * after the app's own items. label is a string or (game) => string; the item
   * is shown only when when(game) (optional) is truthy. cover: true also shows it
   * beside "Change cover…" in the game panel's More menu.
   * @returns {() => void} unregister
   */
  registerGameMenuItem({ id, label, when, onClick, includeUninstalled = false, cover = false } = {}) {
    const owner = glmOwner('Game menu item', id);
    glmFunction(onClick, 'onClick');
    glmFunction(when, 'when', true);
    const entry = {
      id,
      owner,
      cover: cover === true,
      label: typeof label === 'function' ? game => label(glmViewFor(game)) : glmText(label, 60, 'label'),
      onClick: game => onClick(glmGameView(game)),
    };
    // Games that aren't installed get the item only with includeUninstalled: true.
    const forGame = game => game.installed !== false || includeUninstalled === true;
    entry.when = when ? game => forGame(game) && when(glmViewFor(game)) : forGame;
    return gameMenuItems.add(entry);
  },

  /**
   * cb() after the games change: a scan, a name or genres edited, suggestions,
   * play time, favorites, hidden games or collections. Called once per batch of
   * changes. Returns an unsubscribe function.
   */
  onGamesChanged(cb) {
    glmFunction(cb, 'onGamesChanged callback');
    extGamesChangedListeners.add(cb);
    return () => extGamesChangedListeners.delete(cb);
  },

  /** Re-render the library (tiles, filters, toolbar buttons) on the next frame, e.g. after your data changed. */
  refreshLibrary() {
    scheduleLibraryRefresh();
  },

  /** The user's collections: frozen [{ id, name, gameIds }]. */
  getCollections() {
    return Object.freeze(collections.map(c => Object.freeze({ id: c.id, name: c.name, gameIds: Object.freeze([...c.gameIds]) })));
  },
});

// ===================================
// Loading extension scripts and styles
// ===================================

/** Add an extension's styles and script to the page (once). They're served by the main process as glm-ext://. */
function loadExtensionAssets(ext) {
  if (!ext.active || extLoadedAssets.has(ext.id)) return;
  if (!ext.renderer && !ext.styles) return;
  extLoadedAssets.add(ext.id);
  if (ext.styles) {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = ext.styles;
    link.dataset.extension = ext.id;
    document.head.appendChild(link);
  }
  if (ext.renderer) {
    const script = document.createElement('script');
    script.src = ext.renderer;
    script.async = false;
    script.dataset.extension = ext.id;
    script.addEventListener('error', () => extLog(ext.id, `could not load ${ext.renderer}`));
    document.body.appendChild(script);
  }
}

/** Some extension UI can't be taken out of a running page cleanly, so reload and come back to Settings. */
function reloadForExtensions() {
  try { sessionStorage.setItem(EXT_REOPEN_KEY, '1'); } catch { /* ignore */ }
  window.api.ext.reloadWindow();
}

// ===================================
// Settings → Extensions
// ===================================

function extensionRowHTML(ext) {
  const source = ext.source === 'bundled'
    ? 'Bundled'
    : ext.shadowsBundled ? 'Installed · replaces the bundled copy' : 'Installed';
  return `
    <div class="ext-row${ext.error ? ' has-error' : ''}" data-ext-id="${escapeHtml(ext.id)}">
      <div class="ext-info">
        <div class="ext-title">
          <span class="ext-name">${escapeHtml(ext.name)}</span>
          ${ext.version ? `<span class="ext-version">${escapeHtml(ext.version)}</span>` : ''}
          <span class="ext-source">${escapeHtml(source)}</span>
        </div>
        ${ext.description ? `<p class="ext-description">${escapeHtml(ext.description)}</p>` : ''}
        ${ext.error ? `<p class="ext-error">${escapeHtml(ext.error)}</p>` : ''}
        ${ext.source === 'installed' ? '<button class="link-btn ext-remove" type="button" data-ext-remove>Remove</button>' : ''}
      </div>
      <label class="ext-switch" data-save-now title="${ext.enabled ? 'Turn off' : 'Turn on'}">
        <input type="checkbox" data-ext-toggle${ext.enabled ? ' checked' : ''} aria-label="${escapeHtml(ext.name)}">
        <span class="ext-switch-track"></span>
      </label>
      <details class="ext-settings" hidden${extOpenSettings.has(ext.id) ? ' open' : ''}>
        <summary>Settings</summary>
        <div class="ext-settings-mount"></div>
      </details>
    </div>`;
}

// Which extensions' settings are expanded on the Extensions page (remembered).
const EXT_OPEN_SETTINGS_KEY = 'extSettingsOpen';
const extOpenSettings = new Set((() => {
  try {
    const saved = JSON.parse(localStorage.getItem(EXT_OPEN_SETTINGS_KEY) || '[]');
    return Array.isArray(saved) ? saved.filter(id => typeof id === 'string') : [];
  } catch {
    return [];
  }
})());

function setupExtensionSettingsToggles() {
  document.getElementById('extensionList')?.addEventListener('toggle', (e) => {
    if (!e.target.matches || !e.target.matches('details.ext-settings')) return;
    const id = e.target.closest('.ext-row')?.dataset.extId;
    if (!id) return;
    if (e.target.open) extOpenSettings.add(id);
    else extOpenSettings.delete(id);
    localStorage.setItem(EXT_OPEN_SETTINGS_KEY, JSON.stringify([...extOpenSettings]));
  }, true);
}

function renderExtensionList() {
  const box = document.getElementById('extensionList');
  if (!box) return;
  // Keep the settings sections (they're moved into the new rows below, not rebuilt).
  for (const section of extSettingsSections.values()) section.el?.remove();
  box.innerHTML = extList.length
    ? extList.map(extensionRowHTML).join('')
    : '<p class="setting-hint">No extensions found.</p>';
  placeExtSettingsSections();
  const count = document.getElementById('extTabCount');
  if (count) {
    const on = extList.filter(e => e.enabled).length;
    count.textContent = on > 0 ? String(on) : '';
  }
}

async function refreshExtensionList() {
  try {
    extList = await window.api.ext.list();
  } catch (err) {
    console.error('Error listing extensions:', err);
  }
  renderExtensionList();
  return extList;
}

async function setExtensionEnabled(id, on) {
  // Turning one off can reload the window.
  if (!on && !await settingsDraft.leave()) {
    renderExtensionList();
    return;
  }
  const before = extList.find(e => e.id === id);
  let result;
  try {
    result = await window.api.ext.setEnabled(id, on);
  } catch (err) {
    result = { success: false, error: err.message };
  }
  if (result.extensions) extList = result.extensions;
  if (!result.success) {
    renderExtensionList();
    showNotification(result.error || 'Could not change the extension', 'error');
    return;
  }
  const name = before ? before.name : id;
  if (on) {
    const ext = extList.find(e => e.id === id);
    if (ext) loadExtensionAssets(ext);
    renderExtensionList();
    showNotification(`${name} turned on`, 'success');
  } else if (extLoadedAssets.has(id)) {
    reloadForExtensions();
  } else {
    renderExtensionList();
    showNotification(`${name} turned off`, 'success');
  }
}

async function installExtension() {
  if (!await settingsDraft.leave()) return;
  let result;
  try {
    result = await window.api.ext.install();
  } catch (err) {
    result = { success: false, error: err.message };
  }
  if (result.canceled) return;
  if (result.extensions) extList = result.extensions;
  if (!result.success) {
    renderExtensionList();
    showNotification(result.error || 'Could not install the extension', 'error');
    return;
  }
  if (result.wasActive && extLoadedAssets.has(result.id)) {
    reloadForExtensions(); // running code was replaced
    return;
  }
  renderExtensionList();
  const ext = extList.find(e => e.id === result.id);
  if (ext && ext.active) loadExtensionAssets(ext);
  showNotification(ext && ext.enabled ? `Updated ${result.name}` : `Installed ${result.name}. Turn it on below.`, 'success');
}

async function removeExtension(id) {
  const ext = extList.find(e => e.id === id);
  if (!ext || !await settingsDraft.leave()) return;
  if (!window.confirm(`Remove ${ext.name}? Its folder is deleted; its saved settings are kept.`)) return;
  let result;
  try {
    result = await window.api.ext.remove(id);
  } catch (err) {
    result = { success: false, error: err.message };
  }
  if (result.extensions) extList = result.extensions;
  if (!result.success) {
    renderExtensionList();
    showNotification(result.error || 'Could not remove the extension', 'error');
    return;
  }
  if (extLoadedAssets.has(id)) {
    reloadForExtensions();
    return;
  }
  renderExtensionList();
  showNotification(`Removed ${ext.name}`, 'success');
}

function setupExtensionSettings() {
  const box = document.getElementById('extensionList');
  box.addEventListener('change', (e) => {
    if (!e.target.matches('[data-ext-toggle]')) return;
    const row = e.target.closest('[data-ext-id]');
    e.target.disabled = true;
    setExtensionEnabled(row.dataset.extId, e.target.checked);
  });
  box.addEventListener('click', (e) => {
    if (!e.target.closest('[data-ext-remove]')) return;
    removeExtension(e.target.closest('[data-ext-id]').dataset.extId);
  });
  document.getElementById('extInstallBtn').addEventListener('click', installExtension);
  document.getElementById('extOpenFolderBtn').addEventListener('click', async () => {
    try {
      const result = await window.api.ext.openFolder();
      if (!result.success) showNotification(result.error || 'Could not open the extensions folder', 'error');
    } catch (err) {
      showNotification('Could not open the extensions folder', 'error');
    }
  });
}

document.addEventListener('DOMContentLoaded', async () => {
  setupExtensionDetailEvents();
  setupExtensionGenreActionEvents();
  setupExtensionLaunchActionEvents();
  setupExtensionSettings();
  setupExtensionSettingsToggles();

  await refreshExtensionList();
  for (const ext of extList) loadExtensionAssets(ext);

  let reopen = false;
  try {
    reopen = sessionStorage.getItem(EXT_REOPEN_KEY) === '1';
    sessionStorage.removeItem(EXT_REOPEN_KEY);
  } catch { /* ignore */ }
  if (reopen) {
    openSettings('extensions');
  }
});
