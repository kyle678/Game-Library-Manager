/**
 * Closes a store's app after a download, when it was this app that opened it.
 *
 * Only when nothing else is downloading there and no game from that store is being played; until
 * then it is looked at again now and then. The app is asked to quit (store-quit.cs) and never
 * ended by force. One the user opened, or closed and opened again, is left alone.
 */
const path = require('path');
const { spawn, execFile } = require('child_process');
const { buildCsHelper } = require('./cs-helper');

const SOURCE = path.join(__dirname, 'store-quit.cs');
const SETTLE_MS = 10000; // after a download: time for the store to finish up
const AGAIN_MS = 15000;

/** The process ids of a program, or null when it can't be told. */
function processIds(program) {
  return new Promise((resolve) => {
    execFile('tasklist.exe', ['/FI', `IMAGENAME eq ${program}`, '/NH', '/FO', 'CSV'], { windowsHide: true, timeout: 10000 }, (err, stdout) => {
      if (err) return resolve(null);
      const rows = [...stdout.matchAll(/^"([^"]+)","(\d+)"/gm)];
      return resolve(rows.filter(r => r[1].toLowerCase() === program.toLowerCase()).map(r => Number(r[2])));
    });
  });
}

/** Of a program's processes, the one that started the others (its web pages and so on). */
function mainProcess(program, pids) {
  return new Promise((resolve) => {
    const script = `Get-CimInstance Win32_Process -Filter "Name='${program}'" -Property ProcessId,ParentProcessId | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }`;
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 15000 }, (err, stdout) => {
      const all = err ? [] : stdout.split(/\r?\n/).map(l => l.trim().split(' ').map(Number)).filter(p => p.length === 2);
      const ids = new Set(all.map(([id]) => id));
      const main = all.filter(([id, parent]) => pids.includes(id) && !ids.has(parent));
      resolve(main.length === 1 ? main[0][0] : null);
    });
  });
}

async function askToQuit(dir, program, pids) {
  const pid = await mainProcess(program, pids);
  if (!pid) return false;
  const exe = await buildCsHelper(dir, SOURCE, 'glm-store-quit');
  return new Promise((resolve, reject) => {
    const child = spawn(exe, [String(pid)], { windowsHide: true, stdio: 'ignore' });
    child.on('error', reject);
    child.on('exit', code => resolve(code === 0));
  });
}

class StoreQuit {
  /**
   * @param {object} o
   * @param {() => string} o.dir where the helper is built
   * @param {(store: string) => { program: string, quitUrl: string|null }|null} o.app
   * @param {(store: string) => Promise<boolean>} o.busy is anything downloading there?
   * @param {(store: string) => boolean} o.playing is a game from there being played?
   * @param {(url: string) => Promise<void>} o.openUrl
   */
  constructor(o) {
    this.o = { ids: processIds, quit: (program, pids) => askToQuit(o.dir(), program, pids), settle: SETTLE_MS, again: AGAIN_MS, ...o };
    this.opened = new Map(); // store -> { pids: the program's first processes once it ran, timer }
  }

  /** Call right before a store's link is opened: is it this app that starts the store? */
  async before(store) {
    const app = this.o.app(store);
    if (!app) return;
    const ids = await this.o.ids(app.program);
    const known = this.opened.get(store);
    if (known && ids && known.pids && known.pids.some(id => ids.includes(id))) return; // still the one opened earlier
    this.forget(store);
    if (ids && ids.length === 0) this.opened.set(store, { pids: null, timer: null });
  }

  /** A download was seen running: the store is up now, so these are its processes. */
  async running(store) {
    const entry = this.opened.get(store);
    if (!entry || entry.pids) return;
    const app = this.o.app(store);
    const ids = app && await this.o.ids(app.program);
    if (ids && ids.length > 0 && !entry.pids) entry.pids = ids;
  }

  /** A download is done: close the store as soon as that's fine. */
  async done(store) {
    await this.running(store);
    this._later(store, this.o.settle);
  }

  _later(store, ms) {
    const entry = this.opened.get(store);
    if (!entry) return;
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => this._tryQuit(store, entry).catch(err => console.warn(`Could not close ${store}:`, err.message)), ms);
  }

  async _tryQuit(store, entry) {
    const app = this.o.app(store);
    const ids = app && await this.o.ids(app.program);
    if (this.opened.get(store) !== entry) return;
    const pids = entry.pids && ids ? entry.pids.filter(id => ids.includes(id)) : [];
    if (pids.length === 0) { this.forget(store); return; } // closed meanwhile, and maybe opened again by the user
    if (this.o.playing(store) || await this.o.busy(store)) { this._later(store, this.o.again); return; }
    if (this.opened.get(store) !== entry) return;
    this.forget(store);
    if (app.quitUrl) await this.o.openUrl(app.quitUrl);
    else if (!await this.o.quit(app.program, pids)) console.warn(`${store} was asked to quit after its download, but stayed open`);
  }

  forget(store) {
    const entry = this.opened.get(store);
    if (entry) clearTimeout(entry.timer);
    this.opened.delete(store);
  }

  stop() {
    for (const store of [...this.opened.keys()]) this.forget(store);
  }
}

module.exports = { StoreQuit, processIds };
