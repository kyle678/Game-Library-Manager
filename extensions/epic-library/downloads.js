/**
 * How an install in the Epic Games Launcher is doing, from the launcher's own log: it notes
 * when an install is accepted, starts, is paused, goes on and ends. How far a download is
 * isn't in there, only its size.
 */
const fs = require('fs');
const path = require('path');

const fsp = fs.promises;
const launcherDir = () => path.join(process.env.LOCALAPPDATA || '', 'com.epicgames.eglv2');
const FIRST_READ = 4 * 1024 * 1024; // of a log already there

const EVENTS = {
  'User.GameInstallRequested': f => (f.result === 'accepted' ? { state: 'queued' } : null),
  'Download.Started': f => ({ state: 'downloading', total: Number(f.total_download_bytes) || null }),
  'Download.Paused': () => ({ state: 'paused' }),
  'Download.Resumed': () => ({ state: 'downloading' }),
  'Download.Ended': f => ({ state: f.result === 'completed' ? 'installed' : 'cancelled' }),
};

/** One log line: { ref, at, change }, or null when it isn't about an install. */
function parseLine(line) {
  const event = /\bevent ([\w.]+) category=/.exec(line);
  const make = event && Object.hasOwn(EVENTS, event[1]) && EVENTS[event[1]];
  if (!make) return null;
  const fields = {};
  for (const [, key, text, bare] of line.matchAll(/(\w+)=(?:"([^"]*)"|(\S+))/g)) fields[key] = text !== undefined ? text : bare;
  const at = Date.parse(line.slice(0, line.indexOf(' ')));
  const change = make(fields);
  if (!change || !Number.isFinite(at) || !fields.namespace_id || !fields.item_id || !fields.app_name) return null;
  return { ref: `${fields.namespace_id}:${fields.item_id}:${fields.app_name}`, at, change };
}

class DownloadLog {
  constructor(dir = path.join(launcherDir(), 'logs')) {
    this.dir = dir;
    this.file = null;
    this.offset = 0;
    this.rest = Buffer.alloc(0);
    this.installs = new Map(); // ref -> { state, total, at }
  }

  async progress(ref, since) {
    await this._read();
    const install = this.installs.get(ref);
    return install && install.at >= since ? { state: install.state, total: install.total, done: null } : null;
  }

  /** Read what was added since the last time. The launcher starts a new log each time it starts. */
  async _read() {
    const names = (await fsp.readdir(this.dir).catch(() => [])).filter(n => /^EpicGamesLauncher_.*\.log$/i.test(n)).sort();
    if (names.length === 0) return;
    const file = path.join(this.dir, names[names.length - 1]);
    const handle = await fsp.open(file, 'r');
    try {
      const { size } = await handle.stat();
      if (file !== this.file || size < this.offset) {
        this.file = file;
        this.offset = Math.max(0, size - FIRST_READ);
        this.rest = Buffer.alloc(0);
      }
      const buf = Buffer.alloc(Math.min(size - this.offset, FIRST_READ));
      const { bytesRead } = await handle.read(buf, 0, buf.length, this.offset);
      this.offset += bytesRead;
      const data = Buffer.concat([this.rest, buf.subarray(0, bytesRead)]);
      const end = data.lastIndexOf(10) + 1; // an unfinished last line waits for the next read
      this.rest = data.subarray(end);
      for (const line of data.toString('utf8', 0, end).split('\n')) this._line(line);
    } finally {
      await handle.close();
    }
  }

  _line(line) {
    const entry = parseLine(line);
    if (!entry) return;
    const known = this.installs.get(entry.ref);
    this.installs.set(entry.ref, { total: (known && known.total) || null, ...entry.change, at: entry.at });
  }
}

/** Does closing the launcher's window leave it running in the tray? Only then is it closed. */
async function closesToTray() {
  const text = await fsp.readFile(path.join(launcherDir(), 'settings', 'app-settings.json'), 'utf8').catch(() => '{}');
  try {
    const find = o => o && typeof o === 'object' && (o.minimizeToTray === true || Object.values(o).some(find));
    return Boolean(find(JSON.parse(text)));
  } catch {
    return false;
  }
}

module.exports = { DownloadLog, parseLine, closesToTray };
