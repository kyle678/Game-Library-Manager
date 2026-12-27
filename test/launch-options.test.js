const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ExtensionHost, readManifest } = require('../src/extensions/host');

/** A manifest that loads, plus whatever extra fields a case wants. */
function baseManifest(id, extra) {
  return { id, name: `Test ${id}`, version: '1.0.0', description: 'A test extension.', apiVersion: 1, main: 'main.js', ...extra };
}

/** A folder that loads as an extension: manifest.json plus a trivial main.js. */
function makeExt(parentDir, id, extra) {
  const dir = path.join(parentDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'main.js'), 'module.exports = { activate() {} };\n');
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(baseManifest(id, extra)));
  return dir;
}

/** In-memory stand-in for electron-store, counting saves per key. */
function fakeStore() {
  return {
    data: {},
    saves: {}, // key -> times store.set was called for it
    get(key, defaultValue) { return this.data[key] === undefined ? defaultValue : this.data[key]; },
    set(key, value) { this.data[key] = value; this.saves[key] = (this.saves[key] || 0) + 1; },
    has(key) { return this.data[key] !== undefined; },
  };
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glm-launch-options-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeHost(t, { extensions = {} } = {}) {
  const root = tempDir(t);
  const bundledDir = path.join(root, 'bundled');
  const installedDir = path.join(root, 'installed');
  fs.mkdirSync(bundledDir);
  fs.mkdirSync(installedDir);
  for (const [id, extra] of Object.entries(extensions)) makeExt(bundledDir, id, extra);
  const store = fakeStore();
  const host = new ExtensionHost({
    store,
    bundledDir,
    installedDir,
    dataDir: path.join(root, 'data'),
    getGames: () => [],
    sendToRenderer: () => {},
    ipcMain: { handle() {} },
  });
  return { host, store, bundledDir, installedDir };
}

// ---------------------------------------------------------------
// readManifest: the launchOption field
// ---------------------------------------------------------------

test('readManifest keeps a launchOption label, trimmed', (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'main.js'), '');
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(baseManifest('x', { launchOption: '  Play in frame mode  ' })));
  const { manifest, error } = readManifest(dir);
  assert.equal(error, undefined);
  assert.equal(manifest.launchOption, 'Play in frame mode');
});

test('readManifest treats a missing or non-text launchOption as none, without an error', (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'main.js'), '');
  for (const value of [undefined, 42, {}, [], true, false, null]) {
    const manifest = baseManifest('x');
    if (value !== undefined) manifest.launchOption = value;
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
    const { manifest: clean, error } = readManifest(dir);
    assert.equal(error, undefined, `no error for launchOption ${JSON.stringify(value)}`);
    assert.equal(clean.launchOption, null);
  }
});

test('readManifest treats an empty or blank launchOption as none', (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'main.js'), '');
  for (const value of ['', '   ', '\t\n']) {
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(baseManifest('x', { launchOption: value })));
    const { manifest, error } = readManifest(dir);
    assert.equal(error, undefined);
    assert.equal(manifest.launchOption, null);
  }
});

test('readManifest cuts a long launchOption to 60 characters', (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'main.js'), '');
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(baseManifest('x', { launchOption: 'x'.repeat(80) })));
  const { manifest, error } = readManifest(dir);
  assert.equal(error, undefined);
  assert.equal(manifest.launchOption.length, 60);
  assert.equal(manifest.launchOption, 'x'.repeat(60));
});

// ---------------------------------------------------------------
// syncLaunchOptions: building the list
// ---------------------------------------------------------------

test('syncLaunchOptions lists on, working extensions that have a launchOption', (t) => {
  const { host, store } = makeHost(t, {
    extensions: {
      alpha: { launchOption: 'Launch alpha' },
      beta: {}, // no launchOption
      gamma: { launchOption: 'Launch gamma' },
    },
  });
  // A broken folder: invalid manifest JSON.
  const broken = path.join(host.bundledDir, 'broken');
  fs.mkdirSync(broken);
  fs.writeFileSync(path.join(broken, 'manifest.json'), '{ not json');

  host.discover();
  store.data.extensions = { alpha: true, beta: true, gamma: true };
  host.syncLaunchOptions();
  assert.deepEqual(store.data.launchOptions, [
    { extension: 'alpha', label: 'Launch alpha' },
    { extension: 'gamma', label: 'Launch gamma' },
  ]);

  // Turned off: out of the list.
  store.data.extensions = { beta: true, gamma: true };
  host.syncLaunchOptions();
  assert.deepEqual(store.data.launchOptions, [{ extension: 'gamma', label: 'Launch gamma' }]);

  // Failed activation: out of the list.
  host.activationErrors.set('gamma', 'boom');
  host.syncLaunchOptions();
  assert.deepEqual(store.data.launchOptions, []);
  host.activationErrors.delete('gamma');

  // Removed (kept off after remove()): out of the list.
  store.data.extensions = {};
  host.syncLaunchOptions();
  assert.deepEqual(store.data.launchOptions, []);
});

test('the list is sorted by extension id', (t) => {
  const { host, store } = makeHost(t, {
    extensions: {
      zulu: { launchOption: 'Z' },
      mike: { launchOption: 'M' },
      alfa: { launchOption: 'A' },
    },
  });
  host.discover();
  store.data.extensions = { zulu: true, mike: true, alfa: true };
  host.syncLaunchOptions();
  assert.deepEqual(store.data.launchOptions.map(o => o.extension), ['alfa', 'mike', 'zulu']);
});

test('syncLaunchOptions saves an empty list when nothing qualifies and the key is missing', (t) => {
  const { host, store } = makeHost(t);
  host.discover();
  assert.equal(store.has('launchOptions'), false);
  host.syncLaunchOptions();
  assert.deepEqual(store.data.launchOptions, []);
  assert.equal(store.saves.launchOptions, 1);
});

test('launchOptions is saved only when it changed', (t) => {
  const { host, store } = makeHost(t, { extensions: { alpha: { launchOption: 'Launch alpha' } } });
  host.discover();
  store.data.extensions = { alpha: true };

  host.syncLaunchOptions();
  host.syncLaunchOptions(); // same list: no second save
  assert.equal(store.saves.launchOptions, 1);

  store.data.extensions = {}; // turned off: the list changed
  host.syncLaunchOptions();
  assert.equal(store.saves.launchOptions, 2);
  assert.deepEqual(store.data.launchOptions, []);

  host.syncLaunchOptions(); // still the same: no third save
  assert.equal(store.saves.launchOptions, 2);
});

test('start() writes the list once at startup', async (t) => {
  const { host, store } = makeHost(t, { extensions: { alpha: { launchOption: 'Launch alpha' } } });
  store.data.extensions = { alpha: true };
  await host.start();
  assert.deepEqual(store.data.launchOptions, [{ extension: 'alpha', label: 'Launch alpha' }]);
});