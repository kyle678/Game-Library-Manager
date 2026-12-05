// ===================================
// Cover Art: turning a game's name (often its folder name) into names worth
// searching for, and picking the right game from search results.
//
// Folder names are often squashed ("FalloutNewVegas"), abbreviated
// ("MGS V - THE PHANTOM PAIN") or carry an edition ("TombRaiderGOTYE").
// nameVariants() returns the name as it is first, then cleaned-up forms, then
// its parts (title and subtitle). A part on its own only matches a longer
// name that contains it ("THE PHANTOM PAIN" -> "Metal Gear Solid V: The
// Phantom Pain"), never a game of just that name ("The Legend of Zelda").
// ===================================

/** First-word abbreviations that are nearly always this series. */
const ACRONYMS = {
  tloz: 'The Legend of Zelda',
  loz: 'The Legend of Zelda',
  botw: 'The Legend of Zelda: Breath of the Wild',
  totk: 'The Legend of Zelda: Tears of the Kingdom',
  mgs: 'Metal Gear Solid',
  gta: 'Grand Theft Auto',
  rdr: 'Red Dead Redemption',
  cod: 'Call of Duty',
  ff: 'Final Fantasy',
  kh: 'Kingdom Hearts',
  dmc: 'Devil May Cry',
  tes: 'The Elder Scrolls',
  re: 'Resident Evil',
  nfs: 'Need for Speed',
  lotr: 'The Lord of the Rings',
  bg: "Baldur's Gate",
  smb: 'Super Mario Bros.',
};

/** Store entries that aren't the game itself. */
const EXTRAS = /\b(demo|soundtrack|ost|season pass|dlc|pack|artbook|art book|playtest|bundle|upgrade|costume|skin|beta|test server|dedicated server|sdk|editor|wallpapers?)\b/i;

/** Edition words at the end of a name. */
const EDITION_TAIL = /[\s:\-–—]*\b(?:(?:goty|gotye|game of the year|definitive|deluxe|digital deluxe|complete|ultimate|enhanced|premium|special|collector'?s|standard)(?:\s+edition)?|edition|director'?s cut)\s*$/i;

const normalize = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '');

function expandAcronym(text) {
  const m = /^([A-Za-z]+)(\d*)(?=$|[\s:\-–—])/.exec(text);
  if (!m) return text;
  const full = ACRONYMS[m[1].toLowerCase()];
  if (!full) return text;
  return full + (m[2] ? ` ${m[2]}` : '') + text.slice(m[0].length);
}

function stripEditions(text) {
  let out = text;
  for (let i = 0; i < 3; i++) {
    const next = out.replace(EDITION_TAIL, '').trim();
    if (next === out || !next) break;
    out = next;
  }
  return out;
}

/** Names to search for, best first: [{ text, kind }], kind 'name' | 'title' | 'subtitle'. */
function nameVariants(name) {
  const out = [];
  const seen = new Set();
  const add = (text, kind = 'name') => {
    const t = String(text || '').replace(/\s+/g, ' ').trim();
    if (normalize(t).length < 2 || seen.has(t.toLowerCase())) return;
    seen.add(t.toLowerCase());
    out.push({ text: t, kind });
  };
  const raw = String(name || '').trim();
  add(raw);

  let clean = expandAcronym(raw.replace(/[_]+/g, ' ').trim())
    .replace(/\s*[[(][^\])]*[\])]\s*/g, ' ')        // (2019), [GOG]
    .replace(/([a-z])([A-Z])/g, '$1 $2')              // FalloutNewVegas
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')        // LEGOBuilders
    .replace(/([a-z])(\d)/g, '$1 $2')                 // Fallout4
    .replace(/\s+/g, ' ')
    .trim();
  const colon = t => t.replace(/\s+[-–—]\s+/g, ': ');

  add(clean);
  add(colon(clean));
  add(colon(clean).replace(/\bGOTYE?\b/gi, 'Game of the Year'));
  const bare = stripEditions(colon(clean));
  add(bare);

  const parts = bare.split(/:\s+/).filter(Boolean);
  if (parts.length > 1) {
    add(parts.slice(1).join(': '), 'subtitle'); // "Echoes of Wisdom"
    add(parts[0], 'title');                     // "Escape Academy 2"
  }
  return out;
}

/**
 * The result that is this game, or null: the same name, else (for a long
 * enough name) the shortest result that contains it. For a title or subtitle
 * on its own only the second kind counts. `nameOf` reads a result's name.
 */
function bestMatch(results, text, kind = 'name', nameOf = r => r.name) {
  const want = normalize(text);
  if (!want) return null;
  const real = results.filter(r => !EXTRAS.test(nameOf(r)) || EXTRAS.test(text));
  if (kind === 'name') {
    const exact = real.find(r => normalize(nameOf(r)) === want);
    if (exact) return exact;
  }
  if (want.length < 8) return null;
  const containing = real
    .filter((r) => {
      const n = normalize(nameOf(r));
      return n.includes(want) && n !== want && want.length / n.length >= 0.4;
    })
    .sort((a, b) => normalize(nameOf(a)).length - normalize(nameOf(b)).length);
  return containing[0] || null;
}

module.exports = { nameVariants, bestMatch, normalize };
