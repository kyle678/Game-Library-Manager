const test = require('node:test');
const assert = require('node:assert/strict');
const { mergeOwned, withoutUnfinished, moveSavedData, nameKey } = require('../src/owned-games');

const item = (ref, name, more = {}) => ({ ref: String(ref), name, genres: [], access: 'own', installed: false, installDir: null, ...more });
const store = (id, games) => ({ id, label: id === 'steam' ? 'Steam' : 'Epic', canUninstall: true, games });
const scanned = (path, name, appid = null) => ({ id: path, path, name, appid, installed: true });

test('names match without case, signs, accents and punctuation', () => {
  assert.equal(nameKey('LEGO® Builder\'s Journey'), nameKey('Lego Builders Journey'));
  assert.notEqual(nameKey('Trine 2'), nameKey('Trine 3'));
  assert.equal(nameKey('原神'), '原神');
});

test('a game owned in two stores is listed once, with both', () => {
  const { owned } = mergeOwned([], [], [store('steam', [item(1, 'Borderlands 2')]), store('epic', [item('a:b:c', 'Borderlands® 2')])]);
  assert.equal(owned.length, 1);
  assert.equal(owned[0].id, 'owned:borderlands2');
  assert.deepEqual(owned[0].stores.map(s => s.store), ['steam', 'epic']);
  assert.equal(owned[0].missingReason, 'not-installed');
});

test('two games with one name in the same store stay apart', () => {
  const { owned } = mergeOwned([], [], [store('steam', [item(1, 'Prey'), item(2, 'Prey')])]);
  assert.deepEqual(owned.map(g => g.id).sort(), ['owned:prey', 'owned:steam:2']);
});

test('installed and remembered games are not listed again', () => {
  const steamGame = scanned('C:\\S\\steamapps\\common\\x', 'Renamed', '7');
  const epicGame = scanned('D:\\Epic\\Limbo', 'limbo folder');
  const gone = { ...scanned('D:\\Old\\Tunic', 'Tunic'), installed: false };
  const { owned } = mergeOwned([steamGame, epicGame], [gone], [
    store('steam', [item(7, 'Original', { installed: true }), item(9, 'Tunic')]),
    store('epic', [item('n:i:a', 'Limbo', { installed: true, installDir: 'd:\\epic\\limbo' })]),
  ]);
  assert.equal(owned.length, 0);
  assert.equal(steamGame.stores[0].installed, true);
  assert.equal(epicGame.stores[0].store, 'epic');
  assert.equal(gone.stores[0].ref, '9');
});

test('a game that is still downloading is not taken for an installed one', () => {
  const games = [{ path: 'D:\\Games\\Half' }, { path: 'D:\\Games\\Whole' }];
  const stores = [store('battlenet', [item('Half', 'Half', { unfinishedDir: 'd:\\games\\half' }), item('Whole', 'Whole', { installed: true, installDir: 'D:\\Games\\Whole' })])];
  assert.deepEqual(withoutUnfinished(games, stores), [games[1]]);
});

test('a copy installed outside the library folders says so', () => {
  const { owned } = mergeOwned([], [], [store('epic', [item('n:i:a', 'Limbo', { installed: true, installDir: 'D:\\Epic\\Limbo' })])]);
  assert.equal(owned[0].missingReason, 'not-scanned');
  assert.equal(owned[0].path, 'D:\\Epic\\Limbo');
});

test('what was saved for an owned game follows it when it is installed', () => {
  const data = {
    favorites: ['owned:limbo', 'C:\\other'],
    hiddenGames: [],
    collections: [{ id: 'c', name: 'Next', gameIds: ['owned:limbo'] }],
    gamesMetadata: { 'owned:limbo': { customName: 'LIMBO!' } },
    customCovers: {},
  };
  const fake = { get: (k, d) => (k in data ? structuredClone(data[k]) : d), set: (k, v) => { data[k] = v; } };
  const game = scanned('D:\\Epic\\Limbo', 'Limbo');
  const { moves } = mergeOwned([game], [], [store('epic', [item('n:i:a', 'Limbo', { installed: true, installDir: game.path })])]);
  assert.deepEqual(moveSavedData(fake, moves), [{ from: 'owned:limbo', to: game.id }]);
  assert.deepEqual(data.favorites, [game.id, 'C:\\other']);
  assert.deepEqual(data.collections[0].gameIds, [game.id]);
  assert.deepEqual(data.gamesMetadata, { [game.id]: { customName: 'LIMBO!' } });
  assert.deepEqual(moveSavedData(fake, moves), []);
});

test('the folder offered for a game installed elsewhere is never a broad one', () => {
  const { libraryFolderFor } = require('../src/owned-games');
  const env = { USERPROFILE: 'C:\\Users\\me', ProgramFiles: 'C:\\Program Files' };
  assert.equal(libraryFolderFor('C:\\Users\\me\\Epic Games\\Game', env), 'C:\\Users\\me\\Epic Games');
  assert.equal(libraryFolderFor('C:\\Users\\me\\Game', env), null);
  assert.equal(libraryFolderFor('C:\\Users\\me\\Downloads\\Game', env), null);
  assert.equal(libraryFolderFor('c:\\program files\\Game', env), null);
  assert.equal(libraryFolderFor('D:\\Game', env), null);
  assert.equal(libraryFolderFor('', env), null);
});
