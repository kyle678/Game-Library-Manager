/**
 * Names, genres and artwork from EA's public catalog, which the EA app uses too. No sign-in:
 * it's only sent the games' short names. Answers are kept, so each game is asked about once.
 */
const { SLUG } = require('./ea-files');
const { diskSpaceIn } = require('../_stores/sizes');

const URL = 'https://service-aggregation-layer.juno.ea.com/graphql';
const FIELDS = 'title genres{name} packArt{aspect9x16Image{path}} keyArt{aspect16x9Image{path}} systemRequirements{platform minimum}';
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
    size: diskSpaceIn((Array.isArray(game.systemRequirements) ? game.systemRequirements : []).filter(r => r && r.platform === 'PC').map(r => r.minimum).join('\n')),
  };
}

/** Details by short name, for the ones EA knows. Fails when EA can't be reached. */
async function askCatalog(slugs, signal) {
  const details = {};
  const wanted = slugs.filter(s => SLUG.test(s));
  for (let i = 0; i < wanted.length; i += BATCH) {
    const part = wanted.slice(i, i + BATCH);
    const query = `query{${part.map((s, n) => `g${n}:game(slug:"${s}"){${FIELDS}}`).join(' ')}}`;
    const res = await fetch(URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query }),
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
    });
    const { data } = res.ok ? await res.json() : {};
    if (!data) throw new Error(`EA's catalog answered with an error (${res.status})`);
    part.forEach((slug, n) => { const d = clean(data[`g${n}`]); if (d) details[slug] = d; });
  }
  return details;
}

module.exports = { askCatalog, clean };
