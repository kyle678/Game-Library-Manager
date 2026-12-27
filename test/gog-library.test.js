const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { readGog, readProgress, readGoing, ID } = require('../extensions/gog-library/gog-files');

// The columns the extension reads. ProductAuthorizations holds Galaxy's client
// secrets: it's here only to prove the reader never reads it.
const SCHEMA = `
CREATE TABLE LibraryReleases (id INTEGER PRIMARY KEY, userId INTEGER, releaseKey TEXT);
CREATE TABLE LicensedReleases (libraryId INTEGER, isOwned INTEGER);
CREATE TABLE ReleaseProperties (releaseKey TEXT, isDlc INTEGER, isVisibleInLibrary INTEGER);
CREATE TABLE GamePieceTypes (id INTEGER PRIMARY KEY, type TEXT);
CREATE TABLE GamePieces (releaseKey TEXT, gamePieceTypeId INTEGER, userId INTEGER, value TEXT);
CREATE TABLE InstalledBaseProducts (productId INTEGER, installationPath TEXT);
CREATE TABLE BaseModificationTargets (productId INTEGER, languageId INTEGER, installationPath TEXT, buildId INTEGER, branch TEXT);
CREATE TABLE ProductAuthorizations (id INTEGER PRIMARY KEY, clientSecret TEXT);
`;

// The piece type ids on one PC; another PC numbers them differently, and the
// reader finds the types by their names.
const T = { title: 11, originalTitle: 12, meta: 13, originalMeta: 14, originalImages: 15, osCompatibility: 16 };

/** Builds a small galaxy-2.0.db in a temporary folder; returns the file and a cleanup function. */
function makeDb(build) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glm-gog-'));
  const file = path.join(dir, 'galaxy-2.0.db');
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  for (const [type, id] of Object.entries(T)) {
    db.prepare('INSERT INTO GamePieceTypes (id, type) VALUES (?, ?)').run(id, type);
  }
  build(db);
  db.close();
  return { file, clean: () => fs.rmSync(dir, { recursive: true }) };
}

const release = (db, id, userId, releaseKey) => db.prepare('INSERT INTO LibraryReleases (id, userId, releaseKey) VALUES (?, ?, ?)').run(id, userId, releaseKey);
const license = (db, libraryId, isOwned) => db.prepare('INSERT INTO LicensedReleases (libraryId, isOwned) VALUES (?, ?)').run(libraryId, isOwned);
const properties = (db, releaseKey, isDlc, isVisibleInLibrary) => db.prepare('INSERT INTO ReleaseProperties (releaseKey, isDlc, isVisibleInLibrary) VALUES (?, ?, ?)').run(releaseKey, isDlc, isVisibleInLibrary);
const piece = (db, releaseKey, type, value, userId = 1) => db.prepare('INSERT INTO GamePieces (releaseKey, gamePieceTypeId, userId, value) VALUES (?, ?, ?, ?)').run(releaseKey, T[type], userId, value);
const installed = (db, productId, dir = 'C:\\Games\\Something') => db.prepare('INSERT INTO InstalledBaseProducts (productId, installationPath) VALUES (?, ?)').run(productId, dir);

test('gog: owned games are listed, and not owned, other stores and odd keys are not', () => {
  const { file, clean } = makeDb(db => {
    release(db, 1, 1, 'gog_123'); license(db, 1, 1);
    piece(db, 'gog_123', 'title', '{"title":"Mine"}');
    release(db, 2, 1, 'gog_456'); license(db, 2, 0); // not owned, and nothing installed
    piece(db, 'gog_456', 'title', '{"title":"Not mine"}');
    release(db, 3, 1, 'steam_789'); license(db, 3, 1); // a game of another store
    piece(db, 'steam_789', 'title', '{"title":"Theirs"}');
    release(db, 4, 1, 'gog_abc'); license(db, 4, 1); // not digits after 'gog_'
    piece(db, 'gog_abc', 'title', '{"title":"Odd key"}');
  });
  try {
    assert.deepEqual(readGog(file), [
      { ref: '123', name: 'Mine', genres: [], cover: null, hero: null, installed: false, size: null },
    ]);
  } finally { clean(); }
});

test('gog: DLC and hidden games are left out, a hidden one when installed too', () => {
  const { file, clean } = makeDb(db => {
    release(db, 1, 1, 'gog_100'); license(db, 1, 1);
    properties(db, 'gog_100', 1, 1); // DLC
    piece(db, 'gog_100', 'title', '{"title":"DLC"}');
    release(db, 2, 1, 'gog_200'); license(db, 2, 1);
    properties(db, 'gog_200', 0, 0); // hidden, and not installed
    piece(db, 'gog_200', 'title', '{"title":"Hidden"}');
    release(db, 3, 1, 'gog_300'); license(db, 3, 1);
    properties(db, 'gog_300', 0, 0); // hidden, but installed: listed
    piece(db, 'gog_300', 'title', '{"title":"Hidden but installed"}');
    installed(db, 300, 'C:\\Games\\Hidden but installed');
    release(db, 4, 1, 'gog_400'); license(db, 4, 1);
    // no ReleaseProperties row: counts as visible
    piece(db, 'gog_400', 'title', '{"title":"No properties"}');
    release(db, 5, 1, 'gog_500'); license(db, 5, 1);
    properties(db, 'gog_500', -1, -1); // not known: counts as visible
    piece(db, 'gog_500', 'title', '{"title":"Unknown"}');
  });
  try {
    assert.deepEqual(readGog(file).map(g => g.ref), ['300', '400', '500']);
  } finally { clean(); }
});

test('gog: several users of one game are one entry', () => {
  // As long as Galaxy's real ones: too big for a JavaScript number.
  const [one, two] = [51234567890123456n, 51234567890123457n];
  const { file, clean } = makeDb(db => {
    release(db, 1, one, 'gog_777'); license(db, 1, 1);
    release(db, 2, two, 'gog_777'); license(db, 2, 1);
    piece(db, 'gog_777', 'title', '{"title":"Shared"}', one);
    piece(db, 'gog_777', 'title', '{"title":"Shared"}', two);
  });
  try {
    assert.deepEqual(readGog(file), [
      { ref: '777', name: 'Shared', genres: [], cover: null, hero: null, installed: false, size: null },
    ]);
  } finally { clean(); }
});

test('gog: the name falls back from title to originalTitle, the genres from meta to originalMeta', () => {
  const { file, clean } = makeDb(db => {
    release(db, 1, 1, 'gog_800'); license(db, 1, 1);
    piece(db, 'gog_800', 'originalTitle', '{"title":"Old Name"}'); // no title piece
    release(db, 2, 1, 'gog_801'); license(db, 2, 1);
    piece(db, 'gog_801', 'title', '{"title":"New Name"}');
    piece(db, 'gog_801', 'meta', '{"genres":["Role-playing (RPG)","Indie"]}');
    release(db, 3, 1, 'gog_802'); license(db, 3, 1);
    piece(db, 'gog_802', 'title', '{"title":"Another"}');
    piece(db, 'gog_802', 'originalMeta', '{"genres":["Indie"]}'); // no meta piece
    release(db, 4, 1, 'gog_803'); license(db, 4, 1);
    piece(db, 'gog_803', 'title', '{"title": '); // broken JSON: counts as missing
    piece(db, 'gog_803', 'originalTitle', '{"title":"Rescued"}');
    release(db, 5, 1, 'gog_804'); license(db, 5, 1);
    // no title piece at all: skipped, and the rest of the list is fine
  });
  try {
    const list = readGog(file);
    assert.deepEqual(list.map(g => [g.ref, g.name, g.genres]), [
      ['800', 'Old Name', []],
      ['801', 'New Name', ['Role-playing (RPG)', 'Indie']],
      ['802', 'Another', ['Indie']],
      ['803', 'Rescued', []],
    ]);
  } finally { clean(); }
});

test('gog: uninstalled games are listed only when they are for Windows', () => {
  const { file, clean } = makeDb(db => {
    release(db, 1, 1, 'gog_900'); license(db, 1, 1);
    piece(db, 'gog_900', 'title', '{"title":"For Windows"}');
    piece(db, 'gog_900', 'osCompatibility', '{"supported":[{"name":"Windows","slug":"windows","versions":null}]}');
    release(db, 2, 1, 'gog_901'); license(db, 2, 1);
    piece(db, 'gog_901', 'title', '{"title":"For macOS only"}');
    piece(db, 'gog_901', 'osCompatibility', '{"supported":[{"name":"macOS","slug":"macos","versions":null}]}');
    release(db, 3, 1, 'gog_902'); license(db, 3, 1);
    piece(db, 'gog_902', 'title', '{"title":"Empty list"}');
    piece(db, 'gog_902', 'osCompatibility', '{"supported":[]}'); // empty: counts as for every system
    release(db, 4, 1, 'gog_903'); license(db, 4, 1);
    piece(db, 'gog_903', 'title', '{"title":"No compatibility piece"}');
    release(db, 5, 1, 'gog_904'); license(db, 5, 1);
    piece(db, 'gog_904', 'title', '{"title":"Installed anyway"}');
    piece(db, 'gog_904', 'osCompatibility', '{"supported":[{"name":"macOS","slug":"macos","versions":null}]}');
    installed(db, 904, 'C:\\Games\\Installed anyway');
  });
  try {
    assert.deepEqual(readGog(file).map(g => g.ref), ['900', '902', '903', '904']);
  } finally { clean(); }
});

test('gog: installed games show their folder, owned or not', () => {
  const { file, clean } = makeDb(db => {
    release(db, 1, 1, 'gog_1000'); license(db, 1, 1); // owned and installed
    piece(db, 'gog_1000', 'title', '{"title":"Mine, installed"}');
    installed(db, 1000, 'C:\\Games\\Mine');
    release(db, 2, 1, 'gog_1001'); license(db, 2, 0); // not owned, installed
    piece(db, 'gog_1001', 'title', '{"title":"Theirs, installed"}');
    installed(db, 1001, 'C:\\Games\\Theirs');
    // no LibraryReleases row at all: installed, and nothing owned
    piece(db, 'gog_1002', 'title', '{"title":"From nowhere"}');
    installed(db, 1002, null); // installed, but the path is missing
  });
  try {
    assert.deepEqual(readGog(file), [
      { ref: '1000', name: 'Mine, installed', genres: [], cover: null, hero: null, installed: true, size: null, installDir: 'C:\\Games\\Mine' },
      { ref: '1001', name: 'Theirs, installed', genres: [], cover: null, hero: null, installed: true, size: null, access: 'none', installDir: 'C:\\Games\\Theirs' },
      { ref: '1002', name: 'From nowhere', genres: [], cover: null, hero: null, installed: true, size: null, access: 'none' },
    ]);
  } finally { clean(); }
});

test('gog: pictures only from GOG\'s image server, and none with { left in', () => {
  const { file, clean } = makeDb(db => {
    release(db, 1, 1, 'gog_1100'); license(db, 1, 1);
    piece(db, 'gog_1100', 'title', '{"title":"With pictures"}');
    piece(db, 'gog_1100', 'originalImages', '{"background":"https://images.gog.com/abc_glx_bg_top_padding_7.webp?namespace=gamesdb","squareIcon":"https://images.gog.com/sq.png","verticalCover":"https://images.gog.com/abc_glx_vertical_cover.webp?namespace=gamesdb"}');
    release(db, 2, 1, 'gog_1101'); license(db, 2, 1);
    piece(db, 'gog_1101', 'title', '{"title":"Wrong pictures"}');
    piece(db, 'gog_1101', 'originalImages', '{"verticalCover":"https://example.com/cover.webp","background":"https://images.gog.com/{width}_bg.webp"}');
    release(db, 3, 1, 'gog_1102'); license(db, 3, 1);
    piece(db, 'gog_1102', 'title', '{"title":"No pictures piece"}');
  });
  try {
    assert.deepEqual(readGog(file), [
      { ref: '1100', name: 'With pictures', genres: [], cover: 'https://images.gog.com/abc_glx_vertical_cover.webp?namespace=gamesdb', hero: 'https://images.gog.com/abc_glx_bg_top_padding_7.webp?namespace=gamesdb', installed: false, size: null },
      { ref: '1101', name: 'Wrong pictures', genres: [], cover: null, hero: null, installed: false, size: null },
      { ref: '1102', name: 'No pictures piece', genres: [], cover: null, hero: null, installed: false, size: null },
    ]);
  } finally { clean(); }
});

test('gog: product ids are digits only', () => {
  assert.equal(ID.test('123'), true);
  assert.equal(ID.test('a1'), false);
  assert.equal(ID.test(''), false);
});

test('gog: no database says Galaxy isn\'t here', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glm-gog-'));
  try {
    assert.throws(() => readGog(path.join(dir, 'nothing.db')), /isn't on this PC, or hasn't been opened yet/);
  } finally { fs.rmSync(dir, { recursive: true }); }
});

test('gog: a database it can\'t read says so, with the real error kept', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glm-gog-'));
  const file = path.join(dir, 'galaxy-2.0.db');
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  db.prepare('INSERT INTO GamePieceTypes (id, type) VALUES (?, ?)').run(1, 'title');
  db.exec('ALTER TABLE LicensedReleases DROP COLUMN isOwned'); // a new version of Galaxy changed it
  db.close();
  try {
    assert.throws(() => readGog(file), err => {
      assert.equal(err.message, "GOG Galaxy's list couldn't be read. A new version of Galaxy may have changed it.");
      assert.ok(err.detail, 'the real error is kept for the log');
      return true;
    });
  } finally { fs.rmSync(dir, { recursive: true }); }
});

test('gog: a game Galaxy is still installing', () => {
  const going = (db, id, dir) => db.prepare('INSERT INTO BaseModificationTargets (productId, languageId, installationPath, buildId, branch) VALUES (?, 16, ?, 51234567890123456, NULL)').run(id, dir);
  const { file, clean } = makeDb(db => {
    for (const [n, id] of [[1, 10], [2, 20], [3, 30]]) {
      release(db, n, 1, `gog_${id}`); license(db, n, 1);
      piece(db, `gog_${id}`, 'title', `{"title":"Game ${id}"}`);
    }
    going(db, 10, 'D:\\GOG\\Ten'); // a first install
    installed(db, 20, 'D:\\GOG\\Twenty'); going(db, 20, 'D:\\GOG\\Twenty'); // an update
  });
  try {
    assert.deepEqual(readGog(file).map(g => [g.ref, g.installed, g.installDir, g.unfinishedDir]), [
      ['10', false, undefined, 'D:\\GOG\\Ten'], ['20', true, 'D:\\GOG\\Twenty', undefined], ['30', false, undefined, undefined]]);
    assert.deepEqual(readGoing(file).sort(), ['10', '20']);
    assert.deepEqual(['10', '20', '30', 'x'].map(ref => readProgress(ref, file)), [{ state: 'downloading' }, { state: 'downloading' }, null, null]);
    const db = new DatabaseSync(file);
    db.exec("DELETE FROM BaseModificationTargets; INSERT INTO InstalledBaseProducts VALUES (10, 'D:\\GOG\\Ten')");
    db.close();
    assert.deepEqual(readProgress('10', file), { state: 'installed' });
    assert.deepEqual(readGoing(file), []);
  } finally { clean(); }
});

test('gog: the table with the client secrets is never read', () => {
  const { file, clean } = makeDb(db => {
    db.prepare('INSERT INTO ProductAuthorizations (id, clientSecret) VALUES (?, ?)').run(1, 'a-secret-that-must-never-appear');
    release(db, 1, 1, 'gog_1200'); license(db, 1, 1);
    piece(db, 'gog_1200', 'title', '{"title":"Fine"}');
  });
  try {
    const list = readGog(file);
    assert.equal(list.length, 1);
    assert.equal(JSON.stringify(list).includes('a-secret-that-must-never-appear'), false);
  } finally { clean(); }
});

test('gog: the extension never names or reads the client secrets', () => {
  const dir = path.join(__dirname, '..', 'extensions', 'gog-library');
  const files = fs.readdirSync(dir).filter(name => fs.statSync(path.join(dir, name)).isFile());
  assert.ok(files.length > 0);
  for (const name of files) {
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    assert.equal(text.includes('clientSecret'), false, `${name} mentions the client secret column`);
    assert.equal(text.includes('ProductAuthorizations'), false, `${name} mentions the secrets table`);
  }
});
