/**
 * How an install in Steam is doing. Steam's manifest of a game says whether it is installed,
 * but its sizes are written only when a download starts and ends; Steam's content log says when
 * it starts, stops and goes on (see _stores/download-meter.js).
 */
const path = require('path');
const { downloadProgress } = require('./steam-files');
const { LogTail, WriteMeter, Downloads, asItStands } = require('../_stores/download-meter');

/** One log line: { ref, at, change }, or null. `started`: has this app's download begun before? */
function parseLine(line, started = () => false) {
  const m = /^\[(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)\] AppID (\d+) (.*)$/.exec(line);
  if (!m) return null;
  const [, date, time, ref, text] = m;
  const entry = change => ({ ref, at: new Date(`${date}T${time}`).getTime(), change });
  // size: what is downloaded. done and total: what is unpacked to disk, out of the whole game.
  const start = /^update started : download \d+\/(\d+),.*\bstage (\d+)\/(\d+)/.exec(text);
  if (start) return entry({ state: 'downloading', size: Number(start[1]) || null, done: Number(start[2]), total: Number(start[3]) || null });
  if (text.startsWith('starting commit')) return entry({ state: 'finishing' });
  const state = /^state changed : (.*)$/.exec(text);
  // A download that isn't running is waiting its turn, or paused (by the user, or for another one).
  if (!state || /Update Running/.test(state[1])) return null;
  if (/Fully Installed/.test(state[1])) {
    // An installed game: only an update that was begun counts, not one that waits for its time.
    if (!/Update Required/.test(state[1]) || !(started(ref) || /Update Queued/.test(state[1]))) return null;
  }
  return entry({ state: started(ref) ? 'paused' : 'queued' });
}

class SteamDownloads {
  constructor(meter = new WriteMeter('steam.exe')) {
    this.tail = new LogTail();
    this.uiTail = new LogTail();
    this.agreements = new Map(); // agreement -> { ref, at }: shown, not accepted yet
    this.downloads = new Downloads(meter);
  }

  async progress(steamDir, ref, since, resumed = false) {
    const manifest = await downloadProgress(steamDir, ref);
    const from = since - 1000; // the log has whole seconds
    for (const line of await this.tail.lines(path.join(steamDir, 'logs', 'content_log.txt'))) {
      const entry = parseLine(line, app => {
        const game = this.downloads.games.get(app);
        return Boolean(game && game.at >= from && game.total);
      });
      if (entry) this.downloads.note(entry.ref, entry.at, entry.change);
    }
    if (resumed) {
      if (!manifest || manifest.state === 'installed' || manifest.state === 'outdated') return manifest && manifest.state === 'installed' ? manifest : null;
      const known = this.downloads.earlier(ref, from);
      return asItStands(known ? { ...known, total: known.total || manifest.total } : manifest, 'steam.exe');
    }
    const logged = this.downloads.progress(ref, from);
    if (!manifest) return await this._asking(steamDir, ref, from) ? { state: 'asking' } : null;
    if (manifest.state === 'installed') return manifest;
    if (manifest.state === 'outdated') return logged; // null: the update hasn't been begun
    return logged || { state: manifest.state, total: manifest.total };
  }

  /** Is Steam showing an agreement of this game (EULA) that hasn't been accepted? */
  async _asking(steamDir, ref, from) {
    for (const line of await this.uiTail.lines(path.join(steamDir, 'logs', 'webhelper_js.txt'))) {
      const m = /^\[(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)\] SteamUI: INFO: (prompt for|accepted) eula ((\d+)_\S+)/.exec(line);
      if (!m) continue;
      if (m[3] === 'accepted') this.agreements.delete(m[4]);
      else this.agreements.set(m[4], { ref: m[5], at: new Date(`${m[1]}T${m[2]}`).getTime() });
    }
    return [...this.agreements.values()].some(a => a.ref === ref && a.at >= from);
  }

  stop() {
    this.downloads.stop();
  }
}

module.exports = { SteamDownloads, parseLine };
