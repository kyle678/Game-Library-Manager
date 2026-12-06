/**
 * NVIDIA Frame Generation & Upscaling extension, main process side.
 *
 * A launcher can't add DLSS to a game. What it can do is change the NVIDIA
 * driver profile ("DRS") settings for the game's exe, the same settings NVIDIA
 * Profile Inspector and the NVIDIA App change: the DLSS Frame Generation and
 * Super Resolution overrides, and a frame rate limit (see
 * drs.js for the setting ids and where they come from). The driver reads them
 * when the game starts.
 *
 * Only the profile that applies to the game's own exe is changed, never the
 * global profile. Before the first change to a game, the values its profile had
 * are saved; unticking the game (or setting a choice back to "Game decides")
 * puts exactly those back, and a profile this extension created is deleted.
 * Turning the extension off does the same for every game (the choices stay
 * saved), and turning it on again writes every ticked game's choices again.
 * Quitting the app leaves the profiles as they are.
 *
 * Saved in the extension's storage:
 *   'settings':  { shortcut, overlay }
 *   'games':     gameId -> { enabled, applyOnLaunch, exe, choices }
 *   'originals': gameId -> { exe, created, profileName, values: { [settingId]: { userSet, value? } } }
 *                (for drs.TRACKED_IDS: the settings it writes and their companions)
 *
 * Uses the extension context (ctx) plus Electron's main-process modules for the
 * in-game overlay (overlay-window.js); see extensions/README.md.
 */
const path = require('path');
const drs = require('./drs');
const { OverlayWindow } = require('./overlay-window');

const DEFAULT_SHORTCUT = 'Alt+Shift+G';

let ctx = null;
let client = null;
let overlay = null;
let gpuStatus = null;       // { driver, branch, gpus } or { error }
let queue = Promise.resolve(); // driver writes run one at a time
let quitting = false;       // the app is quitting: leave the profiles as they are
let reapplied = false;      // saved choices written since activation
let stopping = false;       // deactivate() has started: write nothing new

// ---------------------------------------------------------------------------
// Saved data
// ---------------------------------------------------------------------------

function settings() {
  const s = ctx.storage.get('settings', {}) || {};
  return {
    shortcut: typeof s.shortcut === 'string' && s.shortcut.trim() ? s.shortcut.trim() : DEFAULT_SHORTCUT,
    overlay: s.overlay !== false,
  };
}

function allGameSettings() {
  const saved = ctx.storage.get('games', {});
  return saved && typeof saved === 'object' ? saved : {};
}

function originals() {
  const saved = ctx.storage.get('originals', {});
  return saved && typeof saved === 'object' ? saved : {};
}

function saveOriginal(gameId, value) {
  const all = originals();
  if (value) all[gameId] = value;
  else delete all[gameId];
  ctx.storage.set('originals', all);
}

/** Exe files the game's profile can be chosen for (only the game's own executables). */
function exeOptions(game) {
  return Array.isArray(game.executables) ? game.executables.filter(e => /\.exe$/i.test(e)) : [];
}

function defaultExe(game) {
  const options = exeOptions(game);
  if (game.launchTarget && options.includes(game.launchTarget)) return game.launchTarget;
  return options[0] || null;
}

/** A game's setting, complete and valid. */
function gameSetting(game) {
  const s = allGameSettings()[game.id] || {};
  const options = exeOptions(game);
  return {
    enabled: s.enabled === true,
    applyOnLaunch: s.applyOnLaunch !== false,
    exe: typeof s.exe === 'string' && options.includes(s.exe) ? s.exe : defaultExe(game),
    choices: drs.normalizeChoices(s.choices),
  };
}

function saveGameSetting(gameId, setting) {
  const all = allGameSettings();
  all[gameId] = setting;
  ctx.storage.set('games', all);
}

function displayName(game) {
  return game.customName || game.name || path.basename(game.path);
}

// ---------------------------------------------------------------------------
// Driver profile changes
// ---------------------------------------------------------------------------

/** Run driver work one job at a time, so two changes to one profile can't interleave. */
function serial(job) {
  const run = queue.then(job, job);
  queue = run.catch(() => {});
  return run;
}

/** Put back what the game's profile had before this extension changed it. */
async function restoreGame(gameId) {
  const orig = originals()[gameId];
  if (!orig) return;
  if (orig.created) {
    if (orig.profileName) await client.deleteProfile(orig.profileName);
  } else {
    const sets = {};
    const deletes = [];
    for (const id of drs.TRACKED_IDS) {
      const o = orig.values && orig.values[id];
      if (o && o.userSet) sets[id] = o.value;
      else deletes.push(id);
    }
    await client.write(orig.exe, orig.profileName || '', sets, deletes);
  }
  saveOriginal(gameId, null);
  ctx.log.info(`Restored the driver profile for ${gameId}`);
}

/**
 * Put back every game this extension has changed (when it's turned off). The
 * games' choices stay saved, so turning it on again writes them again.
 * Stops early, leaving the rest for next time, once `deadline` has passed.
 */
async function restoreAll(deadline) {
  const ids = Object.keys(originals());
  let restored = 0;
  for (const gameId of ids) {
    if (Date.now() > deadline) {
      ctx.log.warn(`Ran out of time: ${ids.length - restored} game profile(s) were not restored`);
      break;
    }
    try {
      await serial(() => restoreGame(gameId));
      restored++;
    } catch (err) {
      ctx.log.error(`Could not restore the driver profile for ${gameId}:`, err.message);
    }
  }
}

/**
 * Write the saved choices of every ticked game (when the extension is turned on
 * or the app starts), skipping games whose profile already matches.
 */
async function reapplyAll() {
  const all = allGameSettings();
  for (const gameId of Object.keys(all)) {
    if (!ctx || stopping) return; // being turned off
    const game = ctx.games.get(gameId);
    if (!game || !gameSetting(game).enabled) continue;
    try {
      const state = await gameState(gameId);
      if (!ctx || stopping) return;
      if (state && state.inSync !== false) continue; // matches, or nothing to write
      await serial(() => applyGame(gameId));
      if (ctx) ctx.ipc.send('game-changed', { id: gameId });
    } catch (err) {
      if (ctx) ctx.log.error(`Could not write driver settings for ${gameId}:`, err.message);
    }
  }
}

/**
 * Make the driver profile match the game's saved setting: write the chosen
 * values, and put the original value back for every setting left at
 * "Game decides". A game that is off gets everything put back.
 */
async function applyGame(gameId) {
  const game = ctx.games.get(gameId);
  if (!game) throw new Error('Unknown game');
  const setting = gameSetting(game);
  let orig = originals()[gameId] || null;

  if (orig && setting.exe !== orig.exe) {
    await restoreGame(gameId); // the game's profile is now for another exe
    orig = null;
  }
  const wanted = setting.enabled ? drs.settingsFor(setting.choices) : {};
  const changes = drs.MANAGED_IDS.filter(id => wanted[id] !== null && wanted[id] !== undefined);
  if (changes.length === 0) {
    await restoreGame(gameId);
    return;
  }
  if (!setting.exe) throw new Error('This game has no exe to set driver settings for');

  if (!orig) {
    // Save what's there before the first change.
    const current = await client.read(setting.exe);
    orig = {
      exe: setting.exe,
      created: !current.profile,
      profileName: current.profile ? current.profile.name : null,
      values: {},
    };
    for (const id of drs.TRACKED_IDS) {
      const s = current.settings[id];
      orig.values[id] = s && s.userSet ? { userSet: true, value: s.value } : { userSet: false };
    }
    saveOriginal(gameId, orig);
  }

  const sets = {};
  const deletes = [];
  for (const id of drs.MANAGED_IDS) {
    if (wanted[id] !== null && wanted[id] !== undefined) sets[id] = wanted[id];
  }
  for (const id of drs.idsToRestore(wanted)) {
    if (orig.values[id] && orig.values[id].userSet) sets[id] = orig.values[id].value;
    else deletes.push(id);
  }
  const result = await client.write(setting.exe, `${drs.PROFILE_PREFIX}${displayName(game)}`.slice(0, 200), sets, deletes);
  if (result.created || (orig.created && result.profile && orig.profileName !== result.profile.name)) {
    orig.created = true;
    orig.profileName = result.profile.name;
    saveOriginal(gameId, orig);
  }
}

/**
 * What the page and the overlay show for a game: its setting, the exe choices,
 * the profile the driver uses for it and whether that matches the setting.
 */
async function gameState(gameId) {
  const game = ctx.games.get(gameId);
  if (!game) return null;
  const setting = gameSetting(game);
  const orig = originals()[gameId] || null;
  const state = {
    id: game.id,
    name: displayName(game),
    setting,
    exeOptions: exeOptions(game),
    profile: null,
    createdProfile: Boolean(orig && orig.created),
    inSync: null,
    error: null,
  };
  if (!setting.exe) return state;
  try {
    const current = await client.read(setting.exe);
    state.profile = current.profile;
    const wanted = drs.settingsFor(setting.choices);
    if (setting.enabled && drs.MANAGED_IDS.some(id => wanted[id] !== null)) {
      state.inSync = drs.MANAGED_IDS.every(id => wanted[id] === null || (current.settings[id].present && current.settings[id].value === wanted[id]));
    }
  } catch (err) {
    state.error = err.message;
  }
  return state;
}

/** Save a change to a game's setting, write it to the driver, and return the new state. */
async function updateGame(gameId, patch) {
  const game = ctx.games.get(gameId);
  if (!game) throw new Error('Unknown game');
  const current = gameSetting(game);
  const p = patch && typeof patch === 'object' ? patch : {};
  const next = {
    enabled: typeof p.enabled === 'boolean' ? p.enabled : current.enabled,
    applyOnLaunch: typeof p.applyOnLaunch === 'boolean' ? p.applyOnLaunch : current.applyOnLaunch,
    exe: typeof p.exe === 'string' && exeOptions(game).includes(p.exe) ? p.exe : current.exe,
    choices: drs.normalizeChoices({ ...current.choices, ...(p.choices || {}) }),
  };
  saveGameSetting(gameId, next);
  let error = null;
  try {
    await serial(() => applyGame(gameId));
  } catch (err) {
    error = err.message;
    ctx.log.error(`Could not write driver settings for ${gameId}:`, err.message);
  }
  if (ctx) ctx.ipc.send('game-changed', { id: gameId });
  const state = await gameState(gameId);
  if (state && error) state.error = error;
  return state;
}

// ---------------------------------------------------------------------------
// Status, shortcut and overlay
// ---------------------------------------------------------------------------

async function loadGpuStatus(force = false) {
  if (gpuStatus && !force) return gpuStatus;
  try {
    gpuStatus = await client.status();
  } catch (err) {
    gpuStatus = { error: err.message };
  }
  return gpuStatus;
}

/** The launched game that's running and the overlay is for (the first one, if several). */
function overlayGameId() {
  const known = ctx.games.playing().filter(id => ctx.games.get(id));
  return known[0] || null;
}

function statusForPage() {
  const s = settings();
  return {
    ...s,
    defaultShortcut: DEFAULT_SHORTCUT,
    gpu: gpuStatus,
    playing: overlayGameId(),
    shortcutActive: overlay ? overlay.shortcutActive : false,
    shortcutError: overlay ? overlay.shortcutError : null,
  };
}

function sendStatus() {
  if (ctx) ctx.ipc.send('status', statusForPage());
}

/** The shortcut is registered only while a launched game is running and the overlay is on. */
function updateShortcut() {
  if (!overlay) return;
  const s = settings();
  const gameId = overlayGameId();
  overlay.setShortcut(s.overlay && gameId ? s.shortcut : null);
  if (!gameId) overlay.closeWindow();
  sendStatus();
}

// ---------------------------------------------------------------------------
// Activation
// ---------------------------------------------------------------------------

function activate(context) {
  ctx = context;
  client = new drs.DrsClient(path.join(ctx.ensureDataPath(), 'helper'), ctx.log);
  overlay = new OverlayWindow({
    dir: __dirname,
    log: ctx.log,
    getState: async () => {
      const gameId = overlayGameId();
      return {
        features: drs.FEATURES,
        shortcut: settings().shortcut,
        game: gameId ? await gameState(gameId) : null,
      };
    },
    update: async (patch) => {
      const gameId = overlayGameId();
      if (!gameId) throw new Error('No game launched from the library is running');
      return updateGame(gameId, patch);
    },
    onShortcutChanged: sendStatus,
    // The game's window, to give focus back to it when the overlay closes.
    // Not when the launcher itself had focus (its windows belong to this process).
    rememberFocus: async () => {
      const fg = await client.foregroundWindow();
      return fg.pid === process.pid ? null : { hwnd: fg.hwnd, rect: fg.rect };
    },
    activate: (hwnd) => client.activateWindow(hwnd),
  });

  ctx.ipc.handle('definitions', () => ({ features: drs.FEATURES, profilePrefix: drs.PROFILE_PREFIX }));
  ctx.ipc.handle('status', async (refresh) => {
    await loadGpuStatus(refresh === true);
    return statusForPage();
  });
  ctx.ipc.handle('set-settings', (patch) => {
    const current = settings();
    const p = patch && typeof patch === 'object' ? patch : {};
    const next = {
      shortcut: typeof p.shortcut === 'string' && p.shortcut.trim() ? p.shortcut.trim().slice(0, 60) : current.shortcut,
      overlay: typeof p.overlay === 'boolean' ? p.overlay : current.overlay,
    };
    if (!OverlayWindow.isValidAccelerator(next.shortcut)) throw new Error(`"${next.shortcut}" isn't a shortcut Electron understands`);
    ctx.storage.set('settings', next);
    updateShortcut();
    return statusForPage();
  });
  ctx.ipc.handle('game', (gameId) => (typeof gameId === 'string' ? gameState(gameId) : null));
  ctx.ipc.handle('set-game', (gameId, patch) => {
    if (typeof gameId !== 'string') throw new Error('Unknown game');
    return updateGame(gameId, patch);
  });
  // The same per-game choices for streaming clients' pre-launch panel (only these fields; the
  // app checks each value). The profile's exe and the overlay shortcut aren't offered.
  ctx.gameSettings.register({
    id: 'driver',
    title: 'NVIDIA driver settings',
    fields: [
      { key: 'enabled', label: 'Use these driver settings for this game', type: 'boolean' },
      ...drs.FEATURES.map(f => (f.number
        ? { key: f.key, label: f.label, type: 'number', min: f.number.min, max: f.number.max, step: 1, help: f.help }
        : { key: f.key, label: f.label, type: 'enum', options: f.options, help: f.help })),
      { key: 'applyOnLaunch', label: 'Write them again just before the game starts', type: 'boolean' },
    ],
    get(gameId) {
      const game = ctx.games.get(gameId);
      if (!game) return {};
      const s = gameSetting(game);
      return { enabled: s.enabled, applyOnLaunch: s.applyOnLaunch, ...s.choices };
    },
    async set(gameId, values) {
      const { enabled, applyOnLaunch, ...choices } = values;
      const state = await updateGame(gameId, { enabled, applyOnLaunch, choices });
      if (state && state.error) throw new Error(`Saved, but the driver profile wasn't written: ${state.error}`);
    },
  });

  // Write the profile before the exe starts: the driver reads it at start-up.
  ctx.onBeforeLaunch(async (game) => {
    const setting = gameSetting(game);
    if (!setting.enabled || !setting.applyOnLaunch) return;
    try {
      await serial(() => applyGame(game.id));
    } catch (err) {
      ctx.log.error(`Could not apply driver settings before launching ${game.id}:`, err.message);
    }
  });
  ctx.on('playing-changed', updateShortcut);
  ctx.on('games-scanned', () => {
    updateShortcut();
    // At app start the games aren't scanned yet when this runs: write the
    // saved choices after the first scan instead.
    if (!reapplied) startReapply();
  });
  // On quit the profiles stay as they are (the user's choices still apply to
  // games started without the launcher); only turning the extension off reverts them.
  ctx.on('app-quit', () => { quitting = true; });
  quitting = false;
  reapplied = false;
  stopping = false;
  if (ctx.games.list().length > 0) startReapply();
  updateShortcut();
}

function startReapply() {
  reapplied = true;
  reapplyAll().catch(err => { if (ctx) ctx.log.error('Could not write saved driver settings:', err.message); });
}

// The host waits 5 seconds for deactivate(); stop restoring a little before.
const RESTORE_BUDGET_MS = 4500;

async function deactivate() {
  stopping = true;
  if (overlay) overlay.destroy(); // unregisters the shortcut and closes the window
  overlay = null;
  if (client && ctx && !quitting) {
    // Turning the extension off puts every game's profile back as it was.
    await restoreAll(Date.now() + RESTORE_BUDGET_MS);
  }
  if (client) client.close();
  client = null;
  ctx = null;
}

module.exports = { activate, deactivate };
