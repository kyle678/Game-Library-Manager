/**
 * How an install in Steam is doing. Steam's manifest of a game says whether it is installed,
 * but its sizes are written only when a download starts and ends; Steam's content log says when
 * it starts, stops and goes on (see _stores/download-meter.js).
 */
const path = require('path');
const { downloadProgress } = require('./steam-files');
const { LogTail, WriteMeter, Downloads } = require('../_stores/download-meter');

/** One log line: { ref, at, change }, or null. `started`: has this app's download begun before? */
function parseLine(line, started = () => false) {
  const m = /^\[(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)\] AppID (\d+) (.*)$/.exec(line);
  if (!m) return null;
  const [, date, time, ref, text] = m;
  const entry = change => ({ ref, at: new Date(`${date}T${time}`).getTime(), change });
  // done and total: what is unpacked to disk, out of the whole game.
  const start = /^update started : .*\bstage (\d+)\/(\d+)/.exec(text);
  if (start) return entry({ state: 'downloading', done: Number(start[1]), total: Number(start[2]) || null });
  if (text.startsWith('starting commit')) return entry({ state: 'finishing' });
  const state = /^state changed : (.*)$/.exec(text);
  // A download that isn't running is waiting its turn, or paused (by the user, or for another one).
  if (state && !/Fully Installed|Update Running/.test(state[1])) return entry({ state: started(ref) ? 'paused' : 'queued' });
  return null;
}

class SteamDownloads {
  constructor(meter = new WriteMeter('steam.exe')) {
    this.tail = new LogTail();
    this.downloads = new Downloads(meter);
  }

  async progress(steamDir, ref, since) {
    const manifest = await downloadProgress(steamDir, ref);
    const from = since - 1000; // the log has whole seconds
    for (const line of await this.tail.lines(path.join(steamDir, 'logs', 'content_log.txt'))) {
      const entry = parseLine(line, app => {
        const game = this.downloads.games.get(app);
        return Boolean(game && game.at >= from && game.total);
      });
      if (entry) this.downloads.note(entry.ref, entry.at, entry.change);
    }
    const logged = this.downloads.progress(ref, from);
    if (!manifest || manifest.state === 'installed') return manifest;
    return logged || { state: manifest.state, total: manifest.total };
  }

  stop() {
    this.downloads.stop();
  }
}

module.exports = { SteamDownloads, parseLine };
