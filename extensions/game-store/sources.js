// ===================================
// Store: where the lists come from. No key or sign-in for any of them.
//
//   Steam top sellers  IStoreTopSellersService, Steam's public web API: last week's
//                      top sellers with price, discount and cover in one answer.
//   Steam items        IStoreBrowseService/GetItems: the same details for given games.
//   Epic prices        CheapShark (https://apidocs.cheapshark.com), because Epic's own
//                      store refuses programs. It knows each game's Steam app id. Its one
//                      condition: links to a deal go through its redirect page. US prices.
//                      It has no sales ranks, so "popular on Epic" is the games there with
//                      the most reviews among the well-reviewed ones.
//   Epic free games    the list behind Epic's own free games page.
//
// Only CheapShark's is documented for others to use; the rest may change. Each parser
// therefore throws when an answer isn't what it expects, rather than guessing, and drops
// single entries it can't read.
// ===================================
const STEAM_API = 'https://api.steampowered.com/';
const STEAM_ASSETS = 'https://shared.steamstatic.com/store_item_assets/';
const DEALS = 'https://www.cheapshark.com/api/1.0/deals';
const DEAL_LINK = 'https://www.cheapshark.com/redirect?dealID=';
const FREE_GAMES = 'https://store-site-backend-static.ak.epicgames.com/freeGamesPromotions';
const EPIC_STORE = 'https://store.epicgames.com/';
const EPIC = 25; // Epic's number at CheapShark

const GAME = 0; // a Steam store item's type for a game (hardware, DLC and so on have others)
const ADULT_ONLY = 3; // Steam's content descriptor for adult-only sexual content
const TIMEOUT_MS = 15000;
const MAX_BYTES = 5 * 1024 * 1024;

const text = v => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, 200) : '');
const appidOf = v => (/^[1-9]\d{0,9}$/.test(String(v)) ? String(v) : null);

/** Gets JSON. Throws an Error with a short plain message; .retryAt is set when the server asked to wait. */
async function fetchJson(url, signal) {
  let res;
  let body;
  try {
    res = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'Game-Library-Manager' },
      signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
    });
    if (res.ok) {
      const chunks = [];
      let size = 0;
      for await (const chunk of res.body) {
        size += chunk.length;
        if (size > MAX_BYTES) throw new Error('too large');
        chunks.push(chunk);
      }
      body = Buffer.concat(chunks).toString('utf8');
    }
  } catch (err) {
    throw new Error(err.name === 'TimeoutError' ? 'no answer' : 'not reachable');
  }
  if (!res.ok) {
    const err = new Error(res.status === 429 ? 'asked to slow down' : `error ${res.status}`);
    if (res.status === 429) err.retryAt = Date.now() + Math.max(15 * 60, Number(res.headers.get('retry-after')) || 0) * 1000;
    throw err;
  }
  try {
    return JSON.parse(body);
  } catch {
    throw new Error('unexpected answer');
  }
}

function listOf(value) {
  if (!Array.isArray(value)) throw new Error('unexpected answer');
  return value;
}

/** Entries read with `read`; a whole list that can't be read is a changed format. */
function readAll(list, read) {
  const out = list.map((entry) => {
    try {
      return read(entry);
    } catch {
      return null;
    }
  });
  if (list.length && !out.some(Boolean)) throw new Error('unexpected answer');
  return out.filter(Boolean);
}

// ---------------- Steam ----------------

function steamCover(assets) {
  const file = assets && (assets.library_capsule || assets.library_capsule_2x);
  const format = assets && assets.asset_url_format;
  if (typeof file !== 'string' || typeof format !== 'string' || !/^[\w./-]+$/.test(file) || !format.includes('${FILENAME}')) return null;
  return STEAM_ASSETS + format.replace('${FILENAME}', file);
}

/** One store item as { appid, name, cover, offer }, or null when it isn't a game to show. */
function steamItem(item) {
  const appid = item && appidOf(item.appid);
  const name = item && text(item.name);
  if (!appid || !name || item.success !== 1 || item.type !== GAME) return null;
  if (Array.isArray(item.content_descriptorids) && item.content_descriptorids.includes(ADULT_ONLY)) return null;
  const offer = { store: 'steam', free: item.is_free === true, price: null, amount: null, was: null, discount: 0, ends: null };
  const buy = item.best_purchase_option;
  const cents = buy ? Number(buy.final_price_in_cents) : NaN;
  if (!offer.free && Number.isFinite(cents) && text(buy.formatted_final_price)) {
    offer.price = text(buy.formatted_final_price);
    offer.amount = cents / 100;
    if (Number(buy.discount_pct) > 0 && text(buy.formatted_original_price)) {
      offer.discount = Math.round(Number(buy.discount_pct));
      offer.was = text(buy.formatted_original_price);
      const ends = (Array.isArray(buy.active_discounts) ? buy.active_discounts : []).map(d => Number(d && d.discount_end_date)).filter(n => n > 0);
      if (ends.length) offer.ends = Math.min(...ends) * 1000;
    }
  }
  return { appid, name, cover: steamCover(item.assets), offer };
}

const input = value => encodeURIComponent(JSON.stringify(value));
const steamContext = country => ({ language: 'english', country_code: country });

function parseTopSellers(body) {
  return readAll(listOf(body && body.response && body.response.ranks), rank => steamItem(rank.item));
}

function parseItems(body) {
  return readAll(listOf(body && body.response && body.response.store_items), steamItem);
}

async function steamTopSellers(country, signal, get = fetchJson) {
  const query = { country_code: country, context: steamContext(country), data_request: { include_assets: true }, page_count: 60 };
  return parseTopSellers(await get(`${STEAM_API}IStoreTopSellersService/GetWeeklyTopSellers/v1/?input_json=${input(query)}`, signal));
}

async function steamItems(appids, country, signal, get = fetchJson) {
  if (!appids.length) return [];
  const query = { ids: appids.map(appid => ({ appid: Number(appid) })), context: steamContext(country), data_request: { include_assets: true } };
  return parseItems(await get(`${STEAM_API}IStoreBrowseService/GetItems/v1/?input_json=${input(query)}`, signal));
}

// ---------------- Epic ----------------

const dollars = n => `$${n.toFixed(2)}`;

function parseDeals(body) {
  return readAll(listOf(body), (deal) => {
    const name = text(deal.title);
    const amount = deal.salePrice === '' ? NaN : Number(deal.salePrice);
    const was = Number(deal.normalPrice);
    // The id comes ready to go in a link (%2F and so on).
    if (!name || !Number.isFinite(amount) || String(deal.storeID) !== String(EPIC) || !/^[\w%.~-]{10,200}$/.test(deal.dealID)) return null;
    const off = was > amount ? Math.round((1 - amount / was) * 100) : 0;
    return {
      appid: appidOf(deal.steamAppID),
      name,
      cover: null,
      reviews: Number(deal.steamRatingCount) || 0,
      offer: { store: 'epic', free: amount === 0, price: dollars(amount), amount, was: off ? dollars(was) : null, discount: off, ends: null, deal: deal.dealID },
    };
  });
}

async function epicPopular(signal, get = fetchJson) {
  const games = parseDeals(await get(`${DEALS}?storeID=${EPIC}&pageSize=60&sortBy=Reviews&minimumReviewCount=20000`, signal));
  return games.sort((a, b) => b.reviews - a.reviews);
}

/** Epic's prices for Steam games it sells too, all in one request. */
async function epicPrices(appids, signal, get = fetchJson) {
  if (!appids.length) return [];
  return parseDeals(await get(`${DEALS}?storeID=${EPIC}&pageSize=60&steamAppID=${appids.join(',')}`, signal));
}

function epicPicture(images) {
  for (const type of ['DieselGameBoxTall', 'OfferImageTall', 'Thumbnail']) {
    const image = (Array.isArray(images) ? images : []).find(i => i && i.type === type && typeof i.url === 'string');
    if (!image || !URL.canParse(image.url)) continue;
    const url = new URL(image.url);
    url.search = '?h=450&w=300&resize=1';
    return url.href;
  }
  return null;
}

/** Games given away now or later: [{ name, cover, slug, from, until }]. The caller checks the dates. */
function parseFreeGames(body) {
  const elements = listOf(body && body.data && body.data.Catalog && body.data.Catalog.searchStore && body.data.Catalog.searchStore.elements);
  const out = [];
  for (const el of elements) {
    const name = text(el && el.title);
    const promotions = el && el.promotions;
    if (!name || !promotions || /^mystery game\b/i.test(name)) continue;
    const offers = [promotions.promotionalOffers, promotions.upcomingPromotionalOffers]
      .flatMap(g => (Array.isArray(g) ? g : [])).flatMap(g => (g && Array.isArray(g.promotionalOffers) ? g.promotionalOffers : []));
    // discountPercentage is what's left to pay: 0 is free.
    const free = offers.find(o => o && o.discountSetting && o.discountSetting.discountPercentage === 0 && Date.parse(o.endDate) > 0);
    if (!free) continue;
    const pages = [...(Array.isArray(el.offerMappings) ? el.offerMappings : []), ...((el.catalogNs && Array.isArray(el.catalogNs.mappings)) ? el.catalogNs.mappings : [])];
    const slug = [...pages.map(p => p && p.pageSlug), el.productSlug].find(s => typeof s === 'string' && /^[\w-]+$/.test(s)) || null;
    out.push({ name, cover: epicPicture(el.keyImages), slug, from: Date.parse(free.startDate) || 0, until: Date.parse(free.endDate) });
  }
  return out;
}

async function epicFreeGames(country, signal, get = fetchJson) {
  return parseFreeGames(await get(`${FREE_GAMES}?locale=en-US&country=${country}&allowCountries=${country}`, signal));
}

// ---------------- Links ----------------

/** The store page's address for an offer. `steamApp`: Steam is on this PC, so open it there. */
function storePage(game, offer, steamApp) {
  if (offer.store === 'steam') return steamApp ? `steam://store/${game.appid}` : `https://store.steampowered.com/app/${game.appid}/`;
  if (offer.deal) return DEAL_LINK + offer.deal;
  return EPIC_STORE + (offer.slug ? `p/${offer.slug}` : 'free-games');
}

module.exports = { steamTopSellers, steamItems, epicPopular, epicPrices, epicFreeGames, parseTopSellers, parseItems, parseDeals, parseFreeGames, storePage, fetchJson };
