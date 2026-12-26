const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { StoreInstalls } = require('../src/store-installs');
const { ExtensionHost } = require('../src/extensions/host');
const { waitingUpdates, begunUpdates, installedApps } = require('../extensions/steam-library/steam-files');
const { SteamDownloads } = require('../extensions/steam-library/downloads');
const { parseUpdates } = require('../extensions/epic-library/epic-files');
const { parseLine: parseEpicLine } = require('../extensions/epic-library/downloads');

const manifest = (id, flags, total = 0) => `"AppState"\n{\n"appid" "${id}"\n"StateFlags" "${flags}"\n"installdir" "Game${id}"\n"BytesToDownload" "${total}"\n}`;

function steamDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glm-steam-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  fs.mkdirSync(path.join(dir, 'steamapps'));
  fs.mkdirSync(path.join(dir, 'logs'));
  return dir;
}

test('Steam: installed games that need an update are found', async (t) => {
  const dir = steamDir(t);
  // up to date, waiting, downloading the update, a first install, being uninstalled
  for (const [id, flags] of [[1, 4], [2, 6], [3, 1030], [4, 1026], [5, 2054]]) {
    fs.writeFileSync(path.join(dir, 'steamapps', `appmanifest_${id}.acf`), manifest(id, flags));
  }
  assert.deepEqual((await waitingUpdates(dir)).sort(), ['2', '3']);
  assert.deepEqual(await begunUpdates(dir), ['3']);
  assert.deepEqual([...(await installedApps(dir)).keys()].sort(), [1, 2, 3, 5]);
});

test('Steam: an update is followed once it is begun, not while it waits', async (t) => {
  const dir = steamDir(t);
  const acf = path.join(dir, 'steamapps', 'appmanifest_10.acf');
  const say = (time, text) => fs.appendFileSync(path.join(dir, 'logs', 'content_log.txt'), `[2026-12-22 23:${time}] AppID 10 ${text}\r\n`);
  const meter = { value: 1000, written() { return this.value; }, stop() {} };
  const steam = new SteamDownloads(meter);
  const at = () => steam.progress(dir, '10', new Date('2026-12-22T23:00:00').getTime());

  fs.writeFileSync(acf, manifest(10, 6, 300));
  say('00:30', 'state changed : Update Required,Fully Installed,Prefetching Info, (Update delayed for 33487 secs)');
  say('00:31', 'state changed : Update Required,Fully Installed, (Update delayed for 33486 secs)');
  assert.equal(await at(), null);
  say('01:00', 'state changed : Update Required,Fully Installed,Update Queued, (Update delayed for 33400 secs)');
  assert.equal((await at()).state, 'queued');
  say('01:01', 'state changed : Update Required,Fully Installed,Update Queued,Update Running,');
  say('01:02', 'update started : download 0/300, store 0/0, reuse 0/50, delta 0/0, stage 0/1000 ');
  meter.value = 1100;
  assert.deepEqual(await at(), { state: 'downloading', done: 30, total: 300 });
  say('02:00', 'state changed : Update Required,Fully Installed,Update Queued,Update Started, (Suspended)');
  assert.equal((await at()).state, 'paused');
  say('03:00', 'starting commit from "a" to "b" : 1 updated');
  say('03:01', 'state changed : Fully Installed,Update Queued,');
  assert.equal((await at()).state, 'finishing');
  fs.writeFileSync(acf, manifest(10, 4, 300));
  assert.deepEqual(await at(), { state: 'installed' });
});

test('Steam: an update the user started in Steam itself is followed to its end', async (t) => {
  const dir = steamDir(t);
  const acf = path.join(dir, 'steamapps', 'appmanifest_10.acf');
  const steam = new SteamDownloads({ value: 0, written() { return this.value; }, stop() {} });
  const at = () => steam.progress(dir, '10', new Date('2026-12-22T23:00:00').getTime(), true);

  fs.writeFileSync(acf, manifest(10, 6, 300));
  assert.equal(await at(), null); // it only waits
  fs.writeFileSync(acf, manifest(10, 1030, 300));
  const now = await at();
  assert.ok(['downloading', 'paused'].includes(now.state)); // paused when Steam isn't running here
  assert.equal(now.total, 300);
  fs.writeFileSync(acf, manifest(10, 4, 300));
  assert.deepEqual(await at(), { state: 'installed' });
});

test('an update found under way is listed as one', async () => {
  const installs = new StoreInstalls({ progress: async () => ({ state: 'downloading' }), onChange() {}, onInstalled() {} });
  installs.resume([{ id: 'a', store: 's', label: 'S', ref: '1', update: true }, { id: 'b', store: 's', label: 'S', ref: '2' }]);
  await installs.poll();
  assert.deepEqual(installs.list().map(i => i.update), [true, undefined]);
  installs.stop();
});

test('Epic: the last check that is still about the installed version counts', () => {
  const line = (what, app, installed, available) => `2026-12-23T06:35:15.2Z DEBUG eglv2_lib::download::manager::update_check: update_check.rs:978: Update check category=Download.${what} app_id=ns:item:${app} installed_version=${installed} available_version=${available} build_label=Live\r\n`;
  const copy = (app, version, more = {}) => JSON.stringify({ installationId: app, complete: true, dir: `D:\\${app}`, namespace: 'ns', itemId: 'item', artifactId: app, version, ...more });
  const copies = [copy('New', '1'), copy('Done', '1'), copy('Done', '2'), copy('Same', '1'), copy('Later', '1'), copy('Gone', '1', { deleted: true })].join('\n');
  const older = line('UpdateAvailable', 'Same', '1', '2') + line('UpdateCheckUpToDate', 'Later', '1', '1');
  const newer = line('UpdateAvailable', 'New', '1', '2') + line('UpdateAvailable', 'Done', '1', '2') + line('UpdateAvailable', 'Gone', '1', '2')
    + line('UpdateCheckUpToDate', 'Same', '1', '1') + line('UpdateAvailable', 'Later', 'Some("1")', '3');
  assert.deepEqual(parseUpdates([older, newer], copies).sort(), ['ns:item:Later', 'ns:item:New']);
  assert.deepEqual(parseUpdates([], copies), []);
});

test('Epic: how much an update writes to disk is not guessed', () => {
  const line = source => parseEpicLine(`2026-12-21T08:01:01Z EVENT x: event Download.Started category=Download.Started app_name="App" item_id="item" namespace_id="ns" source="${source}" total_download_bytes=300.0 total_install_bytes=500.0`).change;
  assert.deepEqual(line('fresh_install'), { state: 'downloading', total: 500, size: 300 });
  assert.deepEqual(line('update'), { state: 'downloading', total: null, size: 300 });
});

test('an update is listed as one', async () => {
  const done = [];
  const installs = new StoreInstalls({ dir: () => '', appWindow: () => null, progress: async () => ({ state: 'installed' }), onChange() {}, onInstalled: i => done.push(i.update) });
  installs.track({ id: 'a', store: 's', label: 'S', ref: '1', update: true });
  await installs.poll();
  assert.equal(installs.list()[0].update, true);
  assert.deepEqual(done, [true]);
});

test('update links and lists come from the store, and a store that fails has none', async () => {
  const host = Object.create(ExtensionHost.prototype);
  const stores = [
    { id: 'a', updates: async () => [1, 'x'], updateUrl: ref => `steam://nav/games/details/${ref}`, installUrl: () => 'steam://install/1' },
    { id: 'b', updates: async () => { throw new Error('no'); }, updateUrl: () => 'https://example.com' },
    { id: 'c', installUrl: () => 'x://y' },
  ];
  host.active = new Map([['e', { stores: new Map(stores.map(s => [s.id, s])) }]]);
  const error = console.error;
  console.error = () => {};
  const updates = await host.storeUpdates();
  console.error = error;
  assert.deepEqual([...updates.keys()], ['a', 'b']);
  assert.deepEqual([...updates.get('a')], ['1', 'x']);
  assert.equal(updates.get('b').size, 0);
  assert.equal(host.storeUrl('a', 'update', '7'), 'steam://nav/games/details/7');
  assert.equal(host.storeUrl('b', 'update', '7'), null);
  assert.equal(host.storeUrl('c', 'update', '7'), null);
});
