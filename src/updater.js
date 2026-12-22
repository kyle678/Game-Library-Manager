// ===================================
// Updates: checks the GitHub repo's latest release, downloads its installer
// and runs it. A public repo needs no token; for a private one (or to avoid
// GitHub's rate limit for anonymous requests) the user pastes a GitHub token
// into Settings → General. The token is encrypted with the OS (safeStorage)
// before it's saved, and only ever sent to api.github.com.
// ===================================
const { app, safeStorage } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');

const REPO = require('../package.json').updateRepo || '';
const API = 'https://api.github.com';
const TOKEN_KEY = 'updateToken';
const CHECK_ON_START_KEY = 'updateCheckOnStart';
const START_DELAY_MS = 8000;
const UPDATED_FROM_KEY = 'updatedFrom';     // the version an update was started from
const NOTES_SHOWN_KEY = 'updateNotesShown'; // the last version whose notes opened by themselves
const NOTES_LIMIT = 10;
const INSTALLER_RE = /setup.*\.exe$/i;

let store = null;
let send = () => {};
let canQuit = () => true;
let quit = () => app.quit();

let state = {
  status: 'idle', // idle | checking | current | available | downloading | ready | error
  current: app.getVersion(),
  latest: null,
  notes: '',
  url: '',
  progress: 0,
  error: '',
  lastChecked: null,
};
let release = null;   // { version, installers, manifest } of the newest release found
let installerPath = null;
let installerSha512 = null; // the release's checksum for installerPath, checked again before it runs
let busy = null;      // the check or download running now

// -----------------------------------------------------------------
// State sent to the page
// -----------------------------------------------------------------

function publicState() {
  return {
    ...state,
    repo: REPO,
    hasToken: Boolean(store && store.get(TOKEN_KEY)),
    checkOnStart: store ? store.get(CHECK_ON_START_KEY, true) : true,
    canInstall: app.isPackaged,
  };
}

function setState(partial) {
  state = { ...state, ...partial };
  send('update-state', publicState());
}

// -----------------------------------------------------------------
// Token
// -----------------------------------------------------------------

function getToken() {
  const saved = store.get(TOKEN_KEY);
  if (!saved || !safeStorage.isEncryptionAvailable()) return '';
  try {
    return safeStorage.decryptString(Buffer.from(saved, 'base64'));
  } catch {
    return '';
  }
}

function setToken(token) {
  const clean = String(token || '').trim();
  if (!clean) {
    store.delete(TOKEN_KEY);
  } else {
    if (!/^[A-Za-z0-9_]{20,255}$/.test(clean)) throw new Error('That doesn\'t look like a GitHub token');
    if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows can\'t encrypt the token on this PC, so it wasn\'t saved');
    store.set(TOKEN_KEY, safeStorage.encryptString(clean).toString('base64'));
  }
  setState({ status: 'idle', error: '' });
  return publicState();
}

// -----------------------------------------------------------------
// GitHub
// -----------------------------------------------------------------

function headers(token, accept = 'application/vnd.github+json') {
  return {
    Accept: accept,
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    'User-Agent': 'game-library-manager-updater',
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

async function api(token, url, accept) {
  const res = await fetch(url, { headers: headers(token, accept), redirect: 'manual' });
  if (res.status === 401) throw new Error('GitHub didn\'t accept the token. Check it in Settings → General.');
  if (res.status === 404) {
    throw new Error(token
      ? 'No release found. The token may not have access to the repo, or nothing has been released yet.'
      : 'No release found. If the repo is private, add a GitHub token below.');
  }
  if (res.status === 403 || res.status === 429) {
    throw new Error(token
      ? 'GitHub refused the request (rate limit or missing permission).'
      : 'GitHub refused the request (its limit for checks without a token). Try again later, or add a GitHub token below.');
  }
  return res;
}

/**
 * An asset's bytes. GitHub answers with a redirect to a signed download URL on
 * another host; follow it without the token.
 */
async function assetResponse(token, asset) {
  const res = await api(token, `${API}/repos/${REPO}/releases/assets/${asset.id}`, 'application/octet-stream');
  if (res.status >= 300 && res.status < 400) {
    const location = res.headers.get('location');
    if (!location || !location.startsWith('https://')) throw new Error('GitHub gave an unexpected download address');
    const next = await fetch(location, { headers: { 'User-Agent': 'game-library-manager-updater' } });
    if (!next.ok) throw new Error(`Download failed (${next.status})`);
    return next;
  }
  if (!res.ok) throw new Error(`Download failed (${res.status})`);
  return res;
}

function parseVersion(text) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(text || '').trim());
  return m ? m.slice(1).map(Number) : null;
}

function isNewer(latest, current) {
  const a = parseVersion(latest);
  const b = parseVersion(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

/** The sha512 (base64) of `name` from electron-builder's latest.yml, or null. */
function expectedSha512(manifestText, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`url:\\s*${escaped}\\s+sha512:\\s*(\\S+)`).exec(manifestText);
  // A sha512 is 64 bytes: 88 base64 characters ending in "==". Anything else isn't one.
  return m && /^[A-Za-z0-9+/]{86}==$/.test(m[1]) ? m[1] : null;
}

/**
 * The installer to download and its checksum: the first installer asset that
 * latest.yml lists a sha512 for. Null when there's none, and then nothing is
 * downloaded, because an installer that can't be checked never runs.
 */
function pickInstaller(installers, manifestText) {
  for (const installer of installers || []) {
    const sha512 = expectedSha512(String(manifestText || ''), installer.name);
    if (sha512) return { installer, sha512 };
  }
  return null;
}

function updatesDir() {
  return path.join(app.getPath('userData'), 'updates');
}

function sha512Of(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha512');
    fs.createReadStream(file)
      .on('data', chunk => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('base64')));
  });
}

// -----------------------------------------------------------------
// Check, download, install
// -----------------------------------------------------------------

async function check({ download = true } = {}) {
  if (busy) return busy;
  busy = (async () => {
    try {
      if (!REPO) throw new Error('No update repo is set in package.json');
      const token = getToken(); // optional: only a private repo needs one
      setState({ status: 'checking', error: '' });
      const res = await api(token, `${API}/repos/${REPO}/releases/latest`);
      if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
      const data = await res.json();
      const latest = String(data.tag_name || '').replace(/^v/, '');
      const installers = (data.assets || []).filter(a => INSTALLER_RE.test(a.name));
      const manifest = (data.assets || []).find(a => a.name === 'latest.yml');
      const lastChecked = new Date().toISOString();
      if (!isNewer(latest, state.current) || !installers.length) {
        release = null;
        setState({ status: 'current', latest, notes: '', url: data.html_url || '', lastChecked });
        return publicState();
      }
      release = { version: latest, installers, manifest };
      setState({ status: 'available', latest, notes: String(data.body || ''), url: data.html_url || '', lastChecked, progress: 0 });
      if (download) await downloadLatest(token);
      return publicState();
    } catch (err) {
      setState({ status: 'error', error: String(err.message || err) });
      return publicState();
    }
  })();
  // Cleared here, not inside: a check that ends without awaiting would clear it before it was set.
  busy.finally(() => { busy = null; });
  return busy;
}

const NO_CHECKSUM = 'This release has no checksum for its installer, so it wasn\'t downloaded.';

async function downloadLatest(token) {
  installerPath = null;
  installerSha512 = null;
  // The checksum comes first: without one nothing is downloaded, reused or run.
  if (!release.manifest) throw new Error(NO_CHECKSUM);
  const manifestText = await (await assetResponse(token, release.manifest)).text();
  const picked = pickInstaller(release.installers, manifestText);
  if (!picked) throw new Error(NO_CHECKSUM);
  const { installer, sha512: expected } = picked;

  const dir = updatesDir();
  await fs.promises.mkdir(dir, { recursive: true });
  const target = path.join(dir, path.basename(installer.name));

  // Already downloaded on an earlier start. Reused only if it still matches.
  if (fs.existsSync(target) && (await fs.promises.stat(target)).size === installer.size &&
      await sha512Of(target) === expected) {
    installerPath = target;
    installerSha512 = expected;
    setState({ status: 'ready', progress: 1 });
    return;
  }

  // Drop installers of older releases.
  for (const name of await fs.promises.readdir(dir)) {
    await fs.promises.rm(path.join(dir, name), { force: true }).catch(() => {});
  }

  setState({ status: 'downloading', progress: 0 });
  const res = await assetResponse(token, installer);
  const partial = `${target}.part`;
  const out = fs.createWriteStream(partial);
  const hash = crypto.createHash('sha512');
  const total = installer.size || Number(res.headers.get('content-length')) || 0;
  let received = 0;
  let lastSent = 0;
  try {
    for await (const chunk of res.body) {
      hash.update(chunk);
      received += chunk.length;
      if (!out.write(chunk)) await new Promise(resolve => out.once('drain', resolve));
      const now = Date.now();
      if (total && now - lastSent > 250) {
        lastSent = now;
        setState({ progress: received / total });
      }
    }
    await new Promise((resolve, reject) => out.end(err => (err ? reject(err) : resolve())));
  } catch (err) {
    out.destroy();
    await fs.promises.rm(partial, { force: true }).catch(() => {});
    throw err;
  }

  if ((total && received !== total) || (installer.size && received !== installer.size)) {
    await fs.promises.rm(partial, { force: true });
    throw new Error('The download was cut short. Try again.');
  }
  if (hash.digest('base64') !== expected) {
    await fs.promises.rm(partial, { force: true });
    throw new Error('The downloaded installer didn\'t match the release, so it was deleted.');
  }
  await fs.promises.rename(partial, target);
  installerPath = target;
  installerSha512 = expected;
  setState({ status: 'ready', progress: 1 });
}

async function install() {
  if (state.status !== 'ready' || !installerPath || !installerSha512 || !fs.existsSync(installerPath)) {
    throw new Error('No update has been downloaded');
  }
  if (!app.isPackaged) throw new Error('Updates install only in the installed app, not when run from source');
  if (!canQuit()) throw new Error('A game is being tracked. Update once it has closed.');
  // The installer waits in a folder anything running as the user can write to,
  // so check it again right before it runs.
  if (await sha512Of(installerPath) !== installerSha512) {
    await fs.promises.rm(installerPath, { force: true }).catch(() => {});
    installerPath = null;
    installerSha512 = null;
    const error = 'The downloaded installer changed since it was checked, so it was deleted. Check for updates again.';
    setState({ status: 'error', error, progress: 0 });
    throw new Error(error);
  }
  store.set(UPDATED_FROM_KEY, state.current);
  // Silent install into the current folder, then start the app again.
  const child = spawn(installerPath, ['/S', '--updated', '--force-run'], { detached: true, stdio: 'ignore' });
  child.unref();
  setTimeout(quit, 300);
}

// -----------------------------------------------------------------
// What's new, opened once after an update
// -----------------------------------------------------------------

/** From GitHub's list of releases: those after `from` up to `current`, newest first. Only `current` when `from` isn't known. */
function notesBetween(releases, from, current) {
  return (releases || [])
    .filter(r => r && !r.draft && !r.prerelease)
    .map(r => ({ version: String(r.tag_name || '').replace(/^v/, ''), date: r.published_at || '', notes: String(r.body || '').trim() }))
    .filter(r => parseVersion(r.version) && !isNewer(r.version, current) && (from ? isNewer(r.version, from) : !isNewer(current, r.version)))
    .sort((a, b) => (isNewer(a.version, b.version) ? -1 : 1))
    .slice(0, NOTES_LIMIT);
}

async function fetchNotes(from) {
  const res = await api(getToken(), `${API}/repos/${REPO}/releases?per_page=30`);
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  return { version: state.current, releases: notesBetween(await res.json(), from, state.current) };
}

/**
 * The notes to open now, or null. The installer starts the app with --updated
 * after an update; one by hand (a downloaded installer) doesn't open them.
 */
async function notesAfterUpdate() {
  if (!process.argv.includes('--updated') || store.get(NOTES_SHOWN_KEY) === state.current) return null;
  const from = store.get(UPDATED_FROM_KEY);
  let found = null;
  for (const wait of [0, 5000, 20000]) { // the network may not be up yet
    if (wait) await new Promise(resolve => setTimeout(resolve, wait));
    try { found = await fetchNotes(from && isNewer(state.current, from) ? from : null); break; } catch (err) { console.error('Update notes failed:', err.message); }
  }
  if (!found || !found.releases.some(r => r.notes)) return null;
  store.set(NOTES_SHOWN_KEY, state.current);
  return found;
}

function setCheckOnStart(on) {
  store.set(CHECK_ON_START_KEY, Boolean(on));
  return publicState();
}

/**
 * @param {object} options
 * @param {import('electron-store')} options.store
 * @param {(channel: string, payload: any) => void} options.sendToRenderer
 * @param {Electron.IpcMain} options.ipcMain
 * @param {() => boolean} options.canQuit false while quitting would lose something (a game being tracked)
 * @param {() => void} options.quit
 */
function setup(options) {
  store = options.store;
  send = options.sendToRenderer;
  canQuit = options.canQuit || canQuit;
  quit = options.quit || quit;

  const { ipcMain } = options;
  ipcMain.handle('update-state', () => publicState());
  ipcMain.handle('update-check', () => check());
  ipcMain.handle('update-install', () => install());
  ipcMain.handle('update-notes', () => fetchNotes(null));
  ipcMain.handle('update-notes-after', () => notesAfterUpdate());
  ipcMain.handle('update-set-token', (event, token) => setToken(token));
  ipcMain.handle('update-set-check-on-start', (event, on) => setCheckOnStart(on));

  if (store.get(CHECK_ON_START_KEY, true)) {
    setTimeout(() => check().catch(() => {}), START_DELAY_MS);
  }
}

module.exports = { setup, isNewer, expectedSha512, pickInstaller, notesBetween };
