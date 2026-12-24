const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { StoreInstalls, cleanProgress, speedOf } = require('../src/store-installs');
const { downloadOf } = require('../extensions/steam-library/steam-files');
const { EpicDownloads } = require('../extensions/epic-library/downloads');
const { SteamDownloads } = require('../extensions/steam-library/downloads');
const { Downloads, asItStands } = require('../extensions/_stores/download-meter');

const fakeMeter = () => ({ value: null, written() { return this.value; }, stop() {} });

const manifest = (flags, done, total) => `"AppState"\n{\n"appid" "10"\n"StateFlags" "${flags}"\n"installdir" "Game"\n"BytesToDownload" "${total}"\n"BytesDownloaded" "${done}"\n}`;

test('Steam: a download is read from its manifest', () => {
  assert.deepEqual(downloadOf(manifest(1026, 25, 100)), { state: 'downloading', total: 100 });
  assert.deepEqual(downloadOf(manifest(514, 25, 100)), { state: 'paused', total: 100 });
  assert.deepEqual(downloadOf(manifest(1026, 0, 0)), { state: 'queued' });
  assert.deepEqual(downloadOf(manifest(4, 100, 100)), { state: 'installed' });
  assert.equal(downloadOf(''), null);
});

test('Epic: the launcher log tells when an install starts and ends', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glm-epic-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const meter = fakeMeter();
  const file = path.join(dir, 'EpicGamesLauncher_2026-12-21_08-46-56.log');
  const line = (time, event, extra) => `2026-12-21T08:${time}Z EVENT eglv2_lib::telemetry::track: src\\telemetry\\mod.rs:400: event ${event} category=${event} app_name="App" item_id="item" namespace_id="ns" ${extra}\n`;
  const log = new EpicDownloads(dir, meter);
  const since = Date.parse('2026-12-21T08:00:00Z');
  const at = () => log.progress('ns:item:App', since);

  assert.equal(await at(), null);
  fs.writeFileSync(file, line('01:00.1', 'User.GameInstallRequested', 'result="accepted"'));
  assert.equal((await at()).state, 'queued');
  const started = line('01:01.1', 'Download.Started', 'total_download_bytes=300.0 total_install_bytes=500.0');
  fs.appendFileSync(file, started.slice(0, 90)); // half a line
  assert.equal((await at()).state, 'queued');
  fs.appendFileSync(file, started.slice(90));
  assert.deepEqual(await at(), { state: 'downloading', total: 300, done: null });
  meter.value = 1000;
  await at();
  meter.value = 1200;
  assert.deepEqual(await at(), { state: 'downloading', total: 300, done: 120 });
  fs.appendFileSync(file, line('02:00.1', 'Download.Paused', ''));
  meter.value = 1300; // written for something else
  assert.deepEqual(await at(), { state: 'paused', total: 300, done: 120 });
  fs.appendFileSync(file, line('03:00.1', 'Download.Ended', 'result="completed"'));
  assert.equal((await at()).state, 'installed');
  assert.equal(await log.progress('ns:item:App', Date.parse('2026-12-21T09:00:00Z')), null); // an earlier install
  assert.equal(await log.progress('ns:other:App', since), null);
});

test('Steam: progress comes from its log and what it writes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glm-steam-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  fs.mkdirSync(path.join(dir, 'steamapps'));
  fs.mkdirSync(path.join(dir, 'logs'));
  const acf = path.join(dir, 'steamapps', 'appmanifest_10.acf');
  const log = path.join(dir, 'logs', 'content_log.txt');
  const say = (time, text) => fs.appendFileSync(log, `[2026-12-22 23:${time}] AppID 10 ${text}\r\n`);
  const meter = fakeMeter();
  const steam = new SteamDownloads(meter);
  const at = () => steam.progress(dir, '10', new Date('2026-12-22T23:00:00').getTime());

  meter.value = 5000;
  assert.equal(await at(), null); // no manifest yet
  fs.writeFileSync(acf, manifest(2, 0, 0));
  say('01:00', 'state changed : Update Required,Update Queued,Update Running,');
  say('01:01', 'update started : download 0/300, store 0/0, reuse 0/0, delta 0/0, stage 0/1000 ');
  fs.writeFileSync(acf, manifest(1026, 0, 300));
  meter.value = 5100;
  assert.deepEqual(await at(), { state: 'downloading', done: 30, total: 300 });
  say('02:00', 'state changed : Update Required,Update Queued,Update Started, (Suspended)');
  meter.value = 5900;
  assert.deepEqual(await at(), { state: 'paused', done: 30, total: 300 });
  say('03:00', 'update started : download 60/300, store 0/0, reuse 0/0, delta 0/0, stage 200/1000 ');
  meter.value = 6000;
  assert.deepEqual(await at(), { state: 'downloading', done: 90, total: 300 });
  meter.value = 9000;
  assert.equal((await at()).done, 297);
  say('04:00', 'starting commit from "a" to "b" : 1 updated');
  assert.equal((await at()).state, 'finishing');
  fs.writeFileSync(acf, manifest(4, 300, 300));
  assert.deepEqual(await at(), { state: 'installed' });
});

test('an install is followed until it is installed or gone', async () => {
  let now = null;
  const lists = [];
  const done = [];
  const installs = new StoreInstalls({ dir: () => '', appWindow: () => null, progress: async () => now, onChange: l => lists.push(l), onInstalled: i => done.push(i.id) });
  installs.track({ id: 'a', store: 's', label: 'S', ref: '1' });
  await installs.poll();
  assert.equal(lists.length, 0);
  now = { state: 'downloading', done: 5, total: 10 };
  await installs.poll();
  await installs.poll();
  assert.deepEqual(lists, [[{ id: 'a', store: 's', label: 'S', state: 'downloading', done: 5, total: 10, speed: null }]]);
  now = { state: 'installed' };
  await installs.poll();
  assert.deepEqual(done, ['a']);
  assert.equal(lists.at(-1)[0].state, 'installed');
  assert.equal(installs.timer, null);
  installs.scanned();
  assert.deepEqual(lists.at(-1), []);

  installs.track({ id: 'b', store: 's', label: 'S', ref: '2' });
  now = { state: 'paused', done: 5, total: 10 };
  await installs.poll();
  now = null;
  for (let i = 0; i < 5; i++) await installs.poll();
  assert.deepEqual(installs.list(), []);
  assert.deepEqual(done, ['a']);
  assert.equal(installs.timer, null);
});

test('Steam: an agreement that waits for an answer is noticed', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glm-steam-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  fs.mkdirSync(path.join(dir, 'logs'));
  const say = text => fs.appendFileSync(path.join(dir, 'logs', 'webhelper_js.txt'), `[2026-12-23 00:03:32] SteamUI: INFO: ${text}\r\n`);
  const steam = new SteamDownloads(fakeMeter());
  const at = () => steam.progress(dir, '10', new Date('2026-12-23T00:03:29').getTime());
  assert.equal(await at(), null);
  say('prompt for eula 99_eula_0');
  assert.equal(await at(), null);
  say('prompt for eula 10_eula_0');
  assert.deepEqual(await at(), { state: 'asking' });
  say('accepted eula 10_eula_0');
  assert.equal(await at(), null);
});

test('the store stays open while it asks, and closes once the install is accepted', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const run = ({ asks, closeWhen = 'accepted' }) => {
    const said = [];
    const run = { now: null, said };
    run.installs = new StoreInstalls({ dir: () => '', appWindow: () => null, progress: async () => run.now, asks: async () => asks, onChange() {}, onInstalled() {} });
    run.installs.helper = { stdin: { write: w => said.push(w.trim()), end() {} } };
    run.installs.track({ id: 'a', store: 's', label: 'S', ref: '1', closeWhen });
    t.after(() => run.installs.stop());
    return run;
  };
  const wait = async () => { t.mock.timers.tick(5000); await new Promise(setImmediate); };

  const agreement = run({ asks: true });
  agreement.installs.dialogGone();
  agreement.now = { state: 'asking' };
  await agreement.installs.poll();
  await agreement.installs.poll();
  await wait();
  assert.deepEqual(agreement.said, ['show']);
  agreement.now = { state: 'queued' };
  await agreement.installs.poll();
  assert.deepEqual(agreement.said, ['show', 'close']);

  const stopped = run({ asks: false });
  stopped.installs.dialogGone();
  await wait();
  assert.deepEqual(stopped.said, ['close']);

  const unsure = run({ asks: true }); // nothing in the log, but the game has an agreement
  unsure.installs.dialogGone();
  await wait();
  assert.deepEqual(unsure.said, ['show']);

  const left = run({ asks: true }); // closed without an answer
  left.now = { state: 'asking' };
  await left.installs.poll();
  assert.equal(left.installs.list().length, 1);
  left.installs.current.left = true;
  for (let i = 0; i < 8; i++) await left.installs.poll();
  assert.equal(left.installs.list().length, 0);
  left.now = { state: 'downloading' }; // answered later after all
  await left.installs.poll();
  assert.equal(left.installs.list().length, 1);

  const epic = run({ asks: false, closeWhen: 'downloading' });
  epic.now = { state: 'queued' };
  await epic.installs.poll();
  assert.deepEqual(epic.said, []);
  epic.now = { state: 'downloading' };
  await epic.installs.poll();
  assert.deepEqual(epic.said, ['close']);
});

test('the speed is the average of the last seconds, and starts again after a pause', () => {
  const install = { samples: [] };
  const at = (s, done, state = 'downloading') => speedOf(install, { state, done }, s * 1000);
  assert.equal(at(0, 0), null);
  assert.equal(at(2, 200), 100);
  assert.equal(at(4, 800), 200);
  for (let s = 5; s <= 12; s++) at(s, 800 + (s - 4) * 50);
  assert.equal(at(13, 1250), 50); // the fast start is out of the average
  for (let s = 14; s <= 20; s++) at(s, 1250);
  assert.equal(at(21, 1250), 0); // stalled
  assert.equal(at(22, 1250, 'paused'), null);
  assert.equal(at(60, 1250), null);
  assert.equal(at(62, 1450), 100);
});

test('an uninstall is noticed when the game has gone', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glm-gone-'));
  t.mock.timers.enable({ apis: ['setInterval'] });
  const said = [];
  let removed = 0;
  const installs = new StoreInstalls({ dir: () => '', appWindow: () => null });
  installs.helper = { stdin: { write: w => said.push(w.trim()), end() {} } };
  installs.trackRemoval(dir, () => removed++);
  t.mock.timers.tick(3000);
  assert.equal(removed, 0);
  fs.rmdirSync(dir);
  t.mock.timers.tick(3000);
  assert.equal(removed, 1);
  assert.deepEqual(said, ['close']);
  assert.equal(installs.removals.size, 0);
});

test('progress from a store is checked', () => {
  assert.equal(cleanProgress({ state: 'odd' }), null);
  assert.deepEqual(cleanProgress({ state: 'downloading', done: 9, total: 5 }), { state: 'downloading', done: 5, total: 5 });
  assert.deepEqual(cleanProgress({ state: 'queued', done: 3 }), { state: 'queued', done: null, total: null });
});

test('a download that was already going is followed, without a made-up figure', async () => {
  const lists = [];
  const asked = [];
  let answer = { state: 'downloading', done: null, total: 100 };
  const installs = new StoreInstalls({ progress: async (...args) => { asked.push(args); return answer; }, onChange: list => lists.push(list), onInstalled() {} });
  installs.resume([{ id: 'owned:a', store: 's', label: 'S', ref: '1' }]);
  clearInterval(installs.timer);
  await installs.poll();
  assert.equal(asked[0][3], true);
  assert.deepEqual(lists.at(-1), [{ id: 'owned:a', store: 's', label: 'S', state: 'downloading', done: null, total: 100, speed: null }]);
  installs.resume([{ id: 'D:\\A', store: 's', label: 'S', ref: '1' }]); // another id after a scan, still one install
  assert.deepEqual(installs.list().map(i => i.id), ['D:\\A']);
  answer = { state: 'paused', done: null, total: 100 };
  await installs.poll();
  await installs.poll(); // resting: not asked
  assert.equal(asked.length, 2);
  installs.stop();
});

test('an earlier download shows as paused when the store is closed, and with figures once the log has them', async () => {
  const downloads = new Downloads({ ...fakeMeter(), value: 0 });
  downloads.note('a', 100, { state: 'downloading', size: 50, total: 80 });
  assert.deepEqual(downloads.going(), ['a']);
  const known = downloads.earlier('a', 200);
  assert.deepEqual(known, { state: 'downloading', done: null, total: 50 });
  assert.equal((await asItStands(known, 'x.exe', async () => false)).state, 'paused');
  assert.equal((await asItStands(known, 'x.exe', async () => true)).state, 'downloading');
  downloads.note('a', 300, { state: 'downloading', size: 50, total: 80, done: 40 });
  assert.equal(downloads.earlier('a', 200).done, 25);
  downloads.note('a', 400, { state: 'cancelled' });
  assert.deepEqual(downloads.going(), []);
});
