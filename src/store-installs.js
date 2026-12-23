/**
 * Games being installed through a store's own app: keeps the store's windows out of the way
 * (store-window.cs) and follows the download, as far as the store's files tell.
 *
 * The helper is only a convenience: when it can't be built or started, the store's app opens
 * as it always did.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');

const SOURCE = path.join(__dirname, 'store-window.cs');
const POLL_MS = 1000;
const GIVE_UP_MS = 15 * 60 * 1000; // no download began: the user closed the store's window
const GONE_POLLS = 5; // a download that isn't there this many times was cancelled
const STATES = ['queued', 'downloading', 'paused', 'finishing', 'installed', 'cancelled'];

/** Builds the helper once per version of its source; resolves to the exe. */
async function buildHelper(dir) {
  const source = fs.readFileSync(SOURCE, 'utf8');
  const version = crypto.createHash('sha1').update(source).digest('hex').slice(0, 10);
  const exe = path.join(dir, `glm-store-window-${version}.exe`);
  if (fs.existsSync(exe)) return exe;
  const csc = path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  if (!fs.existsSync(csc)) throw new Error('The .NET Framework C# compiler (csc.exe) was not found');
  fs.mkdirSync(dir, { recursive: true });
  for (const name of fs.readdirSync(dir)) {
    if (/^glm-store-window-.*\.(exe|cs|tmp)$/i.test(name)) try { fs.unlinkSync(path.join(dir, name)); } catch { /* in use */ }
  }
  const cs = path.join(dir, `glm-store-window-${version}.cs`);
  const tmp = `${exe}.${process.pid}.tmp`;
  fs.writeFileSync(cs, `\ufeff${source}`);
  try {
    await new Promise((resolve, reject) => {
      execFile(csc, ['/nologo', '/target:winexe', '/platform:x64', '/optimize+', `/out:${tmp}`, cs], { windowsHide: true, timeout: 60000 },
        (err, stdout) => (err ? reject(new Error(`Could not build the store window helper: ${String(stdout).trim() || err.message}`)) : resolve()));
    });
    fs.renameSync(tmp, exe);
  } finally {
    for (const file of [cs, tmp]) try { fs.unlinkSync(file); } catch { /* already gone */ }
  }
  return exe;
}

/** What a store's progress() gave, checked: { state, done, total } (bytes, or null when unknown), or null. */
function cleanProgress(value) {
  if (!value || !STATES.includes(value.state)) return null;
  const size = n => (Number.isFinite(n) && n >= 0 ? n : null);
  const total = size(value.total) || null;
  const done = total && size(value.done) !== null ? Math.min(value.done, total) : null;
  return { state: value.state, done, total };
}

class StoreInstalls {
  /**
   * @param {object} o
   * @param {() => string} o.dir where the helper is built
   * @param {() => bigint|null} o.appWindow the app's window handle
   * @param {(store: string, ref: string, since: number) => Promise<object|null>} o.progress
   * @param {(list: object[]) => void} o.onChange the installs under way, after any change
   * @param {(install: object) => void} o.onInstalled
   */
  constructor(o) {
    this.o = o;
    this.installs = new Map(); // `${store}:${ref}` -> install
    this.helper = null;
    this.timer = null;
    this.polling = false;
  }

  list() {
    return [...this.installs.values()].filter(i => i.progress).map(i => ({ id: i.id, store: i.store, label: i.label, ...i.progress }));
  }

  /** Call right before opening the store's link. Never throws. */
  async before(windows) {
    this.stopHelper();
    if (!windows || process.platform !== 'win32') return;
    try {
      const app = this.o.appWindow();
      if (!app) return;
      const exe = await buildHelper(this.o.dir());
      const child = spawn(exe, [String(app), windows.process, windows.title, windows.dialogs ? 'dialogs' : 'main'], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
      this.helper = child;
      child.stdin.on('error', () => {});
      child.on('exit', () => { if (this.helper === child) this.helper = null; });
      // The link opens once the helper knows which windows were there before.
      await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', resolve);
        child.stdout.once('data', resolve);
        setTimeout(resolve, 3000);
      });
    } catch (err) {
      this.helper = null;
      console.warn('The store\'s window is left where it opens:', err.message);
    }
  }

  /** Follow a game's download from now on. */
  track({ id, store, label, ref, closeWhenStarted }) {
    this.installs.set(`${store}:${ref}`, { id, store, label, ref, since: Date.now(), closeWhenStarted, progress: null, gone: 0 });
    if (!this.timer) this.timer = setInterval(() => this.poll(), POLL_MS);
  }

  async poll() {
    if (this.polling) return;
    this.polling = true;
    let changed = false;
    try {
      for (const [key, install] of [...this.installs]) {
        if (install.finished) continue;
        const progress = cleanProgress(await this.o.progress(install.store, install.ref, install.since).catch(() => null));
        if (this.installs.get(key) !== install) continue;
        if (!progress) {
          install.gone++;
          const drop = install.progress ? install.gone >= GONE_POLLS : Date.now() - install.since > GIVE_UP_MS;
          if (drop) { this.installs.delete(key); changed = true; }
          continue;
        }
        install.gone = 0;
        if (install.closeWhenStarted) { install.closeWhenStarted = false; this.closeStore(); }
        if (progress.state === 'installed' || progress.state === 'cancelled') {
          if (progress.state === 'installed') {
            // Shown as installed until the library has been scanned again.
            install.progress = progress;
            install.finished = true;
            this.o.onInstalled(install);
          } else this.installs.delete(key);
          changed = true;
        } else if (JSON.stringify(progress) !== JSON.stringify(install.progress)) {
          install.progress = progress;
          changed = true;
        }
      }
    } finally {
      this.polling = false;
    }
    if (![...this.installs.values()].some(i => !i.finished)) { clearInterval(this.timer); this.timer = null; }
    if (changed) this.o.onChange(this.list());
  }

  /** The library was scanned: finished installs show as games now. */
  scanned() {
    const finished = [...this.installs].filter(([, i]) => i.finished);
    for (const [key] of finished) this.installs.delete(key);
    if (finished.length > 0) this.o.onChange(this.list());
  }

  /** Close the store's main window, if this install opened it. */
  closeStore() {
    if (this.helper) this.helper.stdin.write('close\n');
  }

  stopHelper() {
    if (this.helper) this.helper.stdin.end(); // it ends when its input does
    this.helper = null;
  }

  stop() {
    this.stopHelper();
    clearInterval(this.timer);
    this.timer = null;
    this.installs.clear();
  }
}

module.exports = { StoreInstalls, buildHelper, cleanProgress };
