/**
 * How an install in the Epic Games Launcher is doing, from the launcher's own log: it notes
 * when an install is accepted, starts, is paused, goes on and ends (see _stores/download-meter.js).
 */
const fs = require('fs');
const path = require('path');
const { LogTail, WriteMeter, Downloads, asItStands } = require('../_stores/download-meter');

const fsp = fs.promises;
const launcherDir = () => path.join(process.env.LOCALAPPDATA || '', 'com.epicgames.eglv2');

const EVENTS = {
  'User.GameInstallRequested': f => (f.result === 'accepted' ? { state: 'queued', done: 0, total: null, size: null } : null),
  // What an update writes isn't known: the size on disk may be the whole game's.
  'Download.Started': f => ({ state: 'downloading', total: (!f.source || f.source === 'fresh_install') && Number(f.total_install_bytes) || null, size: Number(f.total_download_bytes) || null }),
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

class EpicDownloads {
  constructor(dir = path.join(launcherDir(), 'logs'), meter = new WriteMeter('EpicGamesLauncher.exe')) {
    this.dir = dir;
    this.tail = new LogTail();
    this.downloads = new Downloads(meter);
  }

  async _read() {
    // The launcher starts a new log each time it starts; their names sort by date.
    const names = (await fsp.readdir(this.dir).catch(() => [])).filter(n => /^EpicGamesLauncher_.*\.log$/i.test(n)).sort();
    if (names.length > 0) {
      for (const line of await this.tail.lines(path.join(this.dir, names[names.length - 1]))) {
        const entry = parseLine(line);
        if (entry) this.downloads.note(entry.ref, entry.at, entry.change);
      }
    }
  }

  async progress(ref, since, resumed = false) {
    await this._read();
    return resumed ? asItStands(this.downloads.earlier(ref, since), 'EpicGamesLauncher.exe') : this.downloads.progress(ref, since);
  }

  async busy() {
    await this._read();
    return this.downloads.busy();
  }

  async going() {
    await this._read();
    return this.downloads.going();
  }

  stop() {
    this.downloads.stop();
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

module.exports = { EpicDownloads, parseLine, closesToTray, launcherDir };
