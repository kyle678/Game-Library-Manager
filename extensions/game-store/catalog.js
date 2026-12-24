// ===================================
// Store: keeps what the sources answered (one file, so the page opens at once and the
// servers are asked rarely) and puts it together into one list. A source that fails keeps
// its last answer for a while and never takes the others down.
// ===================================
const fs = require('fs');
const path = require('path');
const sources = require('./sources');
const { nameKey } = require('../../src/owned-games');

const HOUR = 60 * 60 * 1000;
const FRESH_MS = 3 * HOUR;
const FRESH_BY_HAND_MS = 5 * 60 * 1000; // the Refresh button
const RETRY_MS = 10 * 60 * 1000; // after a failure
const RETRY_BY_HAND_MS = 60 * 1000;
const KEEP_MS = 48 * HOUR; // older prices are too likely to be wrong
const SHOWN = 80;

class Catalog {
  /** @param {{ file: () => string, country: string, now?: () => number, from?: typeof sources }} options */
  constructor({ file, country, now = Date.now, from = sources }) {
    this.file = file;
    this.country = country;
    this.now = now;
    this.from = from;
    this.controller = new AbortController();
    this.failed = {}; // source: { message, at, retryAt }
    this.data = this._read();
    this.pending = null;
  }

  cancelAll() {
    this.controller.abort();
  }

  _read() {
    try {
      const saved = JSON.parse(fs.readFileSync(this.file(), 'utf8'));
      if (saved && saved.version === 1 && saved.country === this.country && saved.answers) return saved.answers;
    } catch {
      // none yet, or damaged: asked for again
    }
    return {};
  }

  async _save() {
    try {
      await fs.promises.mkdir(path.dirname(this.file()), { recursive: true });
      const temp = `${this.file()}.${process.pid}.tmp`;
      await fs.promises.writeFile(temp, JSON.stringify({ version: 1, country: this.country, answers: this.data }));
      await fs.promises.rename(temp, this.file());
    } catch {
      // only a cache
    }
  }

  _usable(name) {
    const answer = this.data[name];
    return answer && this.now() - answer.at < KEEP_MS ? answer : null;
  }

  /** Asks one source unless its answer is still good. `about`: what was asked, when that varies. */
  async _ask(name, byHand, ask, about = '') {
    const now = this.now();
    const answer = this.data[name];
    if (answer && answer.about === about && now - answer.at < (byHand ? FRESH_BY_HAND_MS : FRESH_MS)) return;
    const failure = this.failed[name];
    if (failure && now < (failure.retryAt || failure.at + (byHand ? RETRY_BY_HAND_MS : RETRY_MS))) return;
    try {
      this.data[name] = { at: now, about, games: await ask(this.controller.signal) };
      delete this.failed[name];
    } catch (err) {
      this.failed[name] = { message: err.message, at: now, retryAt: err.retryAt };
    }
  }

  /** Brings the answers up to date; one at a time however often it's called. */
  refresh(byHand = false) {
    this.pending = this.pending || this._refresh(byHand).finally(() => { this.pending = null; });
    return this.pending;
  }

  async _refresh(byHand) {
    const { country, from } = this;
    const games = name => (this._usable(name) ? this.data[name].games : []);
    await Promise.all([
      this._ask('steam', byHand, s => from.steamTopSellers(country, s)),
      this._ask('epicFree', byHand, s => from.epicFreeGames(country, s)),
      this._ask('epic', byHand, s => from.epicPopular(s)),
    ]);
    // What each store's games cost in the other one.
    const onSteam = games('steam').map(g => g.appid);
    const onEpic = games('epic').map(g => g.appid).filter(id => id && !onSteam.includes(id));
    // After Epic's list failed, its server isn't asked a second thing.
    const epicPrices = onSteam.length && !this.failed.epic && this._ask('epicPrices', byHand, s => from.epicPrices(onSteam, s), onSteam.join());
    const steamItems = onEpic.length && this._ask('steamItems', byHand, s => from.steamItems(onEpic, country, s), onEpic.join());
    await Promise.all([epicPrices, steamItems]);
    if (!this.controller.signal.aborted) await this._save();
  }

  get stale() {
    return Object.keys(this.failed).length > 0 || ['steam', 'epic', 'epicFree'].some(name => !this.data[name] || this.now() - this.data[name].at >= FRESH_MS);
  }

  /** { games, problems, updatedAt } as they are now. */
  list() {
    const now = this.now();
    const answers = Object.fromEntries(['steam', 'epic', 'epicFree', 'epicPrices', 'steamItems']
      .map(name => [name, this._usable(name) ? this.data[name].games : []]));
    const problems = [];
    const problem = (label, name) => {
      const failure = this.failed[name];
      if (failure) problems.push({ label, message: failure.message, since: this._usable(name) ? this.data[name].at : null });
    };
    problem('Steam', 'steam');
    problem('Epic prices', this.failed.epic ? 'epic' : 'epicPrices');
    problem("Epic's free games", 'epicFree');
    const times = ['steam', 'epic'].map(name => this._usable(name)).filter(Boolean).map(a => a.at);
    return { games: mergeGames(answers, now), problems, updatedAt: times.length ? Math.max(...times) : null };
  }
}

/** A discount that has ended since it was read: the price before it. */
function currentOffer(offer, now) {
  if (!offer.ends || offer.ends > now) return offer;
  return { ...offer, price: offer.was, amount: offer.amount / (1 - offer.discount / 100), was: null, discount: 0, ends: null };
}

/**
 * One list from all answers. The same Steam app id is the same game (Epic's prices come with
 * one); without an id, the same name is. Popular games alternate by their place in each
 * store's own list; games free right now come first.
 */
function mergeGames({ steam = [], epic = [], epicFree = [], epicPrices = [], steamItems = [] }, now = Date.now()) {
  const games = [];
  const byAppid = new Map();
  const byName = new Map();
  const add = (item, offer, rank) => {
    const key = nameKey(item.name);
    // Two different app ids are two games, whatever they're called.
    const named = key ? byName.get(key) : null;
    let game = (item.appid && byAppid.get(item.appid)) || (named && !(item.appid && named.appid) ? named : null);
    if (!game) {
      if (rank === null) return null;
      game = { key: item.appid ? `steam:${item.appid}` : `name:${key || item.name}`, appid: item.appid || null, name: item.name, cover: item.cover, rank, freeUntil: null, offers: [] };
      games.push(game);
    }
    if (rank !== null) game.rank = Math.min(game.rank, rank);
    if (item.appid && !game.appid) game.appid = item.appid;
    if (game.appid) byAppid.set(game.appid, game);
    if (key && !byName.has(key)) byName.set(key, game);
    game.cover = game.cover || item.cover;
    // A store may list several editions: the first (its main one on Steam), or the cheapest at Epic.
    const same = game.offers.findIndex(o => o.store === offer.store);
    if (same < 0) game.offers.push(currentOffer(offer, now));
    else if (offer.store === 'epic' && !game.offers[same].free && offer.amount < game.offers[same].amount) game.offers[same] = currentOffer(offer, now);
    return game;
  };

  for (const g of epicFree) {
    if (g.from > now || g.until <= now) continue;
    const game = add({ name: g.name, cover: g.cover }, { store: 'epic', free: true, price: null, amount: 0, was: null, discount: 0, ends: null, slug: g.slug }, -1);
    game.freeUntil = g.until;
  }
  steam.forEach((g, i) => add(g, g.offer, i));
  epic.forEach((g, i) => add(g, g.offer, i + 0.5));
  for (const g of steamItems) add(g, g.offer, null);
  for (const g of epicPrices) add(g, g.offer, null);

  // Epic's bundles and extra editions have no game of their own on Steam, so no cover either.
  // Without Steam's answer that can't be told, and they stay.
  const shown = steamItems.length ? games.filter(g => g.cover || g.offers.some(o => o.store === 'steam')) : games;
  for (const g of shown) g.offers.sort((a, b) => (a.store === 'steam' ? 0 : 1) - (b.store === 'steam' ? 0 : 1));
  return shown.sort((a, b) => a.rank - b.rank).slice(0, SHOWN);
}

/** How the user has each game: 'installed', 'own', 'family' or null, by app id, else by name. */
function markOwned(games, library) {
  const RANK = { installed: 3, own: 2, family: 1 };
  const byAppid = new Map();
  const byName = new Map();
  const note = (map, key, state) => {
    if (key && (RANK[state] || 0) > (RANK[map.get(key)] || 0)) map.set(key, state);
  };
  for (const game of library) {
    const stores = Array.isArray(game.stores) ? game.stores : [];
    const state = game.installed || stores.some(s => s.installed) ? 'installed'
      : stores.some(s => s.access === 'own') ? 'own' : stores.some(s => s.access === 'family') ? 'family' : null;
    if (!state) continue;
    note(byName, nameKey(game.name), state);
    for (const id of [game.appid, ...stores.filter(s => s.store === 'steam').map(s => s.ref)]) if (id) note(byAppid, String(id), state);
  }
  return games.map(g => ({ ...g, owned: (g.appid && byAppid.get(g.appid)) || byName.get(nameKey(g.name)) || null }));
}

module.exports = { Catalog, mergeGames, markOwned };
