/**
 * How an install in Battle.net is doing, from its log: it notes the size when a download
 * gets going, and little after that, so what its Agent writes is counted
 * (see _stores/download-meter.js). When it's done is in product.db (battlenet-files.js).
 *
 *   … InstallState (prometheus): currentOperationStatus=Running bytesToDownload=… updatesToApplySize=… progress=0.001 …
 */
const fs = require('fs');
const path = require('path');
const { LogTail, WriteMeter, Downloads, asItStands } = require('../_stores/download-meter');
const { appDir } = require('./battlenet-files');

const STATES = { Running: 'downloading', Paused: 'paused', Waiting: 'queued', Initializing: 'queued' };

/** One log line: { uid, at, change }, or null when it isn't about a download's state. */
function parseLine(line) {
  const m = /^\w (\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d\.\d{3})\d* .*InstallState \((\w+)\):(.*)$/.exec(line);
  if (!m) return null;
  const fields = Object.fromEntries([...m[4].matchAll(/(\w+)=([\w.+-]+)/g)].map(f => [f[1], f[2]]));
  // Cancelling an install is an uninstall, and that is "Running" too.
  if (fields.currentOperation === 'Uninstall') return { uid: m[3], at: Date.parse(`${m[1]}T${m[2]}Z`), change: { state: 'cancelled' } };
  const state = Object.hasOwn(STATES, fields.currentOperationStatus || '') ? STATES[fields.currentOperationStatus] : null;
  if (!state) return null;
  const change = { state };
  const size = Number(fields.bytesToDownload);
  if (size > 0) {
    change.size = size;
    change.total = Number(fields.updatesToApplySize) || size;
    change.done = (Number(fields.progress) || 0) * change.total;
  }
  return { uid: m[3], at: Date.parse(`${m[1]}T${m[2]}Z`), change };
}

/** Whether closing Battle.net's window leaves it running. Otherwise it may quit, and the download stop. */
async function closesToTray(file = path.join(process.env.APPDATA || '', 'Battle.net', 'Battle.net.config')) {
  try {
    const { Client } = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    return String(Client.HideOnClose) === 'true';
  } catch {
    return false;
  }
}

class BattleNetDownloads {
  constructor(dir = path.join(appDir(), 'Logs'), meter = new WriteMeter('Agent.exe')) {
    this.dir = dir;
    this.tail = new LogTail();
    this.downloads = new Downloads(meter);
  }

  async _read() {
    // A new log each time Battle.net starts; their names sort by date.
    const names = (await fs.promises.readdir(this.dir).catch(() => [])).filter(n => /^battle\.net-\d.*\.log$/i.test(n)).sort();
    if (names.length > 0) {
      for (const line of await this.tail.lines(path.join(this.dir, names[names.length - 1]))) {
        const entry = parseLine(line);
        if (entry) this.downloads.note(entry.uid, entry.at, entry.change);
      }
    }
  }

  async progress(uid, since) {
    await this._read();
    return this.downloads.progress(uid, since);
  }

  /** What was last heard of a download that began before `since`. */
  async earlier(uid, since) {
    await this._read();
    return asItStands(this.downloads.earlier(uid, since), 'Agent.exe');
  }

  stop() {
    this.downloads.stop();
  }
}

module.exports = { BattleNetDownloads, parseLine, closesToTray };
