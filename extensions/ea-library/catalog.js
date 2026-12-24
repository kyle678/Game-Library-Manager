/**
 * Names, genres and artwork from EA's public catalog, which the EA app uses too. No sign-in:
 * it's only sent the games' short names and offer ids. Answers are kept, so each game is asked about once.
 */
const { SLUG, OFFER } = require('./ea-files');

const URL = 'https://service-aggregation-layer.juno.ea.com/graphql';
const FIELDS = 'title genres{name} packArt{aspect9x16Image{path}} keyArt{aspect16x9Image{path}}';
const BATCH = 25;
const TIMEOUT_MS = 6000;

function clean(game) {
  if (!game || typeof game.title !== 'string' || !game.title.trim()) return null;
  const image = art => { const i = art && Object.values(art)[0]; return i && typeof i.path === 'string' ? i.path : null; };
  return {
    name: game.title.replace(/\s+/g, ' ').trim().slice(0, 200),
    genres: (Array.isArray(game.genres) ? game.genres : []).map(g => g && g.name).filter(g => typeof g === 'string').slice(0, 10),
    cover: image(game.packArt),
    hero: image(game.keyArt),
  };
}

/** offer id -> content id, the number the EA app's links go by. */
function contentIds(offers) {
  return new Map((Array.isArray(offers) ? offers : [])
    .filter(o => o && typeof o.id === 'string' && /^\d{1,20}$/.test(o.contentId))
    .map(o => [o.id, o.contentId]));
}

/**
 * Details by short name for games [{ slug, offerId }], for the ones EA knows. Fails when
 * EA can't be reached.
 */
async function askCatalog(games, signal) {
  const details = {};
  const wanted = games.filter(g => SLUG.test(g.slug) && OFFER.test(g.offerId));
  for (let i = 0; i < wanted.length; i += BATCH) {
    const part = wanted.slice(i, i + BATCH);
    const query = `query{offers:legacyOffers(offerIds:${JSON.stringify(part.map(g => g.offerId))},locale:"en"){id contentId} ${part.map((g, n) => `g${n}:game(slug:"${g.slug}"){${FIELDS}}`).join(' ')}}`;
    const res = await fetch(URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query }),
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
    });
    const { data } = res.ok ? await res.json() : {};
    if (!data) throw new Error(`EA's catalog answered with an error (${res.status})`);
    const contents = contentIds(data.offers);
    part.forEach(({ slug, offerId }, n) => {
      const d = clean(data[`g${n}`]);
      if (d) details[slug] = { ...d, contentId: contents.get(offerId) || null };
    });
  }
  return details;
}

module.exports = { askCatalog, clean, contentIds };
