/**
 * How an install in the EA app is doing. Its log notes each change of a game's state
 * (baseSlug=[…] installedStatus=[…]), but no sizes, so there's no percentage.
 */
const path = require('path');
const { LogTail } = require('../_stores/download-meter');

const LOG = () => path.join(process.env.LOCALAPPDATA || '', 'Electronic Arts', 'EA Desktop', 'Logs', 'EADesktopVerbose.log');

function stateOf(status) {
  if (/^installed$/i.test(status)) return 'installed';
  if (/pause/i.test(status)) return 'paused';
  if (/queue|pending/i.test(status)) return 'queued';
  if (/download|installing|inprogress/i.test(status)) return 'downloading';
  return null; // NotInstalled, or something new
}

/** { slug, at, state } from a log line, or null. */
function parseLine(line) {
  const m = /\[(\d{4}-\d\d-\d\dT[\d:.]+Z)\].*\bbaseSlug=\[([^\]]+)\] installedStatus=\[([^\]]+)\]/.exec(line);
  const state = m && stateOf(m[3]);
  return state ? { slug: m[2], at: Date.parse(m[1]), state } : null;
}

class EaDownloads {
  constructor(file = LOG()) {
    this.file = file;
    this.tail = new LogTail();
    this.games = new Map();
  }

  async progress(slug, since) {
    for (const line of await this.tail.lines(this.file)) {
      const entry = parseLine(line);
      if (entry) this.games.set(entry.slug, entry);
    }
    const game = this.games.get(slug);
    return game && game.at >= since ? { state: game.state, done: null, total: null } : null;
  }

  stop() {
    this.games.clear();
  }
}

module.exports = { EaDownloads, parseLine };
