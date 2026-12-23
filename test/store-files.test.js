const test = require('node:test');
const assert = require('node:assert/strict');
const steamFiles = require('../extensions/steam-library/steam-files');
const { ownedGames: steamOwned, artworkUrls } = require('../extensions/steam-library/owned');
const epicFiles = require('../extensions/epic-library/epic-files');
const { isTestName } = require('../extensions/_stores/tests');

const { parseShard } = require('../src/steam-appinfo');

const ME = 123456;
const RELATIVE = 654321;

/** A license cache as Steam writes it, for made-up accounts. */
function licenseCache(accountId, licenses) {
  const varint = (n) => { const out = []; let v = BigInt(n); do { out.push(Number(v & 127n) | (v > 127n ? 128 : 0)); v >>= 7n; } while (v); return out; };
  const body = [0x08, 1];
  for (const l of licenses) {
    const m = [0x08, ...varint(l.packageId), 0x15, 0, 0, 0, 0, 0x38, ...varint(l.flags || 0), 0x60, ...varint(l.ownerId)];
    body.push(0x12, ...varint(m.length), ...m);
  }
  body.push(1, 2, 3, 4); // checksum
  const stream = new steamFiles.UniformRandomStream(accountId);
  return Buffer.from(body.map(b => b ^ stream.int(32, 126)));
}

test('licenses keep their owner', () => {
  const list = [{ packageId: 10, ownerId: ME }, { packageId: 20, ownerId: RELATIVE, flags: 512 }];
  const read = steamFiles.parseLicenses(licenseCache(ME, list), ME);
  assert.deepEqual(read.map(l => [l.packageId, l.ownerId, l.flags]), [[10, ME, 0], [20, RELATIVE, 512]]);
});

test('a license file that does not fit is refused, not guessed at', () => {
  const file = licenseCache(ME, [{ packageId: 10, ownerId: ME }]);
  assert.throws(() => steamFiles.parseLicenses(file, ME + 1), steamFiles.SteamFilesError);
  assert.throws(() => steamFiles.parseLicenses(Buffer.alloc(200, 7), ME), steamFiles.SteamFilesError);
  assert.throws(() => steamFiles.parsePackages(Buffer.alloc(64)), steamFiles.SteamFilesError);
  assert.throws(() => parseShard(Buffer.alloc(64), new Set(['1']), new Map()));
});

test('Steam\'s split app details are read, with table entries of any length', () => {
  const u32 = (...n) => { const b = Buffer.alloc(n.length * 4); n.forEach((v, i) => b.writeUInt32LE(v, i * 4)); return b; };
  const text = s => Buffer.from(`${s}\0`);
  const names = Buffer.concat(['appinfo', 'common', 'name'].map(text));
  // { appinfo: { common: { name } } } after a 20-byte checksum
  const body = name => Buffer.concat([Buffer.alloc(20), Buffer.from([0]), u32(0), Buffer.from([0]), u32(1), Buffer.from([1]), u32(2), text(name), Buffer.from([8, 8, 8])]);
  const bodies = [body('First'), body('Second')];
  const entry = (id, offset, length, extra) => Buffer.concat([u32(id, offset, length, extra), Buffer.alloc(extra)]);
  const table = Buffer.concat([entry(10, 0, bodies[0].length, 66), entry(20, bodies[0].length, bodies[1].length, 64)]);
  const data = Buffer.concat(bodies);
  const file = Buffer.concat([u32(0x0756442a, 1, 0, 256, 2, table.length, 3, names.length, data.length, 0, 0), table, names, data]);
  const apps = new Map();
  parseShard(file, new Set(['10', '20']), apps);
  assert.deepEqual([...apps], [['10', { name: 'First' }], ['20', { name: 'Second' }]]);
  assert.throws(() => parseShard(file.subarray(0, file.length - 1), new Set(['10']), new Map()));
});

test('Steam: own games show, and the rest is left out with a reason', () => {
  const steam = {
    accountId: ME,
    licenses: [
      { packageId: 1, ownerId: ME, flags: 0 }, { packageId: 2, ownerId: RELATIVE, flags: 0 }, { packageId: 3, ownerId: ME, flags: 8 },
    ],
    packages: new Map([[1, [100, 101, 102, 103]], [2, [100, 200, 201]], [3, [300]]]),
    apps: new Map([
      [100, { name: 'Shared And Mine', type: 'game', genres: { 0: 1, 1: 23 } }], [101, { name: 'My Game DLC', type: 'DLC' }],
      [102, { name: 'My Game: Test Server', type: 'Game' }], [103, { name: 'A Program', type: 'Application' }],
      [200, { name: 'Borrowed', type: 'game' }], [201, { name: 'Borrowed Installed', type: 'game' }], [300, { name: 'Expired', type: 'game' }],
    ]),
    installed: new Map([[201, { dir: 'C:\\x', name: 'Borrowed Installed' }], [400, { dir: 'C:\\y', name: 'No License' }]]),
  };
  const { games, leftOut } = steamOwned(steam, { family: false, tests: false });
  assert.deepEqual(games.map(g => [g.name, g.access]), [['Shared And Mine', 'own'], ['Borrowed Installed', 'family'], ['No License', 'none']]);
  assert.deepEqual(games[0].genres, ['Action', 'Indie']);
  assert.deepEqual(leftOut, { family: ['Borrowed'], tests: ['My Game: Test Server'], software: ['A Program'] });
  assert.equal(steamOwned(steam, { family: true, tests: true }).games.length, 5);
});

test('Steam: artwork addresses use the hashed file when there is one', () => {
  const app = { library_assets_full: { library_capsule: { image: { english: 'abc/library_capsule.jpg' } } } };
  assert.equal(artworkUrls(5, app, 'cover')[0], 'https://shared.steamstatic.com/store_item_assets/steam/apps/5/abc/library_capsule.jpg');
  assert.ok(!artworkUrls(5, { header_image: '../../x.jpg' }, 'cover').some(u => u.includes('..')));
});

test('Epic: the last line about an installation counts', () => {
  const line = o => JSON.stringify(o);
  const installed = epicFiles.parseInstallations([
    line({ version: 1 }), line({ installationId: 'a', complete: true, artifactId: 'Game', dir: 'D:\\E\\Game' }),
    line({ installationId: 'b', complete: true, artifactId: 'Gone', dir: 'D:\\E\\Gone' }), line({ installationId: 'b', deleted: true }),
    line({ installationId: 'c', complete: false, artifactId: 'Half', dir: 'D:\\E\\Half' }), '{"half a li',
  ].join('\n'));
  assert.deepEqual([...installed.keys()], ['Game']);
});

test('Epic: games show, add-ons and programs do not', () => {
  const own = (n, title) => ({ appId: { namespaceId: 'ns', itemId: `i${n}`, appName: `app${n}` }, title, owned: true, tags: [{ groupName: 'genre', name: 'Puzzle' }] });
  const kind = (n, ...paths) => [`i${n}`, { id: `i${n}`, categories: paths.map(path => ({ path })) }];
  const { games, leftOut } = epicFiles.ownedGames({
    items: [own(1, 'Game'), own(2, 'Add-on'), own(3, 'Program'), own(4, 'Game (Test branch)'), own(5, 'New')],
    catalog: new Map([kind(1, 'games', 'applications'), kind(2, 'addons'), kind(3, 'software'), kind(4, 'games')]),
    installed: new Map(),
  }, { tests: false });
  assert.deepEqual(games.map(g => [g.ref, g.name, g.genres]), [['ns:i1:app1', 'Game', ['Puzzle']]]);
  assert.deepEqual(leftOut, { tests: ['Game (Test branch)'], software: ['Program'], unknown: ['New'] });
});

test('test servers are told from games', () => {
  for (const name of ['PUBG: Test Server', 'PlanetSide 2 - Test', 'Chivalry 2 - Public Testing', 'KillingFloor2Beta', 'Some Game Playtest']) assert.ok(isTestName(name), name);
  for (const name of ['Democracy 3', 'The Turing Test', 'Alpha Protocol', 'Greatest Hits', 'Bloons TD 6', 'Contest', 'Betatron']) assert.ok(!isTestName(name), name);
});
