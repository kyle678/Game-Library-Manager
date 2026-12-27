/**
 * What GOG Galaxy keeps readable on this PC: its own SQLite database,
 * %ProgramData%\GOG.com\Galaxy\storage\galaxy-2.0.db, read with Node's built-in
 * node:sqlite, read-only (it's in WAL mode) and never written to. There's no
 * SELECT *, only the named columns below, and the table holding Galaxy's client
 * secrets is never named or read.
 *
 * Tables that matter (checked on a real, signed-in Galaxy):
 *   LibraryReleases:        id, userId, releaseKey ('gog_<id>' for GOG's own
 *                           games; games of other stores connected to Galaxy
 *                           start with something else, 'steam_' say)
 *   LicensedReleases:       libraryId (= LibraryReleases.id), isOwned (1 = owned)
 *   ReleaseProperties:      releaseKey, isDlc, isVisibleInLibrary (each 1, 0 or
 *                           -1 = not known)
 *   GamePieceTypes:         id, type (TEXT). The ids differ between PCs: the
 *                           type is always looked up by its name.
 *   GamePieces:             releaseKey, gamePieceTypeId, userId, value (JSON
 *                           text). There can be more than one row per release
 *                           and type.
 *   InstalledBaseProducts:  productId (INTEGER), installationPath (TEXT). A game
 *                           is only in it once its install is finished.
 *   BaseModificationTargets: productId, installationPath: the games Galaxy is
 *                           working on right now, the folder already there with
 *                           files in it. Empty again when it's done.
 *
 * The pieces that matter, by type: title and originalTitle ({"title": "..."}),
 * meta and originalMeta ({"genres": [...], ...}), originalImages ({"background":
 * "...", "verticalCover": "..."}), osCompatibility ({"supported": [{"name":
 * "Windows", "slug": "windows"}]}).
 *
 * The format isn't documented and isn't stable: what doesn't fit is an error
 * with a plain message for the user, never a guessed list.
 */
const fs = require('fs');
const path = require('path');

const DB = () => path.join(process.env.ProgramData || 'C:\\ProgramData', 'GOG.com', 'Galaxy', 'storage', 'galaxy-2.0.db');
const ID = /^\d+$/;
const GOG_KEY = /^gog_(\d+)$/;
const GOG_PREFIX = 'gog_';

const NOT_HERE = "GOG Galaxy isn't on this PC, or hasn't been opened yet.";
const UNREADABLE = "GOG Galaxy's list couldn't be read. A new version of Galaxy may have changed it.";

/** A piece's text field, trimmed; anything else is missing. */
function textOf(piece, field) {
  return piece && typeof piece[field] === 'string' ? piece[field].trim() : '';
}

/** An address GOG's image server serves: only https://images.gog.com/, and nothing left to fill in. */
function imageUrl(piece, field) {
  const url = textOf(piece, field);
  if (!url.startsWith('https://images.gog.com/') || url.includes('{')) return null;
  return url;
}

/** The genres of the first piece that names some, or none. */
function genresOf(...pieces) {
  for (const piece of pieces) {
    if (piece && Array.isArray(piece.genres)) {
      const list = piece.genres.filter(g => typeof g === 'string' && g);
      if (list.length > 0) return list;
    }
  }
  return [];
}

/**
 * The games the user owns in GOG Galaxy, installed or not, and the games Galaxy
 * has installed that aren't owned: [{ ref, name, genres, cover, hero,
 * installed, installDir?, access?, size }], ref the product id as text (the
 * part of the release key after 'gog_'). Owned: a LicensedReleases row with
 * isOwned = 1 for the release key; several rows for one game (several users)
 * are one entry. An installed game that isn't owned shows with access: 'none'.
 * DLC is always left out, and so is a game hidden in the library unless it's
 * installed; a release without a ReleaseProperties row, or with -1, counts as
 * visible. A game without a title is skipped. Throws an Error with one of the
 * plain messages above when the list can't be read; for the last of those,
 * err.detail holds the real error, for the log.
 */
function readGog(file = DB()) {
  if (!fs.existsSync(file)) throw new Error(NOT_HERE);
  let db = null;
  try {
    // Required only here: built into Node, and the extension loads without it.
    const { DatabaseSync } = require('node:sqlite');
    // Read-only, so Galaxy's database is never written to. A WAL database whose
    // -shm can't be written fails here; that lands in the unreadable message
    // below, with the real error in err.detail.
    db = new DatabaseSync(file, { readOnly: true });
    const all = sql => db.prepare(sql).all();

    // Which release keys are owned: any row with isOwned = 1, in LibraryReleases
    // order. Several users of one game are one entry. userId is never read: Galaxy's
    // are too big for a JavaScript number, and node:sqlite throws on those.
    const keyById = new Map();
    for (const release of all('SELECT id, releaseKey FROM LibraryReleases')) {
      if (typeof release.releaseKey === 'string') keyById.set(release.id, release.releaseKey);
    }
    const owned = new Set();
    for (const licensed of all('SELECT libraryId, isOwned FROM LicensedReleases')) {
      if (licensed.isOwned === 1) {
        const key = keyById.get(licensed.libraryId);
        if (key) owned.add(key);
      }
    }

    // DLC and visibility per release key; the first row counts, and a release
    // without a row, or with -1, counts as a visible game that isn't DLC.
    const properties = new Map();
    for (const row of all('SELECT releaseKey, isDlc, isVisibleInLibrary FROM ReleaseProperties')) {
      if (typeof row.releaseKey === 'string' && !properties.has(row.releaseKey)) properties.set(row.releaseKey, row);
    }

    // The piece types by name: the ids differ between PCs.
    const typeNames = new Map();
    for (const row of all('SELECT id, type FROM GamePieceTypes')) {
      if (typeof row.type === 'string') typeNames.set(row.id, row.type);
    }
    // The pieces per release key and type: there can be more than one row (one
    // per user, say), and the first value that is a JSON object counts. One
    // that isn't valid JSON counts as missing and never breaks the list.
    const pieces = new Map(); // release key -> Map(type -> value)
    for (const row of all('SELECT releaseKey, gamePieceTypeId, value FROM GamePieces')) {
      const type = typeNames.get(row.gamePieceTypeId);
      if (typeof row.releaseKey !== 'string' || !type) continue;
      let value = null;
      try { value = JSON.parse(row.value); } catch { /* not valid JSON: missing */ }
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      let byType = pieces.get(row.releaseKey);
      if (!byType) { byType = new Map(); pieces.set(row.releaseKey, byType); }
      if (!byType.has(type)) byType.set(type, value);
    }

    // What's installed, by release key: the first row counts. The path can be
    // missing or empty; the game is still installed.
    const installedDirs = new Map(); // 'gog_<productId>' -> installationPath or null
    for (const row of all('SELECT productId, installationPath FROM InstalledBaseProducts')) {
      if (!ID.test(String(row.productId))) continue;
      const key = GOG_PREFIX + row.productId;
      if (!installedDirs.has(key)) installedDirs.set(key, typeof row.installationPath === 'string' && row.installationPath ? row.installationPath : null);
    }

    // What Galaxy is installing or updating right now, and in which folder.
    const goingDirs = new Map();
    for (const row of all('SELECT productId, installationPath FROM BaseModificationTargets')) goingDirs.set(GOG_PREFIX + row.productId, row.installationPath);

    // The candidates: GOG's own owned games (games of other stores, 'steam_'
    // keys, are left out), plus every installed game, owned or not.
    const candidates = new Map(); // release key -> whether it's owned
    for (const key of owned) if (GOG_KEY.test(key)) candidates.set(key, true);
    for (const key of installedDirs.keys()) if (!candidates.has(key)) candidates.set(key, false);

    const result = [];
    for (const [key, isOwned] of candidates) {
      const match = GOG_KEY.exec(key);
      if (!match) continue; // only GOG's own games, digits after 'gog_'
      const props = properties.get(key) || {};
      if (props.isDlc === 1) continue; // DLC
      const installed = installedDirs.has(key);
      const here = installed || goingDirs.has(key);
      if (!here && props.isVisibleInLibrary === 0) continue; // hidden, and nothing installed
      const of = pieces.get(key) || new Map();
      const name = textOf(of.get('title'), 'title') || textOf(of.get('originalTitle'), 'title');
      if (!name) continue; // a game without a title is skipped
      if (!here) {
        // Left out when Galaxy names systems and Windows isn't one of them; a
        // missing or empty list counts as for every system.
        const compat = of.get('osCompatibility');
        if (compat && Array.isArray(compat.supported) && compat.supported.length > 0
            && !compat.supported.some(s => s && s.slug === 'windows')) continue;
      }
      const entry = {
        ref: match[1],
        name,
        genres: genresOf(of.get('meta'), of.get('originalMeta')),
        cover: imageUrl(of.get('originalImages'), 'verticalCover'),
        hero: imageUrl(of.get('originalImages'), 'background'),
        installed,
        size: null, // Galaxy's database doesn't say how big the game is
      };
      if (installed) {
        const dir = installedDirs.get(key);
        if (dir) entry.installDir = dir;
        if (!isOwned) entry.access = 'none'; // installed, but no license any more
      } else if (typeof goingDirs.get(key) === 'string' && goingDirs.get(key)) {
        entry.unfinishedDir = goingDirs.get(key); // so a scan doesn't take it for installed
      }
      result.push(entry);
    }
    return result;
  } catch (err) {
    const wrapped = new Error(UNREADABLE);
    wrapped.detail = err; // the real error, for the log
    throw wrapped;
  } finally {
    if (db) db.close();
  }
}

/** Whether a game is being installed or updated: { state }, or null when Galaxy isn't
 *  working on it and it isn't installed. How far it is isn't known: the download size
 *  in Galaxy's jobs.db stayed at 0 during a whole install. */
function readProgress(ref, file = DB()) {
  if (!ID.test(String(ref)) || !fs.existsSync(file)) return null;
  let db = null;
  try {
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(file, { readOnly: true });
    const has = table => Boolean(db.prepare(`SELECT 1 AS yes FROM ${table} WHERE productId = ?`).get(Number(ref)));
    if (has('BaseModificationTargets')) return { state: 'downloading' };
    return has('InstalledBaseProducts') ? { state: 'installed' } : null;
  } catch {
    return null; // asked again in a second
  } finally {
    if (db) db.close();
  }
}

/** The games Galaxy is installing or updating right now, as refs. */
function readGoing(file = DB()) {
  if (!fs.existsSync(file)) return [];
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare('SELECT productId FROM BaseModificationTargets').all().map(r => String(r.productId));
  } finally {
    db.close();
  }
}

module.exports = { readGog, readProgress, readGoing, DB, ID };
