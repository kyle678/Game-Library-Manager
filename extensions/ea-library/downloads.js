/**
 * How an install in the EA app is doing, from its log: each change of a game's state, and
 * while its download page is open, how much has come in:
 *
 *   … baseSlug=[syberia-2] installedStatus=[Active]        (then Installed, or NotInstalled again)
 *   … received download progress downloaded = [69554465], Kb/s = [67251.8], timeRemaining = [31.123789], offer = [Origin.OFR.50.…]
 *
 * The size isn't named, but follows from the speed and the time left. When the log goes quiet,
 * as it may with the window minimized, what EA's service writes is counted from there.
 */
const path = require('path');
const { LogTail, WriteMeter, asItStands } = require('../_stores/download-meter');

const LOG = () => path.join(process.env.LOCALAPPDATA || '', 'Electronic Arts', 'EA Desktop', 'Logs', 'EADesktopVerbose.log');

const QUIET_MS = 5000;

function stateOf(status) {
  if (/^installed$/i.test(status)) return 'installed';
  if (/^notinstalled$/i.test(status)) return 'none';
  if (/pause/i.test(status)) return 'paused';
  if (/queue|pending/i.test(status)) return 'queued';
  if (/active|download|installing|inprogress/i.test(status)) return 'downloading';
  return null; // something new
}

/** { slug, at, state } or { offerId, at, done, total } from a log line, or null. */
function parseLine(line) {
  const time = /\[(\d{4}-\d\d-\d\dT[\d:.]+Z)\]/.exec(line);
  if (!time) return null;
  const at = Date.parse(time[1]);
  const status = /\bbaseSlug=\[([^\]]+)\] installedStatus=\[([^\]]+)\]/.exec(line);
  if (status) {
    const state = stateOf(status[2]);
    return state && { slug: status[1], at, state };
  }
  const got = /received download progress downloaded = \[(\d+)\], Kb\/s = \[([\d.]+)\], timeRemaining = \[([\d.]+)\], offer = \[([^\]]+)\]/.exec(line);
  if (!got) return null;
  const done = Number(got[1]);
  const left = Number(got[2]) * 1000 * Number(got[3]);
  return { offerId: got[4], at, done, total: left > 0 ? Math.round(done + left) : null };
}

class EaDownloads {
  constructor(file = LOG(), running = undefined, meter = new WriteMeter('EABackgroundService.exe')) {
    this.meter = meter;
    this.file = file;
    this.running = running;
    this.tail = new LogTail();
    this.states = new Map(); // slug -> { at, state, began }
    this.sizes = new Map(); // offer id -> { at, done, total }
  }

  note(entry) {
    if (entry.offerId) {
      const total = entry.total || (this.sizes.get(entry.offerId) || {}).total || null;
      this.sizes.set(entry.offerId, { at: entry.at, done: entry.done, total, written: null });
      return;
    }
    const before = this.states.get(entry.slug);
    const going = before && !['installed', 'cancelled'].includes(before.state);
    if (entry.state === 'none') {
      // Said of every game when the EA app starts: only news of one that was being installed.
      if (going) this.states.set(entry.slug, { ...before, at: entry.at, state: 'cancelled' });
      return;
    }
    this.states.set(entry.slug, { at: entry.at, state: entry.state, began: going ? before.began : entry.at });
  }

  async _read() {
    for (const line of await this.tail.lines(this.file)) {
      const entry = parseLine(line);
      if (entry) this.note(entry);
    }
  }

  /** The short names of the games being installed. */
  async going() {
    await this._read();
    return [...this.states].filter(([, g]) => !['installed', 'cancelled'].includes(g.state)).map(([slug]) => slug);
  }

  /** Is anything coming in, an update too? */
  async busy() {
    await this._read();
    return [...this.states.values()].some(g => g.state === 'downloading' || g.state === 'queued');
  }

  async progress({ slug, offerId }, since) {
    await this._read();
    const game = this.states.get(slug);
    if (!game) return null;
    const { state, began } = game;
    if (state === 'installed' || state === 'cancelled') return game.at >= since && (state === 'installed' || began >= since) ? { state, done: null, total: null } : null;
    const size = this.sizes.get(offerId);
    const known = size && size.at >= began && size.total;
    let done = known ? size.done : null;
    if (known && state === 'downloading') {
      const written = this.meter.written();
      if (size.written === null) size.written = written; // as it was at the log's last figure
      else if (written > size.written && Date.now() - size.at > QUIET_MS) done = Math.max(done, Math.round(Math.min(done + written - size.written, size.total * 0.99)));
    }
    return asItStands({ state, done, total: known ? size.total : null }, 'EADesktop.exe', this.running);
  }

  stop() {
    this.meter.stop();
    this.states.clear();
    this.sizes.clear();
  }
}

module.exports = { EaDownloads, parseLine };
