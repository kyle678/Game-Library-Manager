/**
 * What the itch app keeps readable on this PC: its own SQLite database,
 * %APPDATA%\itch\db\butler.db, read with Node's built-in node:sqlite, read-only
 * (it's in WAL mode) and never written to. The profiles' key column is never
 * selected, and there's no SELECT *: only the named columns below.
 *
 * Tables that matter (from itch's public butler source):
 *   profiles:          id, last_connected (ISO time)
 *   download_keys:     id, game_id, owner_id (= profiles.id): a row means that
 *                      profile owns the game; one game can have several keys.
 *   games:             id, title, classification ('game', 'tool', 'assets',
 *                      'game_mod', 'physical_game', 'soundtrack', 'other',
 *                      'comic', 'book'), cover_url, still_cover_url,
 *                      windows/linux/osx (empty or NULL = not for that system,
 *                      otherwise 'all', '386' or 'amd64'), type ('default',
 *                      'html', ...)
 *   caves:             installed copies: id, game_id, installed_at (NULL while
 *                      the first install isn't finished), installed_size,
 *                      install_location_id, install_folder_name,
 *                      custom_install_folder
 *   install_locations: id, path
 *   downloads:         installs and updates being done: id, game_id, reason, started_at
 *                      (NULL while it waits), finished_at (NULL until it's done, also
 *                      set when it failed), error, install_folder, discarded (0 or 1).
 *                      A first install has no cave until it's finished, though its
 *                      folder already has files.
 *
 * The format isn't documented and isn't stable: what doesn't fit is an error
 * with a plain message for the user, never a guessed list.
 */
const fs = require('fs');
const path = require('path');

const DB = () => path.join(process.env.APPDATA || '', 'itch', 'db', 'butler.db');
const ID = /^\d+$/;

const NOT_HERE = "The itch app isn't on this PC, or hasn't been opened yet.";
const NO_PROFILE = 'Sign in to the itch app, open your library there, and rescan.';
const UNREADABLE = "The itch app's list couldn't be read. A new version of itch may have changed it.";

/** Where an installed copy's folder is: the custom one when it isn't empty, otherwise the location's path plus the folder name. */
function folderOf(cave) {
  if (cave.custom_install_folder) return cave.custom_install_folder;
  if (cave.path && cave.install_folder_name) return path.join(cave.path, cave.install_folder_name);
  return null;
}

/** ISO time as a number for comparing; NULL or unreadable is the oldest there is. */
const when = text => { const t = Date.parse(text || ''); return Number.isNaN(t) ? -Infinity : t; };

/**
 * The games the user owns in the itch app, installed or not:
 * [{ ref, name, cover, installed, installDir?, unfinishedDir?, size }],
 * ref the game's id as text. Owned: a download key of the most recently
 * connected profile, plus every game with an install, finished or not (free
 * games on itch have no key). Throws an Error with one of the plain messages above when the list
 * can't be read; for the last of those, err.detail holds the real error, for
 * the log.
 */
function readItch(file = DB()) {
  if (!fs.existsSync(file)) throw new Error(NOT_HERE);
  let db = null;
  try {
    // Required only here: built into Node, and the extension loads without it.
    const { DatabaseSync } = require('node:sqlite');
    // Read-only, so the app's database is never written to. A WAL database whose
    // -shm can't be written (the app was closed mid-write) fails here; that lands
    // in the unreadable message below, with the real error in err.detail.
    db = new DatabaseSync(file, { readOnly: true });
    const all = (sql, ...params) => db.prepare(sql).all(...params);

    // The most recently connected profile counts.
    const profiles = all('SELECT id, last_connected FROM profiles');
    if (profiles.length === 0) throw Object.assign(new Error(NO_PROFILE), { itch: true });
    const latest = profiles.reduce((best, p) => (when(p.last_connected) > when(best.last_connected) ? p : best), profiles[0]);

    const owned = new Set(all('SELECT game_id FROM download_keys WHERE owner_id = ?', latest.id).map(k => k.game_id));
    const games = all('SELECT id, title, classification, cover_url, still_cover_url, windows, type FROM games');
    const caves = new Map();
    for (const c of all('SELECT c.id AS cave_id, c.game_id, c.installed_at, c.installed_size, c.install_folder_name, c.custom_install_folder, l.path FROM caves c LEFT JOIN install_locations l ON l.id = c.install_location_id')) {
      if (!caves.has(c.game_id)) caves.set(c.game_id, []);
      caves.get(c.game_id).push(c);
    }

    const going = new Map(all('SELECT game_id, install_folder FROM downloads WHERE finished_at IS NULL AND discarded = 0').map(d => [d.game_id, d.install_folder]));

    const result = [];
    for (const game of games) {
      if (game.classification !== 'game') continue;
      const name = typeof game.title === 'string' ? game.title.trim() : '';
      if (!name) continue; // a game without a title is skipped
      const id = String(game.id);
      if (!ID.test(id)) continue;
      const mine = caves.get(game.id) || [];
      const finished = mine.filter(c => c.installed_at);
      // The newest finished cave counts; equal stamps keep the later cave id, so
      // the choice doesn't depend on the order rows arrive in.
      let installed = null;
      for (const c of finished) {
        if (!installed) { installed = c; continue; }
        const [now, then] = [when(c.installed_at), when(installed.installed_at)];
        if (now > then || (now === then && c.cave_id > installed.cave_id)) installed = c;
      }
      const started = mine.length > 0 || going.has(game.id);
      if (!started && !owned.has(game.id)) continue; // not the user's
      if (!started && !game.windows) continue; // not for this system, and nothing installed or on its way
      const entry = { ref: id, name, cover: game.still_cover_url || game.cover_url || null, size: null };
      if (installed) {
        const dir = folderOf(installed);
        if (dir) entry.installDir = dir;
        entry.installed = true;
        if (installed.installed_size > 0) entry.size = installed.installed_size;
      } else {
        // Still downloading, so its folder says so and a
        // scan doesn't take it for an installed game. These have no stamps to
        // compare, so the one with the most downloaded counts (ties keep the
        // later cave id). A game with no caves at all has none.
        let unfinished = null;
        for (const c of mine) {
          if (!unfinished || c.installed_size > unfinished.installed_size || (c.installed_size === unfinished.installed_size && c.cave_id > unfinished.cave_id)) unfinished = c;
        }
        const dir = going.get(game.id) || (unfinished && folderOf(unfinished));
        if (dir) entry.unfinishedDir = dir;
        entry.installed = false;
      }
      result.push(entry);
    }
    return result;
  } catch (err) {
    if (err && err.itch) throw err; // already a plain message for the user
    const wrapped = new Error(UNREADABLE);
    wrapped.detail = err; // the real error, for the log
    throw wrapped;
  } finally {
    if (db) db.close();
  }
}

/**
 * How a game's install is doing, as { state }, or null when nothing is known. itch keeps
 * no sizes there, so there are none here. `since`: when the user started it, in ms.
 */
function readProgress(ref, since = 0, file = DB()) {
  if (!ID.test(String(ref)) || !fs.existsSync(file)) return null;
  let db = null;
  try {
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(file, { readOnly: true });
    const id = Number(ref);
    const rows = db.prepare('SELECT started_at, finished_at, error, discarded FROM downloads WHERE game_id = ? ORDER BY position DESC').all(id);
    const now = rows.find(d => !d.finished_at && !d.discarded);
    if (now) return { state: now.started_at ? 'downloading' : 'queued' };
    if (rows.some(d => (d.error || d.discarded) && when(d.started_at) >= since)) return { state: 'cancelled' };
    const done = db.prepare('SELECT installed_at FROM caves WHERE game_id = ? AND installed_at IS NOT NULL').all(id);
    return done.length > 0 ? { state: 'installed' } : null;
  } catch {
    return null; // asked again in a second
  } finally {
    if (db) db.close();
  }
}

/** The games being installed or updated right now, as refs. */
function readGoing(file = DB()) {
  if (!fs.existsSync(file)) return [];
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return [...new Set(db.prepare('SELECT game_id FROM downloads WHERE finished_at IS NULL AND discarded = 0').all().map(d => String(d.game_id)))];
  } finally {
    db.close();
  }
}

module.exports = { readItch, readProgress, readGoing, DB, ID };
