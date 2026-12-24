const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const bnet = require('../extensions/battlenet-library/battlenet-files');
const { BattleNetDownloads } = require('../extensions/battlenet-library/downloads');
const ea = require('../extensions/ea-library/ea-files');
const { clean } = require('../extensions/ea-library/catalog');
const eaDownloads = require('../extensions/ea-library/downloads');

const HASH = n => String(n).repeat(32).slice(0, 32);
const LOG = `I 1 [CatalogManager] {Main} Loaded initial catalog: hash=${HASH('a')}
D 1 [GSAccountProvider] {Main} Received AccountLevelInfo for account. entityId=1 accountLevelInfo=|licenses:|id=999|:licenses
D 1 [GSAccountProvider] {Main} Received AccountLevelInfo for account. entityId=1 accountLevelInfo=|licenses:|id=10|id=11|:licenses|country=X
D 1 [GSAccountProvider] {Main} Received program level info. programId=FREE programLevelInfo=|program=5
D 1 [GSAccountProvider] {Main} Received program level info. programId=PAID programLevelInfo=|program=6|licenses:|id=20|:licenses`;

const add = (id, type = 'retail') => ({ add_product: { product_id: { id, type } } });
const part = (program, rules, base = {}) => ({
  strings: { default: { [`${program}#NAME`]: `Game ${program}` } },
  files: { default: { ART: { hash: HASH('b') } } },
  products: [{ id: program, base: { program_id: program, name: `${program}#NAME`, key_art: 'ART', types: { retail: { uid: program.toLowerCase() } }, ...base } }],
  program_configuration: { [program]: rules },
});

test('Battle.net: the last sign-in in a log counts', () => {
  const log = bnet.parseLog(LOG);
  assert.deepEqual([...log.licenses], [10, 11, 20]);
  assert.deepEqual([...log.programs], ['FREE', 'PAID']);
  assert.equal(log.catalog, HASH('a'));
});

test('Battle.net: a condition that is not known is never taken as met', () => {
  const account = bnet.parseLog(LOG);
  assert.equal(bnet.matches({ license_id: [1, 20] }, account), true);
  assert.equal(bnet.matches({ license_id: 1 }, account), false);
  assert.equal(bnet.matches({ moon_phase: 'full' }, account), null);
  assert.equal(bnet.matches({ not: { moon_phase: 'full' } }, account), null);
  assert.equal(bnet.matches({ any_of: [{ moon_phase: 'full' }, { license_id: 20 }] }, account), true);
  assert.equal(bnet.matches({ all_of: [{ moon_phase: 'full' }, { license_id: 20 }] }, account), null);
});

test('Battle.net: only games the account has a license for, without betas', () => {
  const account = bnet.parseLog(LOG);
  const games = bnet.ownedGames([
    part('PAID', { run_each_rule: [{ actions: [add('PAID')], match: { any_of: [{ license_id: 20 }, { igr: true }] } }, { actions: [add('PAID', 'beta')], match: { license_id: 10 } }] }),
    part('BETA', { run_each_rule: [{ actions: [add('BETA', 'beta')], match: { license_id: 10 } }] }),
    part('NOT', { run_each_rule: [{ actions: [add('NOT')], match: { license_id: 30 } }] }),
    part('ALL', { run_each_rule: [{ actions: [add('ALL')] }] }),
    part('FREE', { run_each_rule: [{ actions: [{ run_first_rule: [{ actions: [add('OTHER')], match: { license_id: 1 } }, { actions: [add('FREE')] }] }], match: { game_account: { program_id: 'FREE' } } }] }, { misc_flags: ['play_for_free'], types: { retail: {} } }),
  ], account);
  assert.deepEqual(games.map(g => [g.ref, g.name, g.free, g.uids[0]]), [['PAID', 'Game PAID', false, 'paid'], ['FREE', 'Game FREE', true, 'free']]);
  assert.equal(games[0].cover, HASH('b'));
});

test('Battle.net: installed products and their folders are read', () => {
  const field = (n, value) => (typeof value === 'number' ? Buffer.from([n << 3, value]) : Buffer.concat([Buffer.from([(n << 3) | 2, value.length]), Buffer.from(value)]));
  const product = (uid, installed) => field(1, Buffer.concat([
    field(1, uid), field(3, field(1, 'D:/Games/One')),
    field(4, Buffer.concat([field(1, field(1, installed)), field(4, Buffer.concat([field(4, 100), field(5, 40)]))])),
  ]));
  const products = bnet.parseProducts(Buffer.concat([product('one', 1), product('two', 0)]));
  assert.deepEqual(products.get('one'), { dir: 'D:\\Games\\One', installed: true, total: 100, remaining: 40 });
  assert.equal(products.get('two').installed, false);
  assert.throws(() => bnet.parseProducts(Buffer.from([0x0f, 1, 2])));
});

test('Battle.net: a download is followed from its log and what is written', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glm-bnet-'));
  const file = path.join(dir, 'battle.net-20261224T055945.1.log');
  const line = (time, rest) => `D 2026-12-24 ${time}.123456 [ProductState] {Main} InstallState (game): ${rest}\n`;
  const meter = { value: 1000, written() { return this.value; }, stop() {} };
  const downloads = new BattleNetDownloads(dir, meter);
  const since = Date.parse('2026-12-24T06:00:00Z');
  fs.writeFileSync(file, line('05:00:00', 'currentOperationStatus=Running bytesToDownload=5 updatesToApplySize=5 progress=0.5'));
  assert.equal(await downloads.progress('game', since), null);
  fs.appendFileSync(file, line('06:00:10', 'currentOperationStatus=Running bytesToDownload=1000 updatesToApplySize=2000 downloadRate=9 progress=0.1'));
  await downloads.progress('game', since);
  meter.value += 800;
  assert.deepEqual(await downloads.progress('game', since), { state: 'downloading', done: 500, total: 1000 });
  fs.appendFileSync(file, line('06:01:00', 'currentOperationStatus=Paused') + line('06:01:01', ''));
  assert.equal((await downloads.progress('game', since)).state, 'paused');
  fs.appendFileSync(file, line('06:02:00', 'currentOperation=Uninstall currentOperationStatus=Running progress=0'));
  assert.equal((await downloads.progress('game', since)).state, 'cancelled');
  fs.rmSync(dir, { recursive: true });
});

test('EA: the last list in the log counts, without add-ons', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'glm-ea-')), 'ea.log');
  const info = slug => `\t(x::InstallStore::updateInfos)\tIS update: set installInfo for softwareId=[a] baseSlug=[${slug}] installedStatus=[NotInstalled]`;
  const offer = (id, slug) => `\t(x::getGameStatusV2)\tofferId=[${id}] slug=[${slug}]`;
  fs.writeFileSync(file, ['InstallStore::updateInfos() called with [1] infos.', info('sold-game'), offer('OFR.1', 'sold-game'),
    'InstallStore::updateInfos() called with [0] infos.', 'InstallStore::updateInfos() called with [4] infos.', info('my-game'), info('my-game'), info(''), info('no-offer'),
    offer('OFR.2', 'my-game'), offer('OFR.3', 'my-game-add-on'),
    'InstallStore::updateInfos() called with [4] infos.', info('no-offer')].join('\r\n'));
  assert.deepEqual(await ea.readLog(file), [{ slug: 'my-game', offerId: 'OFR.2' }]);
  assert.equal(await ea.readLog(`${file}.none`), null);
  fs.rmSync(path.dirname(file), { recursive: true });
});

test('EA: catalog answers, installed games and install states are read', () => {
  assert.deepEqual(clean({ title: 'My  Game™\n', genres: [{ name: 'Shooter' }], packArt: { aspect9x16Image: { path: 'https://x/a.jpg' } }, keyArt: { aspect16x9Image: null }, systemRequirements: [{ platform: 'PC', minimum: '<b>Memory:</b> 8GB<br>\n<b>Hard-drive space:</b> 50GB<br>' }] }),
    { name: 'My Game™', genres: ['Shooter'], cover: 'https://x/a.jpg', hero: null, size: 50 * 1024 ** 3 });
  assert.equal(clean(null), null);
  assert.deepEqual(ea.parseRegistry('HKEY_LOCAL_MACHINE\\SOFTWARE\\EA Games\\My Game\r\n    DisplayName    REG_SZ    My Game\r\n    Install Dir    REG_SZ    D:\\Games\\My Game\\\r\n'), [{ name: 'My Game', dir: 'D:\\Games\\My Game' }]);
  const line = status => `  1\t[2026-10-26T10:00:00.000Z]\tPID: 1\tIS update: set installInfo for softwareId=[a] baseSlug=[my-game] installedStatus=[${status}]`;
  assert.deepEqual(eaDownloads.parseLine(line('Installed')), { slug: 'my-game', at: Date.parse('2026-10-26T10:00:00Z'), state: 'installed' });
  const programs = (name, by) => `HKEY_LOCAL_MACHINE\\X\\{1}\r\n    DisplayName    REG_SZ    ${name}\r\n    InstallLocation    REG_SZ    D:\\Games\\${name}\\\r\n    UninstallString    REG_SZ    "C:\\${by}\\${name}\\Cleanup.exe" uninstall_game\r\n`;
  assert.deepEqual(ea.parsePrograms(`\r\n${programs('Mine', 'EAInstaller')}\r\n${programs('Other', 'Else')}`), [{ name: 'Mine', dir: 'D:\\Games\\Mine' }]);
});

test('EA: a download is followed from its log', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'glm-ea-')), 'ea.log');
  const log = (time, text) => fs.appendFileSync(file, `  1\t[2026-12-24T${time}.000Z]\tPID: 1\t${text}\r\n`);
  const status = (time, value) => log(time, `IS update: set installInfo for softwareId=[a] baseSlug=[my-game] installedStatus=[${value}]`);
  const got = (time, done, rate, left) => log(time, `received download progress downloaded = [${done}], Kb/s = [${rate}], timeRemaining = [${left}], offer = [OFR.2]`);
  const meter = { value: 1000, written() { return this.value; }, stop() {} };
  const downloads = new eaDownloads.EaDownloads(file, async () => true, meter);
  const since = Date.parse('2026-12-24T06:00:00Z');
  const now = () => downloads.progress({ slug: 'my-game', offerId: 'OFR.2' }, since);
  status('05:00:00', 'Active'); // an earlier try
  status('06:00:01', 'NotInstalled'); // the EA app starts
  assert.equal(await now(), null);
  status('06:00:10', 'Active');
  got('06:00:11', 0, '0.0', '0.0');
  assert.deepEqual(await now(), { state: 'downloading', done: null, total: null });
  got('06:00:12', 1000000, '1000.0', '3.0');
  assert.deepEqual(await now(), { state: 'downloading', done: 1000000, total: 4000000 });
  meter.value += 500000; // the log is quiet: its last line is long ago
  assert.equal((await now()).done, 1500000);
  meter.value += 9000000;
  assert.equal((await now()).done, 3960000);
  status('06:01:00', 'NotInstalled');
  assert.equal((await now()).state, 'cancelled');
  status('06:02:00', 'Active');
  status('06:03:00', 'Installed');
  assert.equal((await now()).state, 'installed');
  fs.rmSync(path.dirname(file), { recursive: true });
});
