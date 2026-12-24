const test = require('node:test');
const assert = require('node:assert/strict');
const { installSizeOf } = require('../src/steam-appinfo');
const { StoreQuit } = require('../src/store-quit');
const { sizeIn, diskSpaceIn } = require('../extensions/_stores/sizes');
const { pageSize, askPages } = require('../extensions/epic-library/sizes');
const { runningOperations } = require('../extensions/battlenet-library/downloads');

const GB = 1024 ** 3;

test('sizes are read from requirements, and not from the memory line', () => {
  assert.equal(sizeIn('At least 25 GB of free space with at least 1 GB more'), 25 * GB);
  assert.equal(sizeIn('1,5 GB'), 1.5 * GB);
  assert.equal(sizeIn('TBD'), null);
  assert.equal(diskSpaceIn('<b>Memory:</b> 512MB<br> \n<b>Hard Disk Space:</b> 3 GB Free<br>'), 3 * GB);
  assert.equal(diskSpaceIn('Memory: 8 GB'), null);
});

test('Steam: depots for Windows and English are added up', () => {
  const depot = (size, more) => ({ manifests: { public: { size: String(size) } }, ...more });
  assert.equal(installSizeOf({
    10: depot(100), 11: depot(20, { config: { oslist: 'windows' } }), 12: depot(999, { config: { oslist: 'macos' } }),
    13: depot(5, { config: { language: 'english' } }), 14: depot(999, { config: { language: 'german' } }),
    15: depot(999, { dlcappid: '7' }), 16: depot(999, { depotfromapp: '228980' }), branches: { public: {} },
  }), 125);
  assert.equal(installSizeOf(undefined), null);
});

test('Epic: the size is taken from the store page for Windows', async () => {
  const page = { pages: [{ data: { requirements: { systems: [
    { systemType: 'macOS', details: [{ title: 'Storage', minimum: '9 GB' }] },
    { systemType: 'Windows', details: [{ title: 'Memory', minimum: '8 GB' }, { title: 'Storage', minimum: 'TBD', recommended: '14 GB' }] },
  ] } } }] };
  assert.equal(pageSize(page), 14 * GB);
  const get = async url => (url.endsWith('/gone') ? { status: 404, ok: false } : url.endsWith('/down') ? { status: 503, ok: false } : { status: 200, ok: true, text: async () => JSON.stringify(page) });
  assert.deepEqual(await askPages(['here', 'gone', 'down'], new AbortController().signal, get), { here: 14 * GB, gone: 0 });
});

test('Battle.net: an operation runs from when it is queued until it is finished', () => {
  const log = ["[I 1] Queue operation - OP_UPDATE for 'one'", "[I 2] Queue operation - OP_UPDATE for 'two'", "[I 3] Process finished OP_UPDATE for 'one'", "[I 4] Queue concurrent operation - OP_UNINSTALL for 'three'"];
  assert.deepEqual([...runningOperations(log.join('\n'))], ['two']);
});

test('a store is closed after a download only when the app opened it and nothing else goes on there', async () => {
  const world = { ids: [], busy: false, playing: false, quits: [] };
  const wait = () => new Promise(resolve => setTimeout(resolve, 30));
  const quit = new StoreQuit({ dir: () => '', settle: 1, again: 5, app: () => ({ program: 'x.exe', quitUrl: null }), ids: async () => world.ids,
    busy: async () => world.busy, playing: () => world.playing, quit: async (program, pids) => { world.quits.push(pids); return true; } });

  world.ids = [1]; // the user had it open
  await quit.before('s');
  await quit.done('s');
  await wait();
  assert.deepEqual(world.quits, []);

  world.ids = [];
  await quit.before('s');
  world.ids = [2, 3];
  await quit.running('s');
  world.busy = true; // another download
  await quit.done('s');
  await wait();
  assert.deepEqual(world.quits, []);
  world.busy = false;
  world.playing = true;
  await wait();
  assert.deepEqual(world.quits, []);
  world.playing = false;
  await wait();
  assert.deepEqual(world.quits, [[2, 3]]);

  world.ids = [];
  await quit.before('s');
  world.ids = [4];
  await quit.running('s');
  world.ids = [5]; // closed and opened again by the user
  await quit.done('s');
  await wait();
  assert.equal(world.quits.length, 1);
  quit.stop();
});
