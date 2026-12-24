/**
 * What Battle.net leaves readable on this PC. Its account database is encrypted and left
 * alone. Used instead:
 *
 *   Battle.net\Logs\battle.net-*.log   the signed-in account's license numbers, by game
 *   Battle.net\Cache                   the game catalog: names, artwork, and the rules for
 *                                      which license gives which game. Files are named by
 *                                      hash; the log says which is the current catalog.
 *   ProgramData\Battle.net\Agent\product.db   what is installed, and where
 *
 * License numbers are only used to apply the rules: never saved, shown or sent anywhere.
 */
const fs = require('fs');
const path = require('path');

const fsp = fs.promises;
const appDir = () => path.join(process.env.LOCALAPPDATA || '', 'Battle.net');
const productDb = () => path.join(process.env.ProgramData || 'C:\\ProgramData', 'Battle.net', 'Agent', 'product.db');
const HASH = /^[0-9a-f]{32}$/;
const MAX_LOG = 16 * 1024 * 1024;

/** { licenses: Set, programs: Set, catalog } from a log; the last sign-in in it counts. */
function parseLog(text) {
  const result = { licenses: new Set(), programs: new Set(), catalog: null, account: false };
  const add = line => { for (const [, id] of line.matchAll(/\|id=(\d+)/g)) result.licenses.add(Number(id)); };
  for (const line of text.split(/\r?\n/)) {
    const catalog = /\bcatalog: hash=([0-9a-f]{32})\b/.exec(line);
    if (catalog) result.catalog = catalog[1];
    if (line.includes('Received AccountLevelInfo')) {
      result.licenses.clear();
      result.programs.clear();
      result.account = true;
      add(line);
    }
    const program = /Received program level info\. programId=(\w+)/.exec(line);
    if (program) {
      result.programs.add(program[1]);
      add(line);
    }
  }
  return result;
}

/**
 * Does a rule's condition hold? true, false, or null when it asks something not known here,
 * so that neither a condition nor its opposite is taken as met.
 */
function matches(match, account) {
  const each = Object.entries(match).map(([key, value]) => {
    if (key === 'license_id') return [].concat(value).some(id => account.licenses.has(id));
    if (key === 'game_account') return value && value.program_id ? account.programs.has(value.program_id) : null;
    if (key === 'igr') return value === false; // an internet cafe
    if (key === 'not') { const r = matches(value, account); return r === null ? null : !r; }
    if (key === 'all_of') return all([].concat(value).map(m => matches(m, account)));
    if (key === 'any_of') { const r = [].concat(value).map(m => matches(m, account)); return r.includes(true) ? true : r.includes(null) ? null : false; }
    return null;
  });
  return all(each);
}
const all = results => (results.includes(false) ? false : results.includes(null) ? null : true);

/** The products a game's rules give this account: [{ id, type }]. Rules for everyone don't count. */
function grantedProducts(config, account) {
  const products = [];
  const run = (rule, met) => {
    const result = rule.match ? matches(rule.match, account) : true;
    if (result !== true) return false;
    const now = met || Boolean(rule.match);
    for (const action of rule.actions || []) {
      if (action.add_product && now) products.push(action.add_product.product_id);
      runAll(action, now);
    }
    return true;
  };
  const runAll = (set, met) => {
    for (const rule of set.run_each_rule || []) run(rule, met);
    for (const rule of set.run_first_rule || []) if (run(rule, met)) break;
  };
  runAll(config, false);
  return products.filter(p => p && typeof p.id === 'string');
}

/** Fields of a protobuf message: { number: [value or bytes] }. */
function fields(buf) {
  const out = {};
  let i = 0;
  const varint = () => {
    let value = 0n;
    for (let shift = 0n; ; shift += 7n) {
      if (i >= buf.length || shift > 63n) throw new Error('not a protobuf message');
      const byte = buf[i++];
      value |= BigInt(byte & 127) << shift;
      if (!(byte & 128)) return Number(value);
    }
  };
  while (i < buf.length) {
    const tag = varint();
    const wire = tag & 7;
    let value;
    if (wire === 0) value = varint();
    else if (wire === 1 || wire === 2 || wire === 5) {
      const size = wire === 2 ? varint() : wire === 1 ? 8 : 4;
      if (i + size > buf.length) throw new Error('not a protobuf message');
      value = buf.subarray(i, i += size);
    } else throw new Error('not a protobuf message');
    (out[tag >>> 3] ??= []).push(value);
  }
  return out;
}

/** product.db: Map of uid -> { dir, installed, total, remaining }. The sizes are 0 until a download is paused or stopped. */
function parseProducts(buf) {
  const products = new Map();
  for (const entry of fields(buf)[1] || []) {
    const install = fields(entry);
    const sub = (f, n) => (f && f[n] && Buffer.isBuffer(f[n][0]) ? fields(f[n][0]) : {});
    const text = v => (v && Buffer.isBuffer(v[0]) ? v[0].toString('utf8') : '');
    const cached = sub(install, 4);
    const update = sub(cached, 4);
    products.set(text(install[1]), {
      dir: text(sub(install, 3)[1]).replace(/\//g, '\\'),
      installed: (sub(cached, 1)[1] || [0])[0] === 1,
      total: (update[4] || [0])[0],
      remaining: (update[5] || [0])[0],
    });
  }
  return products;
}

async function readProducts(file = productDb()) {
  const buf = await fsp.readFile(file).catch(() => null);
  return buf ? parseProducts(buf) : new Map();
}

const cacheFile = (dir, hash) => path.join(dir, 'Cache', hash.slice(0, 2), hash.slice(2, 4), hash);
const readJson = file => fsp.readFile(file, 'utf8').then(JSON.parse).catch(() => null);

/** The newest log with a sign-in, and the newest catalog named in any of them that is still there. */
async function readAccount(dir) {
  const names = (await fsp.readdir(path.join(dir, 'Logs')).catch(() => [])).filter(n => /^battle\.net-\d.*\.log$/i.test(n)).sort().reverse();
  let account = null;
  let catalog = null;
  for (const name of names) {
    const file = path.join(dir, 'Logs', name);
    const stat = await fsp.stat(file).catch(() => null);
    if (!stat || stat.size > MAX_LOG) continue;
    const log = parseLog(await fsp.readFile(file, 'utf8').catch(() => ''));
    if (!catalog && log.catalog && fs.existsSync(cacheFile(dir, log.catalog))) catalog = log.catalog;
    if (!account && log.account) account = log;
    if (account && catalog) break;
  }
  return account && catalog ? { account, catalog } : null;
}

/** The catalog's parts, one per game. Parts for some countries or systems only are left out. */
async function readCatalog(dir, hash) {
  const main = await readJson(cacheFile(dir, hash));
  if (!main || !Array.isArray(main.fragments)) return null;
  const parts = main.fragments.filter(f => f && !f.requires && HASH.test(f.hash));
  return (await Promise.all(parts.map(f => readJson(cacheFile(dir, f.hash))))).filter(Boolean);
}

/** The games an account has, from the catalog's parts: [{ ref, name, genres, free, uids, cover, hero }]. */
function ownedGames(parts, account) {
  const games = new Map();
  for (const part of parts) {
    const text = key => { for (const set of [part.strings && part.strings.enUS, part.strings && part.strings.default]) if (set && typeof set[key] === 'string') return set[key]; return null; };
    const art = (key) => { const f = part.files && part.files.default && part.files.default[key]; return f && HASH.test(f.hash) ? f.hash : null; };
    const products = Array.isArray(part.products) ? part.products : [];
    for (const [program, config] of Object.entries(part.program_configuration || {})) {
      for (const { id, type } of grantedProducts(config, account)) {
        // Only the game itself, not its betas, test servers and the like, which are other types.
        const product = products.find(p => p.id === id || (p.variants && Object.hasOwn(p.variants, id)));
        const base = product && product.base;
        if (!base || type !== (base.default_product_type || 'retail')) continue;
        const name = text(base.name);
        const ref = base.program_id || program;
        if (!name || !/^\w{1,16}$/.test(ref) || games.has(ref)) continue;
        const uid = (base.types && base.types[type] && base.types[type].uid) || id.toLowerCase(); // World of Warcraft names none: it's 'wow'
        games.set(ref, {
          ref,
          name: name.replace(/\s+/g, ' ').trim(),
          genres: [],
          free: [].concat(base.misc_flags || []).includes('play_for_free'),
          uids: [uid],
          cover: art(base.key_art),
          hero: art(base.background),
        });
      }
    }
  }
  return [...games.values()];
}

/** What this PC knows, or null when Battle.net isn't here or nobody signed in yet. */
async function readBattleNet(dir = appDir()) {
  const found = await readAccount(dir);
  const parts = found && await readCatalog(dir, found.catalog);
  return parts ? ownedGames(parts, found.account) : null;
}

module.exports = { readBattleNet, readProducts, parseLog, parseProducts, matches, grantedProducts, ownedGames, cacheFile, appDir, HASH };
