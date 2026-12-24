const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sources = require('../extensions/game-store/sources');
const { Catalog, mergeGames, markOwned } = require('../extensions/game-store/catalog');

const HOUR = 3600000;
const NOW = Date.parse('2026-12-23T20:00:00Z');

// Shaped like the real answers.
const steamEntry = (appid, name, more = {}) => ({
  appid, name, success: 1, type: 0,
  assets: { asset_url_format: `steam/apps/${appid}/\${FILENAME}?t=1`, library_capsule: 'abc/library_capsule.jpg' },
  best_purchase_option: { final_price_in_cents: '3499', original_price_in_cents: '4999', formatted_final_price: '$34.99', formatted_original_price: '$49.99', discount_pct: 30, active_discounts: [{ discount_end_date: NOW / 1000 + 3600 }] },
  ...more,
});
const deal = (title, steamAppID, salePrice, normalPrice, more = {}) => ({ title, steamAppID, salePrice, normalPrice, storeID: '25', dealID: 'QkLeh%2FTXRtQa54wWFrjJ%3D', steamRatingCount: '100', ...more });
const top = (...items) => ({ response: { ranks: items.map((item, i) => ({ rank: i + 1, appid: item.appid, item })) } });
const freeGame = (title, startDate, endDate, more = {}) => ({
  title, productSlug: 'a-game', keyImages: [{ type: 'OfferImageTall', url: 'https://cdn1.epicgames.com/a/b.jpg' }],
  promotions: { promotionalOffers: [{ promotionalOffers: [{ startDate, endDate, discountSetting: { discountPercentage: 0 } }] }], upcomingPromotionalOffers: [] }, ...more,
});
const freeBody = (...elements) => ({ data: { Catalog: { searchStore: { elements } } } });

test('Steam: prices, free games, and only games', () => {
  const games = sources.parseTopSellers(top(
    steamEntry(10, 'Paid™'),
    steamEntry(20, 'Free', { is_free: true, best_purchase_option: undefined }),
    steamEntry(30, 'Handheld', { type: 10 }),
    steamEntry(40, 'Adult', { content_descriptorids: [1, 3] }),
    steamEntry(50, 'Not out', { best_purchase_option: undefined }),
  ));
  assert.deepEqual(games.map(g => g.appid), ['10', '20', '50']);
  assert.deepEqual(games[0].offer, { store: 'steam', free: false, price: '$34.99', amount: 34.99, was: '$49.99', discount: 30, ends: NOW + HOUR });
  assert.equal(games[0].cover, 'https://shared.steamstatic.com/store_item_assets/steam/apps/10/abc/library_capsule.jpg?t=1');
  assert.equal(games[1].offer.free, true);
  assert.equal(games[2].offer.price, null);
});

test('Epic: deals are read, bad ones dropped', () => {
  const games = sources.parseDeals([
    deal('On sale', '10', '9.99', '19.99'), deal('Full price', null, '19.99', '19.99'),
    deal('No price', '11', '', '1'), deal('Other store', '12', '1', '1', { storeID: '1' }), deal('Bad link', '13', '1', '1', { dealID: 'x&url=http://evil' }), null,
  ]);
  assert.deepEqual(games.map(g => [g.name, g.appid, g.offer.price, g.offer.was, g.offer.discount]),
    [['On sale', '10', '$9.99', '$19.99', 50], ['Full price', null, '$19.99', null, 0]]);
});

test('an answer in another format is an error, an empty list is not', () => {
  for (const [parse, bad] of [
    [sources.parseTopSellers, { response: {} }], [sources.parseTopSellers, { response: { ranks: [{ position: 1 }] } }],
    [sources.parseDeals, { error: 'x' }], [sources.parseDeals, [{ name: 'renamed' }]], [sources.parseFreeGames, { data: {} }], [sources.parseItems, null],
  ]) assert.throws(() => parse(bad), /unexpected answer/);
  assert.deepEqual(sources.parseDeals([]), []);
});

test('Epic: free now, later and over; mystery games are left out', () => {
  const free = sources.parseFreeGames(freeBody(
    freeGame('Now', '2026-12-23T16:00:00Z', '2026-12-24T16:00:00Z'),
    freeGame('Later', '2026-12-24T16:00:00Z', '2026-12-25T16:00:00Z'),
    freeGame('Mystery Game 9', '2026-12-23T16:00:00Z', '2026-12-24T16:00:00Z'),
    { title: 'Not promoted', promotions: null },
  ));
  assert.deepEqual(free.map(g => g.name), ['Now', 'Later']);
  assert.deepEqual(mergeGames({ epicFree: free }, NOW).map(g => g.name), ['Now']);
  assert.deepEqual(mergeGames({ epicFree: free }, NOW + 24 * HOUR).map(g => g.name), ['Later']);
});

test('one entry per game: by app id, else by name', () => {
  const steam = sources.parseTopSellers(top(steamEntry(10, 'EA SPORTS FC™ 27'), steamEntry(20, 'Given Away'), steamEntry(30, 'Twin')));
  const epic = sources.parseDeals([deal('FC 27', '10', '30', '60'), deal('Twin', '31', '5', '5'), deal('Bundle of things', '99', '5', '5'), deal('TWIN', null, '4', '4')]);
  const steamItems = [...sources.parseItems({ response: { store_items: [steamEntry(31, 'Twin')] } })];
  const epicFree = sources.parseFreeGames(freeBody(freeGame('Given away', '2026-12-23T16:00:00Z', '2026-12-24T16:00:00Z'), freeGame('!!!', '2026-12-23T16:00:00Z', '2026-12-24T16:00:00Z')));
  const games = mergeGames({ steam, epic, steamItems, epicFree }, NOW);
  assert.deepEqual(games.map(g => [g.name, g.appid, g.offers.map(o => o.store).join('+')]), [
    ['Given away', '20', 'steam+epic'], ['!!!', null, 'epic'], ['EA SPORTS FC™ 27', '10', 'steam+epic'],
    ['Twin', '31', 'steam+epic'], ['Twin', '30', 'steam+epic'],
  ]);
  assert.equal(new Set(games.map(g => g.key)).size, games.length);
  // Steam couldn't be asked: Epic's games stay, without covers.
  assert.equal(mergeGames({ epic }, NOW).length, 3);
});

test('a discount that ended since shows the full price', () => {
  const steam = sources.parseTopSellers(top(steamEntry(10, 'A')));
  assert.equal(mergeGames({ steam }, NOW)[0].offers[0].price, '$34.99');
  const later = mergeGames({ steam }, NOW + 2 * HOUR)[0].offers[0];
  assert.deepEqual([later.price, later.discount, Math.round(later.amount)], ['$49.99', 0, 50]);
});

test('owned and installed games are marked', () => {
  const games = [{ appid: '10', name: 'A' }, { appid: '20', name: 'B' }, { appid: null, name: "Baldur's Gate" }, { appid: '40', name: 'D' }, { appid: '50', name: 'E' }];
  const marked = markOwned(games, [
    { name: 'Other name', stores: [{ store: 'steam', ref: '10', access: 'own' }] },
    { name: 'B', installed: true, appid: '20', stores: [] },
    { name: 'BALDURS GATE', stores: [{ store: 'epic', ref: 'x:y', access: 'family' }] },
    { name: 'D', installed: false, stores: [] }, // uninstalled, and not in any store's list
  ]);
  assert.deepEqual(marked.map(g => g.owned), ['own', 'installed', 'family', null, null]);
});

test('addresses: the store page, never one from the answers', () => {
  const steam = { store: 'steam' };
  assert.equal(sources.storePage({ appid: '10' }, steam, true), 'steam://store/10');
  assert.equal(sources.storePage({ appid: '10' }, steam, false), 'https://store.steampowered.com/app/10/');
  assert.equal(sources.storePage({}, { store: 'epic', deal: 'abc%3D' }), 'https://www.cheapshark.com/redirect?dealID=abc%3D');
  assert.equal(sources.storePage({}, { store: 'epic', slug: 'a-game' }), 'https://store.epicgames.com/p/a-game');
  assert.equal(sources.storePage({}, { store: 'epic', slug: null }), 'https://store.epicgames.com/free-games');
});

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glm-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const asked = [];
  const down = new Map();
  const clock = { now: NOW };
  const answer = (name, value) => async () => {
    asked.push(name);
    if (down.has(name)) throw down.get(name);
    return value;
  };
  const from = {
    steamTopSellers: answer('steam', sources.parseTopSellers(top(steamEntry(10, 'A')))),
    epicPopular: answer('epic', sources.parseDeals([deal('B', '20', '5', '10')])),
    epicFreeGames: answer('epicFree', []),
    epicPrices: answer('epicPrices', sources.parseDeals([deal('A', '10', '30', '60')])),
    steamItems: answer('steamItems', sources.parseItems({ response: { store_items: [steamEntry(20, 'B')] } })),
  };
  const make = () => new Catalog({ file: () => path.join(dir, 'x', 'list.json'), country: 'US', now: () => clock.now, from });
  return { make, asked, down, clock, take: () => asked.splice(0).sort() };
}

test('answers are kept, also after a restart, and asked for again after 3 hours', async (t) => {
  const { make, clock, take } = setup(t);
  const first = make();
  await Promise.all([first.refresh(), first.refresh()]);
  assert.deepEqual(take(), ['epic', 'epicFree', 'epicPrices', 'steam', 'steamItems']);
  assert.deepEqual(first.list().games.map(g => g.offers.length), [2, 2]);
  const second = make();
  assert.equal(second.stale, false);
  assert.equal(second.list().games.length, 2);
  await second.refresh();
  assert.deepEqual(take(), []);
  clock.now += 3 * HOUR;
  assert.equal(second.stale, true);
  await second.refresh();
  assert.equal(take().length, 5);
});

test('one store down: the rest works, its last answer is kept for a while', async (t) => {
  const { make, down, clock, take } = setup(t);
  down.set('epic', new Error('no answer'));
  const catalog = make();
  await catalog.refresh();
  assert.deepEqual(take(), ['epic', 'epicFree', 'steam']); // its server isn't asked a second thing
  assert.deepEqual(catalog.list().games.map(g => g.name), ['A']);
  assert.deepEqual(catalog.list().problems, [{ label: 'Epic prices', message: 'no answer', since: null }]);
  await catalog.refresh();
  assert.deepEqual(take(), []); // left alone for 10 minutes
  down.clear();
  clock.now += 10 * 60000;
  await catalog.refresh();
  assert.equal(catalog.list().games.length, 2);
  assert.deepEqual(catalog.list().problems, []);

  down.set('steam', new Error('unexpected answer'));
  const readAt = clock.now;
  clock.now += 4 * HOUR;
  await catalog.refresh();
  assert.equal(catalog.list().games.length, 2);
  assert.deepEqual(catalog.list().problems, [{ label: 'Steam', message: 'unexpected answer', since: readAt - 10 * 60000 }]);
  clock.now += 48 * HOUR;
  await catalog.refresh();
  assert.deepEqual(catalog.list().games.map(g => g.name), ['B']);
  assert.equal(catalog.list().problems[0].since, null);
});

test('a server that asks to slow down is left alone, also by the Refresh button', async (t) => {
  const { make, down, clock, take } = setup(t);
  down.set('epic', Object.assign(new Error('asked to slow down'), { retryAt: NOW + 15 * 60000 }));
  const catalog = make();
  await catalog.refresh();
  take();
  clock.now += 14 * 60000;
  await catalog.refresh(true);
  assert.equal(take().includes('epic'), false);
  clock.now += 60000;
  await catalog.refresh(true);
  assert.equal(take().includes('epic'), true);
});

test('fetchJson: plain messages for errors, slowdowns and web pages', async (t) => {
  const http = require('http');
  const server = http.createServer((req, res) => {
    if (req.url === '/429') res.writeHead(429, { 'retry-after': '7200' }).end();
    else if (req.url === '/403') res.writeHead(403).end('<html>');
    else if (req.url === '/html') res.end('<html>');
    else res.end('{"ok":true}');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const get = p => sources.fetchJson(`http://127.0.0.1:${server.address().port}${p}`, new AbortController().signal);
  assert.deepEqual(await get('/'), { ok: true });
  await assert.rejects(get('/403'), /error 403/);
  await assert.rejects(get('/html'), /unexpected answer/);
  await assert.rejects(get('/429'), err => /slow down/.test(err.message) && err.retryAt > Date.now() + 7000000);
  await assert.rejects(sources.fetchJson('http://127.0.0.1:1/', new AbortController().signal), /not reachable/);
});
