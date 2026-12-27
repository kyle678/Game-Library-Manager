const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { readItch, readProgress, readGoing, ID } = require('../extensions/itch-library/itch-files');

// The columns the extension reads, with a key column on profiles that must never be selected.
const SCHEMA = `
CREATE TABLE profiles (id INTEGER PRIMARY KEY, last_connected TEXT, api_key TEXT);
CREATE TABLE download_keys (id INTEGER PRIMARY KEY, game_id INTEGER, owner_id INTEGER);
CREATE TABLE games (id INTEGER PRIMARY KEY, title TEXT, classification TEXT, cover_url TEXT, still_cover_url TEXT, windows TEXT, linux TEXT, osx TEXT, type TEXT);
CREATE TABLE caves (id TEXT PRIMARY KEY, game_id INTEGER, installed_at TEXT, installed_size INTEGER, install_location_id TEXT, install_folder_name TEXT, custom_install_folder TEXT);
CREATE TABLE install_locations (id TEXT PRIMARY KEY, path TEXT);
CREATE TABLE downloads (id TEXT PRIMARY KEY, game_id INTEGER, reason TEXT, position INTEGER, started_at TEXT, finished_at TEXT, error TEXT, install_folder TEXT, discarded INTEGER);
`;

/** Builds a small butler.db in a temporary folder; returns the file and a cleanup function. */
function makeDb(build) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glm-itch-'));
  const file = path.join(dir, 'butler.db');
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  build(db);
  db.close();
  return { file, clean: () => fs.rmSync(dir, { recursive: true }) };
}

const profile = db => db.prepare('INSERT INTO profiles (id, last_connected) VALUES (?, ?)').run(1, '2026-01-01T00:00:00Z');
const game = (db, id, title, classification = 'game', windows = 'all') => db.prepare('INSERT INTO games (id, title, classification, windows) VALUES (?, ?, ?, ?)').run(id, title, classification, windows);
const key = (db, id, gameId, ownerId = 1) => db.prepare('INSERT INTO download_keys (id, game_id, owner_id) VALUES (?, ?, ?)').run(id, gameId, ownerId);
const cave = (db, id, gameId, installedAt, installedSize, folderName, custom = '', locationId = null) => db.prepare('INSERT INTO caves (id, game_id, installed_at, installed_size, install_location_id, install_folder_name, custom_install_folder) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, gameId, installedAt, installedSize, locationId, folderName, custom);

test('itch: the newest profile owns the games, and several keys are one entry', () => {
  const { file, clean } = makeDb(db => {
    db.prepare('INSERT INTO profiles (id, last_connected, api_key) VALUES (?, ?, ?)').run(1, '2026-01-01T00:00:00Z', 'a');
    db.prepare('INSERT INTO profiles (id, last_connected, api_key) VALUES (?, ?, ?)').run(2, '2026-06-01T00:00:00Z', 'b');
    key(db, 10, 1, 1); // an older profile's key: not the user's
    key(db, 11, 2, 2); // the newest profile's, twice
    key(db, 12, 2, 2);
    db.prepare('INSERT INTO games (id, title, classification, cover_url, still_cover_url, windows) VALUES (?, ?, ?, ?, ?, ?)').run(1, 'Theirs', 'game', 'https://img.itch.zone/a.jpg', null, 'all');
    db.prepare('INSERT INTO games (id, title, classification, cover_url, still_cover_url, windows) VALUES (?, ?, ?, ?, ?, ?)').run(2, 'Mine', 'game', 'https://img.itch.zone/b.jpg', 'https://img.itch.zone/b-still.jpg', 'all');
  });
  try {
    assert.deepEqual(readItch(file), [
      { ref: '2', name: 'Mine', cover: 'https://img.itch.zone/b-still.jpg', size: null, installed: false },
    ]);
  } finally { clean(); }
});

test('itch: only games, and uninstalled ones only when they are for Windows', () => {
  const { file, clean } = makeDb(db => {
    profile(db);
    game(db, 1, 'A Tool', 'tool');
    game(db, 2, 'Some Assets', 'assets');
    game(db, 3, 'A Soundtrack', 'soundtrack');
    key(db, 1, 1); key(db, 2, 2); key(db, 3, 3);
    game(db, 4, 'Linux Only', 'game', ''); // owned, but not for Windows and not installed
    game(db, 5, 'No Windows', 'game', null);
    key(db, 4, 4); key(db, 5, 5);
    game(db, 6, 'A Game', 'game');
    key(db, 6, 6);
    game(db, 7, '   ', 'game'); // no title: skipped
    key(db, 7, 7);
  });
  try {
    assert.deepEqual(readItch(file).map(g => g.ref), ['6']);
  } finally { clean(); }
});

test('itch: installed games show their folder, by location or by custom folder', () => {
  const { file, clean } = makeDb(db => {
    profile(db);
    db.prepare('INSERT INTO install_locations (id, path) VALUES (?, ?)').run('loc-1', 'D:\\Games');
    game(db, 1, 'By Location', 'game', ''); // installed, so Windows doesn't matter
    game(db, 2, 'By Custom Folder');
    cave(db, 'cave-1', 1, '2026-02-01T00:00:00Z', 1024, 'By Location', '', 'loc-1');
    cave(db, 'cave-2', 2, '2026-02-02T00:00:00Z', 0, 'Ignored', 'E:\\Custom\\Folder');
  });
  try {
    assert.deepEqual(readItch(file), [
      { ref: '1', name: 'By Location', cover: null, size: 1024, installed: true, installDir: path.join('D:\\Games', 'By Location') },
      { ref: '2', name: 'By Custom Folder', cover: null, size: null, installed: true, installDir: 'E:\\Custom\\Folder' },
    ]);
  } finally { clean(); }
});

test('itch: the newest finished cave counts, and unfinished ones don\'t', () => {
  const { file, clean } = makeDb(db => {
    profile(db);
    db.prepare('INSERT INTO install_locations (id, path) VALUES (?, ?)').run('loc', 'D:\\Games');
    game(db, 1, 'Moved');
    key(db, 1, 1);
    cave(db, 'old', 1, '2026-01-01T00:00:00Z', 100, 'Old', '', 'loc');
    cave(db, 'new', 1, '2026-03-01T00:00:00Z', 200, 'New', '', 'loc');
    cave(db, 'half', 1, null, 5, 'Half', '', 'loc'); // unfinished: ignored once one is finished
  });
  try {
    const [got] = readItch(file);
    assert.equal(got.installed, true);
    assert.equal(got.installDir, path.join('D:\\Games', 'New'));
    assert.equal(got.size, 200);
  } finally { clean(); }
});

test('itch: an unfinished install shows its folder, not installed', () => {
  const { file, clean } = makeDb(db => {
    profile(db);
    db.prepare('INSERT INTO install_locations (id, path) VALUES (?, ?)').run('loc', 'D:\\Games');
    game(db, 1, 'Downloading');
    key(db, 1, 1);
    cave(db, 'c1', 1, null, 10, 'Downloading', '', 'loc');
  });
  try {
    assert.deepEqual(readItch(file), [
      { ref: '1', name: 'Downloading', cover: null, size: null, installed: false, unfinishedDir: path.join('D:\\Games', 'Downloading') },
    ]);
  } finally { clean(); }
});

test('itch: a free game that is still downloading shows its folder too', () => {
  const { file, clean } = makeDb(db => {
    profile(db);
    game(db, 1, 'Free Download'); // no key
    cave(db, 'c1', 1, null, 0, 'Free Download', 'D:\\Games\\Free Download');
  });
  try {
    assert.deepEqual(readItch(file), [
      { ref: '1', name: 'Free Download', cover: null, size: null, installed: false, unfinishedDir: 'D:\\Games\\Free Download' },
    ]);
  } finally { clean(); }
});

const download = (db, id, gameId, { started = '2026-12-27T18:20:46.0403576Z', finished = null, error = null, discarded = 0, folder = 'D:\\Games\\itchio\\early-shift' } = {}) => db.prepare('INSERT INTO downloads (id, game_id, reason, position, started_at, finished_at, error, install_folder, discarded) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(id, gameId, 'install', 1, started, finished, error, folder, discarded);

test('itch: a first install has no cave yet, only a download', () => {
  const { file, clean } = makeDb(db => {
    profile(db);
    game(db, 1, 'Early Shift'); // free: no key
    game(db, 2, 'Given Up');
    game(db, 3, 'Updating');
    download(db, 'a', 1);
    download(db, 'b', 2, { discarded: 1 });
    cave(db, 'c3', 3, '2026-02-01T00:00:00Z', 50, 'Updating', 'D:\\Games\\Updating');
    download(db, 'c', 3, { folder: 'D:\\Games\\Updating' });
  });
  try {
    const list = readItch(file);
    assert.deepEqual(list.map(g => [g.name, g.installed, g.unfinishedDir]), [['Early Shift', false, 'D:\\Games\\itchio\\early-shift'], ['Updating', true, undefined]]);
    assert.deepEqual(readGoing(file).sort(), ['1', '3']);
  } finally { clean(); }
});

test('itch: how an install is doing', () => {
  const start = Date.parse('2026-12-27T18:20:40Z');
  const { file, clean } = makeDb(db => {
    download(db, 'a', 1);
    download(db, 'b', 2, { started: null });
    download(db, 'c', 3, { finished: '2026-12-27T18:21:00Z', error: 'no space' });
    download(db, 'd', 4, { finished: '2026-12-27T18:21:00Z' });
    cave(db, 'c4', 4, '2026-12-27T18:21:00Z', 50, 'x', 'D:\\x');
    download(db, 'e', 6, { started: '2026-12-20T00:00:00Z', finished: '2026-12-20T00:01:00Z', error: 'an earlier try' });
  });
  try {
    assert.deepEqual(['1', '2', '3', '4', '5', '6'].map(ref => (readProgress(ref, start, file) || {}).state), ['downloading', 'queued', 'cancelled', 'installed', undefined, undefined]);
    assert.equal(readProgress('x', start, file), null);
    assert.equal(readProgress('1', start, path.join(path.dirname(file), 'nothing.db')), null);
    assert.deepEqual(readGoing(path.join(path.dirname(file), 'nothing.db')), []);
  } finally { clean(); }
});

test('itch: an installed game without a key is still owned', () => {
  const { file, clean } = makeDb(db => {
    profile(db);
    game(db, 1, 'Free Game'); // free games on itch have no key
    cave(db, 'c1', 1, '2026-02-01T00:00:00Z', 50, 'Free Game', 'C:\\Games\\Free Game');
  });
  try {
    const [got] = readItch(file);
    assert.equal(got.ref, '1');
    assert.equal(got.installed, true);
    assert.equal(got.installDir, 'C:\\Games\\Free Game');
    assert.equal(Object.hasOwn(got, 'access'), false); // 'own' is the store's default
  } finally { clean(); }
});

test('itch: game ids are digits only', () => {
  assert.equal(ID.test('123'), true);
  assert.equal(ID.test('a1'), false);
  assert.equal(ID.test(''), false);
});

test('itch: no database says the app isn\'t here', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glm-itch-'));
  try {
    assert.throws(() => readItch(path.join(dir, 'nothing.db')), /isn't on this PC, or hasn't been opened yet/);
  } finally { fs.rmSync(dir, { recursive: true }); }
});

test('itch: no profile asks to sign in', () => {
  const { file, clean } = makeDb(() => {});
  try {
    assert.throws(() => readItch(file), /Sign in to the itch app, open your library there, and rescan/);
  } finally { clean(); }
});

test('itch: a database it can\'t read says so, with the real error kept', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glm-itch-'));
  const file = path.join(dir, 'butler.db');
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  db.prepare('INSERT INTO profiles (id, last_connected) VALUES (?, ?)').run(1, '2026-01-01T00:00:00Z');
  db.exec('ALTER TABLE games DROP COLUMN still_cover_url'); // a new version of itch changed it
  db.close();
  try {
    assert.throws(() => readItch(file), err => {
      assert.equal(err.message, "The itch app's list couldn't be read. A new version of itch may have changed it.");
      assert.ok(err.detail, 'the real error is kept for the log');
      return true;
    });
  } finally { fs.rmSync(dir, { recursive: true }); }
});

test('itch: the extension never names or reads the profiles\' key column', () => {
  const dir = path.join(__dirname, '..', 'extensions', 'itch-library');
  const files = fs.readdirSync(dir).filter(name => fs.statSync(path.join(dir, name)).isFile());
  assert.ok(files.length > 0);
  for (const name of files) {
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    assert.equal(text.includes('api_key'), false, `${name} mentions the key column`);
  }
});
