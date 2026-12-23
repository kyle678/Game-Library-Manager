const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { antiCheatOf, signOf } = require('../src/anti-cheat');
const { buildCsHelper } = require('../src/cs-helper');
const { GamePause, reasonText } = require('../src/game-pause');
const PlaytimeTracker = require('../src/playtime-tracker');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const tempDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glm-pause-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  return dir;
};

test('Anti-cheat is told by its files, not by names that only look like it', async (t) => {
  assert.equal(signOf('EasyAntiCheat_EOS_Setup.exe'), 'Easy Anti-Cheat');
  assert.equal(signOf('BEClient_x64.dll'), 'BattlEye');
  assert.equal(signOf('Vanguard.bank'), null);
  assert.equal(signOf('bigfile.ancientvanguard.nfo'), null);
  assert.equal(signOf('ACE_Texture.pak'), null);
  const dir = tempDir(t);
  assert.equal(await antiCheatOf({ path: dir }), null);
  fs.mkdirSync(path.join(dir, 'Project', 'Binaries', 'Win64', 'BattlEye'), { recursive: true });
  assert.equal(await antiCheatOf({ path: dir }), 'BattlEye');
});

test('Play time leaves out the time a game was paused', () => {
  const data = {};
  const store = { get: (key, usual) => data[key] ?? usual, set: (key, value) => { data[key] = value; } };
  const updates = [];
  const tracker = new PlaytimeTracker(store, u => updates.push(u), { minSessionMs: 0 });
  const now = Date.now();
  const s = { dir: 'x', programs: [], pids: [], launch: null, launchedAt: now - 100000, start: now - 100000, lastSeen: now, misses: 0, resumed: false, pausedMs: 0, pausedAt: null };
  tracker.sessions.set('game', s);
  tracker.setPaused('game', true);
  assert.ok(updates.at(-1).pausedSince);
  s.pausedAt -= 40000; // 40 seconds ago
  tracker.checkpoint();
  assert.ok(Math.abs(data.playtimeActive.game.pausedMs - 40000) < 1000, 'saved while it is paused');
  tracker.setPaused('game', false);
  assert.equal(updates.at(-1).pausedSince, null);
  tracker._finish('game', s);
  assert.ok(Math.abs(data.playtime.game.totalMs - 60000) < 1000);
});

test('What became of the video memory is told apart from answers', () => {
  const freed = [];
  const pause = new GamePause({ dir: () => '', onChange: () => {}, onFreed: (id, memory) => freed.push(memory) });
  const answers = [];
  const g = { state: 'paused', waiting: [line => answers.push(line)] };
  pause._line('game', g, 'freed 2455 77');
  pause._line('game', g, 'kept room');
  assert.deepEqual(freed, [{ before: 2455, after: 77 }, { kept: 'room' }]);
  assert.deepEqual(answers, []);
  pause._line('game', g, 'resumed 30');
  assert.deepEqual(answers, ['resumed 30']);
});

test('Reasons are for people', () => {
  assert.match(reasonText('no admin Game.exe'), /administrator/);
  assert.match(reasonText('no failed Some error'), /Some error/);
});

const PROGRAM = `
using System; using System.IO; using System.Diagnostics; using System.Threading;
static class Counter {
  static void Main(string[] a) {
    string dir = AppDomain.CurrentDomain.BaseDirectory;
    if (a.Length == 0) Process.Start(new ProcessStartInfo(System.Reflection.Assembly.GetEntryAssembly().Location, "child") { UseShellExecute = false });
    for (int n = 1; n < 1200; n++) { File.AppendAllText(Path.Combine(dir, (a.Length == 0 ? "main" : "child") + ".txt"), "."); Thread.Sleep(50); }
  }
}`;

test('A program and what it started are frozen, and go on whatever ends the pause', { skip: process.platform !== 'win32' }, async (t) => {
  const dir = tempDir(t);
  const game = { id: 'counter', path: path.join(dir, 'game') };
  fs.mkdirSync(game.path);
  fs.writeFileSync(path.join(dir, 'counter.cs'), PROGRAM);
  const built = await buildCsHelper(path.join(dir, 'build'), path.join(dir, 'counter.cs'), 'counter');
  const exe = path.join(game.path, 'counter.exe');
  fs.copyFileSync(built, exe);
  const sizes = () => ['main', 'child'].map(n => fs.statSync(path.join(game.path, `${n}.txt`), { throwIfNoEntry: false })?.size || 0);
  const moving = async () => { const a = sizes(); await wait(600); return sizes().map((n, i) => n > a[i]); };
  const program = spawn(exe, [], { stdio: 'ignore' });
  t.after(() => { program.kill(); });
  await wait(1200);

  const changes = [];
  const make = () => new GamePause({ dir: () => path.join(dir, 'helpers'), onChange: (id, paused) => changes.push(paused) });
  let pause = make();
  assert.equal(await pause.refusal(game), null);
  assert.match(await pause.refusal({ id: 'other', path: path.join(dir, 'nothing') }), /running/);

  assert.deepEqual(await pause.pause(game), { success: true });
  assert.deepEqual(await moving(), [false, false]);
  assert.equal((await pause.pause(game)).success, false, 'not twice');
  assert.deepEqual(await pause.resume(game.id), { success: true });
  assert.deepEqual(await moving(), [true, true]);

  assert.equal((await pause.pause(game)).success, true);
  pause.games.get(game.id).child.kill(); // the helper crashes
  assert.deepEqual(await moving(), [true, true]);
  assert.equal(pause.isPaused(game.id), false);

  assert.equal((await pause.pause(game)).success, true);
  pause.stop(); // the app closes
  assert.deepEqual(await moving(), [true, true]);

  pause = make();
  assert.equal((await pause.pause(game)).success, true);
  assert.deepEqual(await pause.close(game.id), { success: true });
  assert.match(await pause.refusal(game), /running/);
  await wait(300);
  assert.deepEqual(changes, [true, false, true, false, true, false, true, false]);
});
