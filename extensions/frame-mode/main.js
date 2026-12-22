// ===================================
// Frame Mode, main side.
//
// A framed launch (the game panel's or menu's "Play in frame mode", or the app started with
// --with=frame-mode) runs the helper (frame-helper.cs): "prepare" before the game starts, then
// "run", which frames the game's window and ends by itself when the game closes. See the
// helper for what it does; everything about windows is there.
//
// Storage:
//   settings: { percent: 90..98, strip: 'below' | 'above', inputs: true, cover: true, border: 'tint' | 'black' | 'color' | 'fade', color: '#rrggbb' }
// Files in the data folder: the built helper, cover.img (the cover shown beside the game) and
//   restore-*.txt (a game's own display setting, while it's switched to windowed).
// ===================================
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const helper = require('./helper');

const PERCENTS = [90, 92, 94, 95, 96, 97, 98];
const BORDERS = ['tint', 'black', 'color', 'fade'];

let ctx = null;
const asked = new Set();     // launches this extension started, until they begin
const framed = new Set();    // game ids to frame once they've started
const sessions = new Map();  // game id -> the helper framing it
const helpers = new Map();   // game id -> { child, exited }: also while one only waits to put the game's setting back

function settings() {
  const s = ctx.storage.get('settings', {}) || {};
  return {
    percent: PERCENTS.includes(s.percent) ? s.percent : 96,
    strip: s.strip === 'above' ? 'above' : 'below',
    inputs: s.inputs !== false,
    cover: s.cover !== false,
    border: BORDERS.includes(s.border) ? s.border : 'tint',
    color: /^#[0-9a-f]{6}$/i.test(s.color) ? s.color : '#101820',
  };
}

/** The strips' look, as the helper takes it. */
function look() {
  const { percent, strip, inputs, cover, border, color } = settings();
  return [percent, strip, inputs ? 1 : 0, cover ? 1 : 0, border === 'color' ? color : border === 'black' ? '#000000' : border].join(',');
}

const stateFile = gameId => path.join(ctx.ensureDataPath(), `restore-${crypto.createHash('sha1').update(gameId).digest('hex').slice(0, 10)}.txt`);
const nameOf = game => game.customName || game.name;

async function play(gameId) {
  if (sessions.has(gameId)) return { success: false, error: 'It is already in frame mode' };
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
  if (sessions.get(gameId) === old.child) leave(gameId);
  let timer;
  await Promise.race([old.exited, new Promise((resolve) => { timer = setTimeout(resolve, 3000); })]);
  clearTimeout(timer);
}

async function beforeLaunch(game) {
  await finishOld(game.id);
  if (!asked.has(game.id) && game.requestedExtension !== ctx.id) return;
  const exe = await helper.build(ctx.ensureDataPath());
  framed.add(game.id);
  try {
    await helper.once(exe, ['prepare', stateFile(game.id), nameOf(game), game.path]);
  } catch (err) {
    ctx.log.warn('Could not prepare the game:', err.message); // it still plays, maybe cropped
  }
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

async function onLaunched(game) {
  if (!framed.delete(game.id)) return;
  const current = ctx;
  const exe = await helper.build(ctx.ensureDataPath());
  const cover = await coverFile(game.id);
  if (ctx !== current) return; // turned off meanwhile
  // A custom command (an emulator) runs a program outside the game's folder.
  const programs = game.launched && game.launched.kind === 'custom' && game.launched.program ? [game.launched.program] : [];
  let exited;
  const gone = new Promise((resolve) => { exited = resolve; });
  const child = helper.start(exe, ['run', stateFile(game.id), nameOf(game), game.path, look(), accent(), cover, ...programs],
    (line) => {
      current.log.info(`${nameOf(game)}: ${line}`);
      if (line === 'ended') over(); // the helper itself stays until the game's setting is put back
    },
    (err) => {
      if (err) current.log.error('Frame helper:', err.message);
      over();
      if (helpers.get(game.id)?.child === child) helpers.delete(game.id);
      exited();
    });
  function over() {
    if (sessions.get(game.id) !== child) return;
    sessions.delete(game.id);
    if (ctx === current) ctx.ipc.send('changed', null);
  }
  sessions.set(game.id, child);
  helpers.set(game.id, { child, exited: gone });
  ctx.ipc.send('changed', null);
}

function leave(gameId) {
  const child = sessions.get(gameId);
  if (child) child.stdin.end('stop\n');
}

async function restoreLeftover() {
  // The app or the PC went down while a game was switched to windowed.
  const { log } = ctx;
  const dir = ctx.ensureDataPath();
  const files = fs.readdirSync(dir).filter(name => /^restore-\w+\.txt$/.test(name));
  if (files.length === 0) return;
  const exe = await helper.build(dir);
  for (const name of files) {
    helper.start(exe, ['restore', path.join(dir, name)], () => {}, err => err && log.error('Frame helper:', err.message));
  }
}

function activate(context) {
  ctx = context;
  ctx.onBeforeLaunch(beforeLaunch);
  ctx.on('game-launched', onLaunched);
  ctx.onAfterExit((game) => {
    if (game.outcome !== 'launch-failed' || !framed.delete(game.id)) return undefined;
    return restoreLeftover();
  });
  ctx.ipc.handle('get', () => ({ settings: settings(), percents: PERCENTS, playing: [...sessions.keys()] }));
  ctx.ipc.handle('set', (patch) => {
    ctx.storage.set('settings', { ...settings(), ...(patch && typeof patch === 'object' ? patch : {}) });
    ctx.storage.set('settings', settings()); // only what's allowed
    for (const child of sessions.values()) child.stdin.write(`look ${look()}\n`); // a running game changes right away
    return settings();
  });
  ctx.ipc.handle('play', play);
  ctx.ipc.handle('leave', leave);
  const { log } = ctx;
  helper.build(ctx.ensureDataPath()).then(restoreLeftover).catch(err => log.error(err.message));
}

function deactivate() {
  // Each helper gives the game its own window back, puts its setting back once it closes, and exits.
  for (const child of sessions.values()) child.stdin.end('stop\n');
  sessions.clear();
  helpers.clear();
  asked.clear();
  framed.clear();
  ctx = null;
}

module.exports = { activate, deactivate };
