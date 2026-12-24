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

const PLACEHOLDER = 14e9;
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

const agentDir = () => path.join(process.env.ProgramData || 'C:\\ProgramData', 'Battle.net', 'Agent');

/** The newest of the Agent's logs of a kind ('Operations', 'Agent'), newest first: full paths. */
async function agentLogs(kind, dir = agentDir()) {
  const versions = (await fs.promises.readdir(dir).catch(() => [])).filter(n => /^Agent\.\d+$/.test(n));
  const logs = await Promise.all(versions.map(async (v) => {
    const folder = path.join(dir, v, 'Logs');
    return (await fs.promises.readdir(folder).catch(() => [])).filter(n => n.startsWith(`${kind}-2`) && n.endsWith('.log')).map(n => path.join(folder, n));
  }));
  return logs.flat().sort((a, b) => path.basename(b).localeCompare(path.basename(a)));
}

/**
 * The products something is being downloaded for, from the Agent's operations log. An
 * operation is queued, and finishes, also when it's paused or cancelled.
 */
function runningOperations(text) {
  const running = new Set();
  for (const line of text.split('\n')) {
    const m = /\] (Queue operation -|Process finished) OP_\w+ for '(\w+)'/.exec(line);
    if (m) running[m[1] === 'Process finished' ? 'delete' : 'add'](m[2]);
  }
  return running;
}

/** What the Agent said games need, once their install window was opened: Map of uid -> bytes. */
async function neededSpace(dir = agentDir()) {
  const sizes = new Map();
  for (const file of await agentLogs('Agent', dir)) {
    let uid = null;
    for (const line of (await fs.promises.readFile(file, 'utf8').catch(() => '')).split('\n')) {
      const request = /\bRequest \w+ \/(?:install|update|game)\/(\w+)/.exec(line);
      if (request) uid = request[1];
      const space = /"required_space": (\d+)/.exec(line);
      // A low placeholder comes first, until the Agent has worked it out.
      if (space && uid) sizes.set(uid, Math.max(sizes.get(uid) || 0, Number(space[1])));
    }
  }
  for (const [uid, size] of sizes) if (size <= PLACEHOLDER) sizes.delete(uid);
  return sizes;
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

/** Is anything coming in, an update too? */
async function busy(dir = agentDir()) {
  const [newest] = await agentLogs('Operations', dir);
  return Boolean(newest) && runningOperations(await fs.promises.readFile(newest, 'utf8').catch(() => '')).size > 0;
}

module.exports = { BattleNetDownloads, parseLine, closesToTray, runningOperations, neededSpace, busy };
