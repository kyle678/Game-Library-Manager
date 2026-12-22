// ===================================
// Overlay, main side.
//
// While a game started from the app runs, the helper (overlay-helper.cs) draws what's turned on:
// a resource monitor, a crosshair, the Discord voice channel (voice.js), or frame mode. It gets
// the settings as one line of text ("look") and again whenever something changes, so everything
// can be switched while the game runs. It ends by itself when the game closes.
//
// The monitor, crosshair and Discord have a switch in Settings and can differ per game. Frame
// mode is per launch: "Play in frame mode", or the app started with --with=overlay.
//
// Storage:
//   settings: see OPTIONS
//   games:    gameId -> { monitor, crosshair, discord }: only where a game differs from Settings
// Files in the data folder: the built helper, cover.img (the cover shown beside a framed game),
//   restore-*.txt (a game's own display setting, while it's switched to windowed), and voice.js's.
// ===================================
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { globalShortcut } = require('electron');
const helper = require('./helper');
const voice = require('./voice');

const ITEMS = ['monitor', 'crosshair', 'discord'];
const FIGURES = ['fps', 'low', 'frametime', 'cpu', 'gpu', 'temp', 'power', 'gpuclock', 'fan', 'vram', 'memory', 'network', 'clock'];
const figures = usual => ({ usual, ok: v => Array.isArray(v) && v.every(i => FIGURES.includes(i)) });
const BEFORE_FPS = 'cpu,gpu,temp,vram,memory'; // the resource monitor's usual figures up to 1.6.91

const oneOf = (values, usual) => ({ usual, ok: v => values.includes(v) });
const flag = usual => ({ usual, ok: v => typeof v === 'boolean' });
const color = usual => ({ usual, ok: v => /^#[0-9a-f]{6}$/i.test(v) });
const whole = (min, max, usual) => ({ usual, ok: v => Number.isInteger(v) && v >= min && v <= max });
const CONTROLS = ['volume', 'music', 'mic', 'shot'];
const shortcut = (usual = '') => ({ usual, ok: v => v === '' || isShortcut(v) });

const OPTIONS = {
  monitor: flag(true),
  monitorCorner: oneOf(['tl', 'tr', 'bl', 'br'], 'tl'),
  monitorLayout: oneOf(['list', 'line'], 'list'),
  monitorItems: figures(['fps', 'cpu', 'gpu', 'temp', 'vram', 'memory']),
  monitorSize: oneOf([80, 100, 125, 150, 200], 100),
  monitorBack: whole(0, 100, 50),
  monitorText: color('#ffffff'),
  monitorKey: shortcut('Ctrl+Shift+O'),

  crosshair: flag(false),
  crossStyle: oneOf(['cross', 'cross-dot', 'tee', 'dot', 'circle', 'circle-dot'], 'cross'),
  crossColor: color('#00ff66'),
  crossSize: whole(1, 60, 8),
  crossThick: whole(1, 12, 2),
  crossGap: whole(0, 40, 4),
  crossOutline: flag(true),
  crossOpacity: whole(20, 100, 100),
  crosshairKey: shortcut(),

  discord: flag(false),
  discordSide: oneOf(['left', 'right'], 'left'),
  discordNames: flag(true),
  discordKey: shortcut(),

  percent: oneOf([90, 92, 94, 95, 96, 97, 98], 96),
  strip: oneOf(['below', 'above'], 'below'),
  stripItems: figures(['fps', 'low', 'cpu', 'gpu', 'temp', 'power', 'vram', 'memory', 'network']),
  stripControls: { usual: CONTROLS, ok: v => Array.isArray(v) && v.every(i => CONTROLS.includes(i)) },
  inputs: flag(true),
  cover: flag(true),
  border: oneOf(['tint', 'black', 'color', 'fade'], 'tint'),
  color: color('#101820'),
  fadeBlur: whole(0, 100, 40),
  fadeLength: whole(25, 300, 100),
  fadeSpeed: whole(1, 10, 5),
  text: oneOf(['auto', 'color'], 'auto'),
  textColor: color('#ffffff'),
  frameKey: shortcut(),
};
const KEYS = { monitorKey: 'monitor', crosshairKey: 'crosshair', discordKey: 'discord', frameKey: 'frame' };

let ctx = null;
const asked = new Set();     // framed launches this extension started, until they begin
const framed = new Set();    // game ids to frame once they've started
const starting = new Set();  // game ids whose helper is about to start
const sessions = new Map();  // game id -> { child, frame, framed }: the helper drawing over it
const helpers = new Map();   // game id -> { child, exited }: also while one only waits to put the game's setting back
const closed = new Set();     // game ids whose window is gone, though the app may not have noticed yet
let registered = [];         // the shortcuts held now
let shortcutErrors = {};     // OPTIONS key -> why it isn't working

/** Ctrl, Alt or Shift with a key: a plain key would be taken away from the game. */
function isShortcut(text) {
  return typeof text === 'string' && /^((Ctrl|Alt|Shift)\+)+([A-Z0-9]|F\d{1,2}|Space|Up|Down|Left|Right|Insert|Delete|Home|End|PageUp|PageDown)$/.test(text);
}

// -----------------------------------------------------------------
// Settings
// -----------------------------------------------------------------

const readObject = (key) => {
  const value = ctx.storage.get(key, {});
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
};

function settings() {
  const saved = readObject('settings');
  return Object.fromEntries(Object.entries(OPTIONS).map(([key, o]) => [key, o.ok(saved[key]) ? saved[key] : o.usual]));
}

/** Whether an item is on for a game. */
function isOn(item, gameId, s = settings()) {
  const own = (readObject('games')[gameId] || {})[item];
  return typeof own === 'boolean' ? own : s[item];
}

function setForGame(gameId, item, on) {
  if (typeof gameId !== 'string' || !ITEMS.includes(item)) return;
  const games = readObject('games');
  const own = { ...games[gameId] };
  if (on === settings()[item]) delete own[item]; // follows Settings again
  else own[item] = Boolean(on);
  if (Object.keys(own).length > 0) games[gameId] = own;
  else delete games[gameId];
  ctx.storage.set('games', games);
  refresh();
}

/** Keep the values that are allowed. */
function change(patch) {
  const next = settings();
  for (const [key, value] of Object.entries(patch && typeof patch === 'object' ? patch : {})) {
    if (Object.hasOwn(OPTIONS, key) && OPTIONS[key].ok(value)) next[key] = value;
  }
  ctx.storage.set('settings', next);
  refresh();
}

/** The settings panel over the game: "set key=value;...", or "item name=0|1" for just this game. */
function fromPanel(gameId, line) {
  const m = /^(set|item) (.+)$/.exec(line);
  if (!m) return false;
  const pairs = m[2].split(';').map(p => [p.slice(0, p.indexOf('=')), p.slice(p.indexOf('=') + 1)]);
  if (m[1] === 'item') for (const [key, text] of pairs) setForGame(gameId, key, text === '1');
  else change(Object.fromEntries(pairs.filter(([key]) => Object.hasOwn(OPTIONS, key)).map(([key, text]) => {
    const { usual } = OPTIONS[key];
    if (Array.isArray(usual)) return [key, text.split(',').filter(Boolean)];
    return [key, typeof usual === 'number' ? Number(text) : typeof usual === 'boolean' ? text === '1' : text];
  })));
  return true;
}

/** Everything the helper draws from, as one line. */
function lookFor(gameId, frame) {
  const s = settings();
  const border = s.border === 'color' ? s.color : s.border === 'black' ? '#000000' : s.border;
  const look = { ...s, border, borderColor: s.color, text: s.text === 'color' ? s.textColor : 'auto', frame };
  for (const item of ITEMS) look[item] = isOn(item, gameId, s);
  look.monitorHint = shortcutErrors.monitorKey ? '' : s.monitorKey; // shown under the monitor for a moment
  for (const key of ['color', 'textColor', ...Object.keys(KEYS)]) delete look[key];
  return Object.entries(look).map(([key, v]) => `${key}=${typeof v === 'boolean' ? Number(v) : v}`).join(';');
}

// -----------------------------------------------------------------
// The helper
// -----------------------------------------------------------------

const stateFile = gameId => path.join(ctx.ensureDataPath(), `restore-${crypto.createHash('sha1').update(gameId).digest('hex').slice(0, 10)}.txt`);
const nameOf = game => (game.customName || game.name).replace(/[\r\n]+/g, ' ');

function tell(gameId, line) {
  const session = sessions.get(gameId);
  if (session) session.child.stdin.write(`${line}\n`);
}

/** The cover as a file, since the helper is another program. */
async function coverFile(gameId) {
  try {
    const url = await ctx.games.image(gameId);
    const m = /^data:image\/[\w.+-]+;base64,(.+)$/s.exec(url || '');
    if (!m) return '-';
    const file = path.join(ctx.ensureDataPath(), 'cover.img');
    fs.writeFileSync(file, Buffer.from(m[1], 'base64'));
    return file;
  } catch (err) {
    ctx.log.warn('No cover for the frame:', err.message);
    return '-';
  }
}

function accent() {
  try {
    const { execFileSync } = require('child_process');
    const out = execFileSync('reg', ['query', 'HKCU\\Software\\GameLibraryManager', '/v', 'AccentColor'], { windowsHide: true, encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] });
    return (/#[0-9a-f]{6}/i.exec(out) || ['#7cc4ff'])[0];
  } catch {
    return '#7cc4ff'; // never picked a color
  }
}

/** Start drawing over a running game. */
async function begin(game, frame, programs) {
  if (sessions.has(game.id) || starting.has(game.id)) return;
  const current = ctx;
  starting.add(game.id);
  updateShortcuts(); // so the look knows whether they work
  try {
    const exe = await helper.build(ctx.ensureDataPath());
    const cover = await coverFile(game.id);
    if (ctx !== current) return; // turned off meanwhile
    let exited;
    const gone = new Promise((resolve) => { exited = resolve; });
    const session = { frame, framed: false };
    const over = () => {
      if (sessions.get(game.id) !== session) return;
      sessions.delete(game.id);
      if (ctx === current) changed();
    };
    session.child = helper.start(exe, ['run', stateFile(game.id), nameOf(game), game.path, lookFor(game.id, frame), accent(), cover, ...programs],
      (line) => {
        if (ctx === current && fromPanel(game.id, line)) return;
        current.log.info(`${nameOf(game)}: ${line}`);
        if (/^(FPS hidden|No screenshot)/.test(line)) return; // only for the log: the overlay says it
        if (line === 'ended') { closed.add(game.id); over(); return; } // the helper itself stays until the game's setting is put back
        session.framed = line === 'framed' || line === 'cropped';
        if (line === 'unframed') session.frame = false; // also with the strip's own ✕
        if (ctx === current) changed();
      },
      (err) => {
        if (err) current.log.error('Overlay helper:', err.message);
        over();
        if (helpers.get(game.id)?.child === session.child) helpers.delete(game.id);
        exited();
      });
    sessions.set(game.id, session);
    helpers.set(game.id, { child: session.child, exited: gone });
    tell(game.id, `voice ${voice.line()}`);
    changed();
  } catch (err) {
    if (ctx === current) {
      ctx.log.error(err.message);
      ctx.notify(`The overlay could not start: ${err.message}`, 'error');
    }
  } finally {
    starting.delete(game.id);
  }
}

const wantsAny = gameId => ITEMS.some(item => isOn(item, gameId));

/** Something changed: the running games get the new look, or a helper if they need one now. */
function refresh() {
  for (const id of ctx.games.playing()) {
    const session = sessions.get(id);
    if (session) tell(id, `look ${lookFor(id, session.frame)}`);
    else if (!closed.has(id) && wantsAny(id)) {
      const game = ctx.games.get(id);
      if (game) begin(game, false, ctx.games.programs(id));
    }
  }
  changed();
}

/** Tell the page, and keep Discord and the shortcuts only while a game needs them. */
function changed() {
  ctx.ipc.send('changed', null);
  voice.want([...sessions.keys()].some(id => isOn('discord', id)));
  updateShortcuts();
}

// -----------------------------------------------------------------
// Frame mode
// -----------------------------------------------------------------

function setFrame(gameId, on) {
  const session = sessions.get(gameId);
  if (session) {
    session.frame = on;
    tell(gameId, `look ${lookFor(gameId, on)}`);
  } else if (on) {
    const game = ctx.games.get(gameId);
    if (game) begin(game, true, ctx.games.programs(gameId));
  }
  changed();
}

/** Launch a game framed, or switch frame mode while it runs. */
async function playFramed(gameId) {
  if (ctx.games.playing().includes(gameId)) {
    setFrame(gameId, !sessions.get(gameId)?.frame);
    return { success: true };
  }
  try {
    await helper.build(ctx.ensureDataPath()); // the first time takes a second or two
  } catch (err) {
    ctx.log.error(err.message);
    return { success: false, error: err.message };
  }
  asked.add(gameId);
  try {
    return await ctx.games.launch(gameId);
  } finally {
    asked.delete(gameId);
  }
}

/** A helper left from the last time the game ran (it lingers a few seconds) must not touch this launch. */
async function finishOld(gameId) {
  const old = helpers.get(gameId);
  if (!old) return;
  if (sessions.get(gameId)?.child === old.child) old.child.stdin.end('stop\n');
  let timer;
  await Promise.race([old.exited, new Promise((resolve) => { timer = setTimeout(resolve, 3000); })]);
  clearTimeout(timer);
}

async function beforeLaunch(game) {
  await finishOld(game.id);
  // 1.6.84 had frame mode as an extension of its own, and other programs may still ask for that.
  if (!asked.has(game.id) && ![ctx.id, 'frame-mode'].includes(game.requestedExtension)) return;
  const exe = await helper.build(ctx.ensureDataPath());
  framed.add(game.id);
  try {
    await helper.once(exe, ['prepare', stateFile(game.id), nameOf(game), game.path]);
  } catch (err) {
    ctx.log.warn('Could not prepare the game:', err.message); // it still plays, maybe cropped
  }
}

function onLaunched(game) {
  closed.delete(game.id);
  const frame = framed.delete(game.id);
  if (!frame && !wantsAny(game.id)) return;
  // A custom command (an emulator) runs a program outside the game's folder.
  begin(game, frame, game.launched && game.launched.kind === 'custom' && game.launched.program ? [game.launched.program] : []);
}

async function restoreLeftover() {
  // The app or the PC went down while a game was switched to windowed.
  const { log } = ctx;
  const dir = ctx.ensureDataPath();
  const files = [dir, path.join(dir, '..', 'frame-mode')].filter(d => fs.existsSync(d))
    .flatMap(d => fs.readdirSync(d).filter(name => /^restore-\w+\.txt$/.test(name)).map(name => path.join(d, name)));
  if (files.length === 0) return;
  const exe = await helper.build(dir);
  for (const file of files) {
    helper.start(exe, ['restore', file], () => {}, err => err && log.error('Overlay helper:', err.message));
  }
}

// -----------------------------------------------------------------
// Shortcuts: held only while a game started from the app is running
// -----------------------------------------------------------------

function updateShortcuts() {
  const s = settings();
  const wanted = ctx.games.playing().length > 0 ? Object.keys(KEYS).filter(key => s[key]) : [];
  const now = wanted.map(key => `${key}:${s[key]}`);
  if (now.join() === registered.map(r => `${r.key}:${r.keys}`).join()) return;
  dropShortcuts();
  for (const key of wanted) {
    const keys = s[key];
    let ok = false;
    try {
      ok = !registered.some(r => r.keys === keys) && globalShortcut.register(keys, () => pressed(KEYS[key]));
    } catch { /* not a shortcut Electron knows */ }
    if (ok) registered.push({ key, keys });
    else shortcutErrors[key] = `${keys} is already used`;
  }
}

function dropShortcuts() {
  for (const { keys } of registered) globalShortcut.unregister(keys);
  registered = [];
  shortcutErrors = {};
}

function pressed(item) {
  const id = [...sessions.keys()].pop() || [...ctx.games.playing()].pop();
  if (!id) return;
  if (item === 'frame') setFrame(id, !sessions.get(id)?.frame);
  else setForGame(id, item, !isOn(item, id));
}

// -----------------------------------------------------------------

/** 1.6.84's frame mode extension kept its settings under its own name. */
function takeOverFrameMode() {
  const old = ctx.storage.get('ext:frame-mode', null);
  if (!old) return;
  if (!ctx.storage.get('settings', null) && old.settings) ctx.storage.set('settings', old.settings);
  ctx.storage.delete('ext:frame-mode');
}

/** Someone who never picked figures gets FPS with them, once. */
function addFps() {
  if (ctx.storage.get('fpsAdded', false)) return;
  const saved = readObject('settings');
  if (Array.isArray(saved.monitorItems) && saved.monitorItems.join() === BEFORE_FPS) ctx.storage.set('settings', { ...saved, monitorItems: OPTIONS.monitorItems.usual });
  ctx.storage.set('fpsAdded', true);
}

/** The resource monitor had no shortcut to hide it unless one was picked. */
function addHideKey() {
  if (ctx.storage.get('hideKeyAdded', false)) return;
  const saved = readObject('settings');
  if (saved.monitorKey === '') ctx.storage.set('settings', { ...saved, monitorKey: OPTIONS.monitorKey.usual });
  ctx.storage.set('hideKeyAdded', true);
}

function state() {
  return {
    settings: settings(),
    games: readObject('games'),
    framed: [...sessions].filter(([, session]) => session.frame).map(([id]) => id),
    shortcutErrors,
    voice: voice.status(),
  };
}

function activate(context) {
  ctx = context;
  takeOverFrameMode();
  addFps();
  addHideKey();
  voice.activate(ctx, {
    onPeople: (line) => { for (const id of sessions.keys()) tell(id, `voice ${line}`); },
    onStatus: () => ctx && ctx.ipc.send('changed', null),
  });
  ctx.onBeforeLaunch(beforeLaunch);
  ctx.on('game-launched', onLaunched);
  ctx.on('playing-changed', () => {
    const playing = ctx.games.playing();
    for (const id of closed) if (!playing.includes(id)) closed.delete(id);
    updateShortcuts();
  });
  ctx.onAfterExit((game) => {
    if (game.outcome !== 'launch-failed' || !framed.delete(game.id)) return undefined;
    return restoreLeftover();
  });
  ctx.ipc.handle('get', state);
  ctx.ipc.handle('set', (patch) => { change(patch); return state(); });
  ctx.ipc.handle('set-game', (gameId, item, on) => { setForGame(gameId, item, on); return state(); });
  ctx.ipc.handle('play-framed', playFramed);
  ctx.ipc.handle('discord-connect', (id, secret) => voice.connectAccount(id, secret));
  ctx.ipc.handle('discord-forget', () => voice.forget());
  ctx.ipc.handle('discord-portal', () => voice.openPortal());
  const { log } = ctx;
  helper.build(ctx.ensureDataPath()).then(restoreLeftover).then(() => ctx && refresh()).catch(err => log.error(err.message));
}

function deactivate() {
  dropShortcuts();
  voice.deactivate();
  // Each helper gives a framed game its own window back, puts its setting back once it closes, and exits.
  for (const { child } of sessions.values()) child.stdin.end('stop\n');
  for (const set of [sessions, helpers, asked, framed, starting, closed]) set.clear();
  ctx = null;
}

module.exports = { activate, deactivate };
