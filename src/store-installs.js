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
const DECIDE_MS = 4000; // after the store's small window went: time for the install to show up
const SPEED_MS = 6000; // the speed shown is the average of this long, so it doesn't jump about
const STATES = ['asking', 'queued', 'downloading', 'paused', 'finishing', 'installed', 'cancelled'];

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

/** Bytes a second over the last few seconds, or null when it can't be told yet. */
function speedOf(install, progress, now) {
  const samples = install.samples;
  if (progress.state !== 'downloading' || progress.done === null) { samples.length = 0; return null; }
  if (samples.length > 0 && progress.done < samples[samples.length - 1].done) samples.length = 0;
  samples.push({ at: now, done: progress.done });
  while (samples.length > 2 && now - samples[1].at >= SPEED_MS) samples.shift();
  const time = now - samples[0].at;
  return time >= 1500 ? Math.round((progress.done - samples[0].done) / time * 1000) : null;
}

class StoreInstalls {
  /**
   * @param {object} o
   * @param {() => string} o.dir where the helper is built
   * @param {() => bigint|null} o.appWindow the app's window handle
   * @param {(store: string, ref: string, since: number) => Promise<object|null>} o.progress
   * @param {(store: string, ref: string) => Promise<boolean>} o.asks may the store ask something first (an agreement)?
   * @param {(list: object[]) => void} o.onChange the installs under way, after any change
   * @param {(install: object) => void} o.onInstalled
   */
  constructor(o) {
    this.o = o;
    this.installs = new Map(); // `${store}:${ref}` -> install
    this.removals = new Map(); // file -> timer
    this.helper = null;
    this.current = null; // the install whose windows the helper keeps
    this.timer = null;
    this.polling = false;
  }

  list() {
    return [...this.installs.values()].filter(i => i.progress).map(i => ({ id: i.id, store: i.store, label: i.label, ...(i.update ? { update: true } : {}), ...i.progress }));
  }

  /** Call right before opening the store's link. Never throws. */
  async before(windows) {
    this.stopHelper();
    this.current = null;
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
        child.stdout.on('data', (chunk) => {
          resolve();
          if (this.helper !== child) return;
          if (/gone/.test(chunk)) this.dialogGone();
          if (/left/.test(chunk) && this.current) this.current.left = true;
        });
        setTimeout(resolve, 3000);
      });
    } catch (err) {
      this.helper = null;
      console.warn('The store\'s window is left where it opens:', err.message);
    }
  }

  /** Follow a game's download from now on: an install, or an update of an installed game. */
  track({ id, store, label, ref, closeWhen = null, update = false }) {
    this.current = { update, id, store, label, ref, since: Date.now(), closeWhen, progress: null, gone: 0, left: false, samples: [] };
    this.installs.set(`${store}:${ref}`, this.current);
    if (!this.timer) this.timer = setInterval(() => this.poll(), POLL_MS);
  }

  async poll() {
    if (this.polling) return;
    this.polling = true;
    let changed = false;
    try {
      for (const [key, install] of [...this.installs]) {
        if (install.finished) continue;
        let progress = cleanProgress(await this.o.progress(install.store, install.ref, install.since).catch(() => null));
        if (progress && progress.state === 'asking') {
          this.showStore(install);
          // Closed without an answer: no longer shown on the game, but still followed for a
          // while, in case the answer comes later.
          if (install.left) {
            if (install.progress) { install.progress = null; changed = true; }
            progress = null;
          }
          if (Date.now() - install.since > GIVE_UP_MS) progress = null;
        }
        if (this.installs.get(key) !== install) continue;
        if (!progress) {
          install.gone++;
          const drop = install.progress ? install.gone >= GONE_POLLS : Date.now() - install.since > GIVE_UP_MS;
          if (drop) { this.installs.delete(key); changed = true; }
          continue;
        }
        install.gone = 0;
        progress.speed = speedOf(install, progress, Date.now());
        // Only once the install is certain: before that, the store may still have something to ask.
        const started = progress.state !== 'asking' && !(install.closeWhen === 'downloading' && progress.state === 'queued');
        if (started && install.closeWhen) {
          install.closeWhen = null;
          if (this.current === install) this.closeStore();
        }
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

  /**
   * Follow an uninstall: `file` is what goes when the game does (its folder, or Steam's
   * manifest of it, as Steam leaves files it didn't install in the folder).
   */
  trackRemoval(file, onRemoved) {
    clearInterval(this.removals.get(file));
    const since = Date.now();
    const stop = () => { clearInterval(this.removals.get(file)); this.removals.delete(file); };
    this.removals.set(file, setInterval(() => {
      if (!fs.existsSync(file)) {
        stop();
        if (!this.current) this.closeStore(); // unless an install was begun meanwhile: the window is that one's
        onRemoved();
      } else if (Date.now() - since > GIVE_UP_MS) stop(); // the user said no
    }, POLL_MS));
  }

  /** The library was scanned: finished installs show as games now. */
  scanned() {
    const finished = [...this.installs].filter(([, i]) => i.finished);
    for (const [key] of finished) this.installs.delete(key);
    if (finished.length > 0) this.o.onChange(this.list());
  }

  /** The store's small window went: the user went on, is asked something in the big one, or stopped. */
  dialogGone() {
    const install = this.current;
    if (!install) { this.closeStore(); return; } // uninstalling: nothing follows
    setTimeout(async () => {
      if (this.current !== install || !install.closeWhen || install.progress) return;
      const asks = await this.o.asks(install.store, install.ref).catch(() => true);
      if (this.current !== install || !install.closeWhen || install.progress) return;
      // When in doubt it is shown: a question behind the app would never be answered.
      if (asks) this.showStore(install);
      else this.closeStore();
    }, DECIDE_MS);
  }

  /** Put the store's main window over the app, once: it has a question. */
  showStore(install) {
    if (this.current !== install || install.shown || !this.helper) return;
    install.shown = true;
    this.helper.stdin.write('show\n');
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
    this.current = null;
    for (const timer of this.removals.values()) clearInterval(timer);
    this.removals.clear();
    clearInterval(this.timer);
    this.timer = null;
    this.installs.clear();
  }
}

module.exports = { StoreInstalls, buildHelper, cleanProgress, speedOf };
