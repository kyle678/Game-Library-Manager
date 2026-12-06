// ===================================
// Performance Mode, main side.
//
// Before a game starts from the app it switches Windows to a high-performance
// power plan (Ultimate Performance if this PC has it, else High Performance,
// or the plan picked in Settings), and switches back once the last such game
// is over, whatever the outcome. It can also ask programs the user listed to
// close before the game starts. Per game it can be turned off.
//
// The plan to go back to is saved before switching, so if the app is closed
// or crashes mid-game, the next start puts it back once no boosted game is
// still running. Turning the extension off puts it back right away.
//
// Storage:
//   settings: { target: 'auto' | <plan guid>, programs: ['name.exe', ...] }
//   enabled:  [game ids with performance mode on] (off for every game until turned on;
//             1.1 kept the opposite list, 'skipped', which is no longer read)
//   state:    { previous: { guid, name }, switchedTo, games: { id: { at, seen } } }
//             only while this extension has the plan switched.
// ===================================
const path = require('path');
const powercfg = require('./powercfg');

const MAX_PROGRAMS = 30;
const EXE_NAME = /^[\w .()-]{1,60}\.exe$/i;
// Never closed, even if listed: Windows itself, Steam, and this app.
const PROTECTED = new Set([
  'explorer.exe', 'svchost.exe', 'csrss.exe', 'winlogon.exe', 'wininit.exe', 'lsass.exe', 'services.exe',
  'smss.exe', 'dwm.exe', 'sihost.exe', 'ctfmon.exe', 'fontdrvhost.exe', 'conhost.exe', 'taskhostw.exe',
  'runtimebroker.exe', 'searchhost.exe', 'startmenuexperiencehost.exe', 'shellexperiencehost.exe',
  'audiodg.exe', 'spoolsv.exe', 'system', 'registry',
  'steam.exe', 'steamwebhelper.exe', 'steamservice.exe', 'gameoverlayui.exe',
  'electron.exe', 'game library manager.exe', path.basename(process.execPath).toLowerCase(),
]);
// A launch the play time tracker never reported on (the game left the library
// while it ran, say) is let go once the game hasn't been seen running for this long.
const STALE_MS = 20 * 60 * 1000;
const PRUNE_EVERY_MS = 5 * 60 * 1000;
const CLOSE_WAIT_MS = 5000;

let ctx = null;
let queue = Promise.resolve(); // switching runs one step at a time
let pruneTimer = null;

// -----------------------------------------------------------------
// Settings
// -----------------------------------------------------------------

function readSettings() {
  const saved = ctx.storage.get('settings', {});
  const s = saved && typeof saved === 'object' ? saved : {};
  return {
    target: typeof s.target === 'string' && (s.target === 'auto' || /^[0-9a-f-]{36}$/.test(s.target)) ? s.target : 'auto',
    programs: Array.isArray(s.programs) ? checkPrograms(s.programs).valid : [],
  };
}

/** Sort a list of program names into the ones that may be closed and the ones that can't, with why. */
function checkPrograms(names) {
  const valid = [];
  const invalid = [];
  for (const raw of Array.isArray(names) ? names : []) {
    if (typeof raw !== 'string') continue;
    const name = raw.trim();
    if (!name) continue;
    const lower = name.toLowerCase();
    if (!EXE_NAME.test(name)) invalid.push({ name, reason: 'not a program file name (like discord.exe)' });
    else if (PROTECTED.has(lower)) invalid.push({ name, reason: 'Windows, Steam or this app needs it' });
    else if (valid.includes(lower)) continue;
    else if (valid.length >= MAX_PROGRAMS) invalid.push({ name, reason: `at most ${MAX_PROGRAMS} programs` });
    else valid.push(lower);
  }
  return { valid, invalid };
}

function enabledSet() {
  const list = ctx.storage.get('enabled', []);
  return new Set(Array.isArray(list) ? list.filter(id => typeof id === 'string') : []);
}

function isOn(gameId) {
  return enabledSet().has(gameId);
}

// -----------------------------------------------------------------
// Switch state
// -----------------------------------------------------------------

function readState() {
  const s = ctx.storage.get('state', null);
  if (!s || typeof s !== 'object' || !s.previous || typeof s.previous.guid !== 'string' || typeof s.switchedTo !== 'string') return null;
  if (!s.games || typeof s.games !== 'object') s.games = {};
  return s;
}

function saveState(state) {
  if (state) ctx.storage.set('state', state);
  else ctx.storage.delete('state');
  changed();
}

function changed() {
  if (ctx) ctx.ipc.send('changed', null);
}

/** Run `fn` after every earlier switching step, so launches and exits never interleave. */
function serial(fn) {
  const next = queue.then(fn);
  queue = next.catch(() => {});
  return next;
}

/**
 * Put the saved plan back, unless the user picked another plan since we
 * switched (then theirs stays). Clears the saved state; keeps it only if
 * switching back failed and the plan still exists, so the next start retries.
 */
async function restore(state, why) {
  try {
    const active = await powercfg.getActive();
    if (active.guid === state.switchedTo) {
      await powercfg.setActive(state.previous.guid);
      ctx.log.info(`Power plan back to ${state.previous.name} (${why})`);
    } else {
      ctx.log.info(`Power plan was changed to ${active.name} meanwhile; leaving it (${why})`);
    }
    saveState(null);
  } catch (err) {
    ctx.log.error('Could not switch the power plan back:', err.message);
    let exists = true;
    try {
      exists = (await powercfg.list()).some(p => p.guid === state.previous.guid);
    } catch {
      // can't tell; keep it and try again next time
    }
    saveState(exists ? { ...state, games: {} } : null);
    ctx.notify(`Performance Mode could not switch the power plan back to ${state.previous.name}. Pick it in Windows' power settings.`, 'error');
  }
}

async function boost(game) {
  const state = readState();
  if (state) {
    state.games[game.id] = { at: Date.now(), seen: 0 };
    saveState(state);
    return;
  }
  const plans = await powercfg.list();
  const target = powercfg.pickTarget(plans, readSettings().target);
  if (!target) {
    ctx.log.warn('No high-performance power plan on this PC; not switching');
    return;
  }
  const active = await powercfg.getActive();
  if (active.guid === target.guid) return; // already on it: nothing to put back later
  // Saved first, so a crash right after switching still knows what to put back.
  saveState({ previous: active, switchedTo: target.guid, games: { [game.id]: { at: Date.now(), seen: 0 } } });
  try {
    await powercfg.setActive(target.guid);
    ctx.log.info(`Power plan ${active.name} -> ${target.name} for ${game.name}`);
  } catch (err) {
    saveState(null);
    throw err;
  }
}

async function release(gameId, why) {
  const state = readState();
  if (!state || !state.games[gameId]) return;
  delete state.games[gameId];
  if (Object.keys(state.games).length > 0) saveState(state);
  else await restore(state, why);
}

/**
 * Let go of launches that are over without an after-exit call (or before
 * this run of the app), and put the plan back if none is left.
 */
async function prune({ atStart = false } = {}) {
  const state = readState();
  if (!state) return;
  const playing = new Set(ctx.games.playing());
  const now = Date.now();
  let dirty = false;
  for (const [id, entry] of Object.entries(state.games)) {
    if (playing.has(id)) {
      state.games[id] = { ...entry, seen: now };
      dirty = true;
    } else if (atStart || now - Math.max(entry.at || 0, entry.seen || 0) > STALE_MS) {
      // At start nothing is waiting to launch: a game not running is over.
      delete state.games[id];
      dirty = true;
    }
  }
  if (Object.keys(state.games).length === 0) await restore(state, atStart ? 'the game ended while the app was closed' : 'the game is no longer running');
  else if (dirty) saveState(state);
}

// -----------------------------------------------------------------
// Closing programs
// -----------------------------------------------------------------

async function closePrograms(game) {
  const own = game.launchWith && game.launchWith !== 'steam' ? path.basename(game.launchWith).toLowerCase() : '';
  const names = readSettings().programs.filter(name => name !== own && !PROTECTED.has(name));
  if (names.length === 0) return;
  let timer;
  const results = await Promise.race([
    Promise.all(names.map(name => powercfg.closeProgram(name).then(ok => ok && name))),
    new Promise((resolve) => { timer = setTimeout(() => resolve([]), CLOSE_WAIT_MS); }),
  ]);
  clearTimeout(timer);
  const closed = results.filter(Boolean);
  if (closed.length > 0) {
    ctx.log.info('Asked to close:', closed.join(', '));
    ctx.notify(`Asked ${closed.length === 1 ? closed[0] : `${closed.length} programs`} to close`, 'info');
  }
}

// -----------------------------------------------------------------
// Settings page
// -----------------------------------------------------------------

async function info() {
  const settings = readSettings();
  const state = readState();
  let plans = [];
  let active = null;
  let error = null;
  try {
    plans = await powercfg.list();
    active = await powercfg.getActive();
  } catch (err) {
    error = `Could not read the power plans: ${err.message}`;
  }
  const target = powercfg.pickTarget(plans, settings.target);
  return {
    settings,
    plans,
    active,
    target,
    hasUltimate: plans.some(p => p.guid === powercfg.ULTIMATE),
    switched: state ? { previous: state.previous, games: Object.keys(state.games) } : null,
    enabled: [...enabledSet()],
    error,
  };
}

function activate(context) {
  ctx = context;

  ctx.onBeforeLaunch((game) => {
    if (!isOn(game.id)) return undefined;
    return Promise.all([
      closePrograms(game).catch(err => ctx.log.error('Closing programs failed:', err.message)),
      serial(() => boost(game)).catch((err) => {
        ctx.log.error('Could not switch the power plan:', err.message);
        ctx.notify('Performance Mode could not switch the power plan', 'error');
      }),
    ]);
  });

  ctx.onAfterExit(game => serial(() => release(game.id, `${game.name}: ${game.outcome}`)));

  ctx.on('playing-changed', () => { serial(() => prune()).catch(() => {}); });
  ctx.on('game-removed', ({ id }) => {
    const enabled = enabledSet();
    if (enabled.delete(id)) ctx.storage.set('enabled', [...enabled]);
  });
  pruneTimer = setInterval(() => { serial(() => prune()).catch(() => {}); }, PRUNE_EVERY_MS);
  if (pruneTimer.unref) pruneTimer.unref();

  // Left switched by an earlier run (closed or crashed mid-game)?
  serial(() => prune({ atStart: true })).catch(err => ctx.log.error('Startup check failed:', err.message));

  ctx.ipc.handle('get', () => info());
  ctx.ipc.handle('set-target', (choice) => {
    if (choice !== 'auto' && !(typeof choice === 'string' && /^[0-9a-f-]{36}$/i.test(choice))) throw new Error('Not a power plan');
    ctx.storage.set('settings', { ...readSettings(), target: choice.toLowerCase() });
    return info();
  });
  ctx.ipc.handle('check-programs', names => checkPrograms(names));
  ctx.ipc.handle('set-programs', (names) => {
    const { valid } = checkPrograms(names);
    ctx.storage.set('settings', { ...readSettings(), programs: valid });
    return info();
  });
  ctx.ipc.handle('set-game', (gameId, on) => {
    if (typeof gameId !== 'string' || !gameId) throw new Error('Needs a game id');
    const enabled = enabledSet();
    if (on) enabled.add(gameId);
    else enabled.delete(gameId);
    ctx.storage.set('enabled', [...enabled]);
    return [...enabled];
  });
  ctx.gameSettings.register({
    id: 'game',
    title: 'Performance Mode',
    fields: [{ key: 'on', label: 'Switch to the performance power plan while this game runs', type: 'boolean' }],
    get: gameId => ({ on: isOn(gameId) }),
    set(gameId, { on }) {
      const enabled = enabledSet();
      if (on) enabled.add(gameId);
      else enabled.delete(gameId);
      ctx.storage.set('enabled', [...enabled]);
      ctx.ipc.send('changed', null);
    },
  });
  ctx.ipc.handle('restore-now', () => serial(async () => {
    const state = readState();
    if (state) await restore(state, 'from Settings');
  }).then(() => info()));
}

/** Turned off (or the app is quitting): put the plan back now, waiting for it. */
function deactivate() {
  clearInterval(pruneTimer);
  pruneTimer = null;
  const state = ctx && readState();
  if (state) {
    try {
      const active = powercfg.getActiveSync();
      if (active.guid === state.switchedTo) powercfg.setActiveSync(state.previous.guid);
      ctx.storage.delete('state');
    } catch (err) {
      ctx.log.error('Could not switch the power plan back:', err.message); // the next start tries again
    }
  }
  ctx = null;
}

module.exports = { activate, deactivate, checkPrograms, PROTECTED };
