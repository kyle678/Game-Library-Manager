const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { StoreInstalls, cleanProgress } = require('../src/store-installs');
const { downloadOf } = require('../extensions/steam-library/steam-files');
const { DownloadLog } = require('../extensions/epic-library/downloads');

const manifest = (flags, done, total) => `"AppState"\n{\n"appid" "10"\n"StateFlags" "${flags}"\n"installdir" "Game"\n"BytesToDownload" "${total}"\n"BytesDownloaded" "${done}"\n}`;

test('Steam: a download is read from its manifest', () => {
  assert.deepEqual(downloadOf(manifest(1026, 25, 100)), { state: 'downloading', done: 25, total: 100 });
  assert.deepEqual(downloadOf(manifest(1026, 100, 100)), { state: 'finishing', done: 100, total: 100 });
  assert.deepEqual(downloadOf(manifest(514, 25, 100)), { state: 'paused', done: 25, total: 100 });
  assert.deepEqual(downloadOf(manifest(1026, 0, 0)), { state: 'queued' });
  assert.deepEqual(downloadOf(manifest(4, 100, 100)), { state: 'installed' });
  assert.equal(downloadOf(''), null);
});

test('Epic: the launcher log tells when an install starts and ends', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glm-epic-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const file = path.join(dir, 'EpicGamesLauncher_2026-12-21_08-46-56.log');
  const line = (time, event, extra) => `2026-12-21T08:${time}Z EVENT eglv2_lib::telemetry::track: src\\telemetry\\mod.rs:400: event ${event} category=${event} app_name="App" item_id="item" namespace_id="ns" ${extra}\n`;
  const log = new DownloadLog(dir);
  const since = Date.parse('2026-12-21T08:00:00Z');
  const at = () => log.progress('ns:item:App', since);

  assert.equal(await at(), null);
  fs.writeFileSync(file, line('01:00.1', 'User.GameInstallRequested', 'result="accepted"'));
  assert.equal((await at()).state, 'queued');
  const started = line('01:01.1', 'Download.Started', 'total_download_bytes=500.0');
  fs.appendFileSync(file, started.slice(0, 90)); // half a line
  assert.equal((await at()).state, 'queued');
  fs.appendFileSync(file, started.slice(90));
  assert.deepEqual(await at(), { state: 'downloading', total: 500, done: null });
  fs.appendFileSync(file, line('02:00.1', 'Download.Paused', ''));
  assert.deepEqual(await at(), { state: 'paused', total: 500, done: null });
  fs.appendFileSync(file, line('03:00.1', 'Download.Ended', 'result="completed"'));
  assert.equal((await at()).state, 'installed');
  assert.equal(await log.progress('ns:item:App', Date.parse('2026-12-21T09:00:00Z')), null); // an earlier install
  assert.equal(await log.progress('ns:other:App', since), null);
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
  assert.deepEqual(lists, [[{ id: 'a', store: 's', label: 'S', state: 'downloading', done: 5, total: 10 }]]);
  now = { state: 'installed' };
  await installs.poll();
  assert.deepEqual(done, ['a']);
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

test('progress from a store is checked', () => {
  assert.equal(cleanProgress({ state: 'odd' }), null);
  assert.deepEqual(cleanProgress({ state: 'downloading', done: 9, total: 5 }), { state: 'downloading', done: 5, total: 5 });
  assert.deepEqual(cleanProgress({ state: 'queued', done: 3 }), { state: 'queued', done: null, total: null });
});
