/**
 * Who's in your Discord voice channel, and who's talking, from the Discord desktop app's local
 * pipe. Discord only allows that for an application's own testers, so everyone uses an
 * application they made themselves (the one for Rich Presence works too).
 *
 * Connecting once: Discord asks the user to allow it and gives a code, which is exchanged for a
 * token at discord.com with the application's secret. The secret and token are kept in
 * discord-login in the data folder, encrypted by Windows, and never in the settings (those are in
 * library exports). After that it follows whichever voice channel the user is in.
 *
 * It's connected only while a game with the Discord overlay runs. It listens for who's there and
 * who talks; it can't hear anything, and nothing about it is saved except profile pictures.
 */
const fs = require('fs');
const path = require('path');
const { shell, safeStorage } = require('electron');
const { DiscordIpc } = require('../discord-presence/discord-ipc');

const PORTAL_URL = 'https://discord.com/developers/applications';
const TOKEN_URL = 'https://discord.com/api/oauth2/token';
const REDIRECT = 'http://localhost'; // has to be on the application's OAuth2 page; nothing is opened there
const SCOPES = ['rpc', 'rpc.voice.read', 'identify'];
const CHANNEL_EVENTS = ['VOICE_STATE_CREATE', 'VOICE_STATE_UPDATE', 'VOICE_STATE_DELETE', 'SPEAKING_START', 'SPEAKING_STOP'];
const ALLOW_MS = 2 * 60 * 1000;  // for the user to answer Discord's question
const RETRY_MS = 15000;

let ctx = null;
let hooks = null;
let wanted = false;
let pipe = null;
let retryTimer = null;
let busy = null;            // connecting now
let problem = null;         // why it isn't working, for Settings
let lasting = false;        // and it won't pass by itself
let channel = null;
const people = new Map();   // user id -> { name, picture, muted, deaf, talking }
let sent = '';

/** The app's pipe client, plus the events and longer waits this needs. */
class VoicePipe extends DiscordIpc {
  _onMessage(op, msg) {
    if (op === 1 && msg && msg.cmd === 'DISPATCH' && msg.evt !== 'READY') this.emit('event', msg.evt, msg.data || {});
    else super._onMessage(op, msg);
  }

  request(cmd, args, { wait } = {}) {
    const answer = super.request(cmd, args);
    const [nonce, entry] = [...this.pending].pop() || [];
    if (wait && entry) {
      clearTimeout(entry.timer);
      entry.timer = setTimeout(() => {
        this.pending.delete(nonce);
        entry.reject(new Error('Discord\'s question wasn\'t answered'));
      }, wait);
    }
    return answer;
  }

  /** SUBSCRIBE and UNSUBSCRIBE name their event beside the arguments. */
  listen(cmd, evt, args) {
    this._evt = evt;
    try { return super.request(cmd, args); } finally { this._evt = null; }
  }

  _write(op, payload) { return super._write(op, this._evt ? { ...payload, evt: this._evt } : payload); }
}

// -----------------------------------------------------------------
// The login
// -----------------------------------------------------------------

const loginFile = () => path.join(ctx.dataPath, 'discord-login');

function readLogin() {
  try {
    return JSON.parse(safeStorage.decryptString(fs.readFileSync(loginFile())));
  } catch {
    return null; // not connected yet, or saved by another Windows account
  }
}

function saveLogin(login) {
  ctx.ensureDataPath();
  fs.writeFileSync(loginFile(), safeStorage.encryptString(JSON.stringify(login)), { mode: 0o600 });
}

async function askForToken(login, grant) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: login.id, client_secret: login.secret, ...grant }),
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    const err = new Error(data.error === 'invalid_client' ? 'Discord didn\'t accept the client secret'
      : `Discord refused the sign-in (${data.error_description || data.error || res.status})`);
    err.refused = res.status >= 400 && res.status < 500 && res.status !== 429;
    throw err;
  }
  return { ...login, token: data.access_token, refresh: data.refresh_token || login.refresh, until: Date.now() + (data.expires_in || 3600) * 1000 };
}

/** From Settings: ask Discord for permission, with its own question on screen. */
async function connectAccount(id, secret) {
  const current = ctx;
  const old = readLogin();
  const login = { id: String(id || '').trim(), secret: String(secret || '').trim() || (old && old.id === String(id || '').trim() ? old.secret : '') };
  if (!/^\d{15,25}$/.test(login.id)) return { success: false, error: 'An application ID is a long number, like 1234567890123456789.' };
  if (!/^[\w-]{20,64}$/.test(login.secret)) return { success: false, error: 'That doesn\'t look like a client secret. It\'s on the application\'s OAuth2 page.' };
  if (!safeStorage.isEncryptionAvailable()) return { success: false, error: 'Windows can\'t encrypt the secret on this PC, so it wasn\'t saved.' };
  const asking = new VoicePipe(login.id);
  try {
    await asking.connect();
    const { code } = await asking.request('AUTHORIZE', { client_id: login.id, scopes: SCOPES }, { wait: ALLOW_MS });
    const done = await askForToken(login, { grant_type: 'authorization_code', code, redirect_uri: REDIRECT });
    const { user } = await asking.request('AUTHENTICATE', { access_token: done.token });
    if (ctx !== current) return { success: false, error: 'The extension was turned off' };
    saveLogin({ ...done, user: user ? user.global_name || user.username : null });
    problem = null;
    lasting = false;
    disconnect();
    if (wanted) connect();
    hooks.onStatus();
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  } finally {
    asking.close();
  }
}

function forget() {
  disconnect();
  problem = null;
  lasting = false;
  try { fs.unlinkSync(loginFile()); } catch { /* wasn't connected */ }
  hooks.onStatus();
}

// -----------------------------------------------------------------
// The voice channel
// -----------------------------------------------------------------

async function connect() {
  if (pipe || busy || !wanted) return;
  let login = readLogin();
  if (!login) return;
  const current = ctx;
  const p = new VoicePipe(login.id);
  busy = p;
  const still = () => ctx === current && busy === p;
  try {
    if (Date.now() > login.until - 60 * 60 * 1000) {
      login = await askForToken(login, { grant_type: 'refresh_token', refresh_token: login.refresh });
      if (!still()) return;
      saveLogin(login);
    }
    await p.connect();
    await p.request('AUTHENTICATE', { access_token: login.token });
    if (!still()) return;
    pipe = p;
    p.on('event', (evt, data) => { if (pipe === p) onEvent(evt, data); });
    p.on('close', () => { if (pipe === p) { disconnect(); retry('Discord closed the connection'); } });
    await p.listen('SUBSCRIBE', 'VOICE_CHANNEL_SELECT', {});
    await follow();
    problem = null;
  } catch (err) {
    if (!still()) return;
    if (pipe === p) disconnect();
    // Permission taken back, or a changed secret: trying again won't help.
    if (err.refused || err.code === 4009 || err.code === 4006) { problem = `${err.message}. Connect again.`; lasting = true; }
    else retry(err.message);
  } finally {
    if (pipe !== p) p.close();
    if (busy === p) busy = null;
    if (ctx === current) hooks.onStatus();
  }
}

function retry(why) {
  problem = why;
  clearTimeout(retryTimer);
  if (wanted) retryTimer = setTimeout(connect, RETRY_MS);
}

function disconnect() {
  clearTimeout(retryTimer);
  const old = pipe;
  pipe = null;
  busy = null;
  channel = null;
  people.clear();
  publish();
  if (old) old.close();
}

/** Show the channel the user is in now, and hear about changes there. */
async function follow() {
  const p = pipe;
  const now = await p.request('GET_SELECTED_VOICE_CHANNEL', {});
  if (pipe !== p) return;
  const id = now ? now.id : null;
  if (channel && channel !== id) {
    const left = channel;
    for (const evt of CHANNEL_EVENTS) p.listen('UNSUBSCRIBE', evt, { channel_id: left }).catch(() => {});
  }
  const isNew = channel !== id;
  channel = id;
  people.clear();
  for (const state of (now && now.voice_states) || []) join(state);
  publish();
  if (id && isNew) await Promise.all(CHANNEL_EVENTS.map(evt => p.listen('SUBSCRIBE', evt, { channel_id: id })));
}

function join(state) {
  const { user } = state;
  if (!user) return;
  const v = state.voice_state || {};
  const before = people.get(user.id);
  people.set(user.id, {
    name: state.nick || user.global_name || user.username || 'Someone',
    picture: before && before.avatar === user.avatar ? before.picture : '',
    avatar: user.avatar,
    muted: Boolean(v.mute || v.self_mute || v.suppress),
    deaf: Boolean(v.deaf || v.self_deaf),
    talking: Boolean(before && before.talking),
  });
  if (!people.get(user.id).picture) fetchPicture(user);
}

function onEvent(evt, data) {
  if (evt === 'VOICE_CHANNEL_SELECT') { follow().catch(err => ctx && ctx.log.warn('Discord voice channel:', err.message)); return; }
  if (evt === 'VOICE_STATE_CREATE' || evt === 'VOICE_STATE_UPDATE') join(data);
  else if (evt === 'VOICE_STATE_DELETE') people.delete(data.user && data.user.id);
  else if (evt === 'SPEAKING_START' || evt === 'SPEAKING_STOP') {
    const person = people.get(data.user_id);
    if (person) person.talking = evt === 'SPEAKING_START';
  }
  publish();
}

/** Profile pictures are fetched once and kept as files, since the helper is another program. */
async function fetchPicture(user) {
  const current = ctx;
  try {
    if (!/^\d+$/.test(user.id) || (user.avatar && !/^\w+$/.test(user.avatar))) return;
    const usual = Number((BigInt(user.id) >> 22n) % 6n); // the plain picture of someone without one
    const file = path.join(ctx.ensureDataPath(), 'avatars', user.avatar ? `${user.id}-${user.avatar}.png` : `usual-${usual}.png`);
    if (!fs.existsSync(file)) {
      const res = await fetch(user.avatar ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=96` : `https://cdn.discordapp.com/embed/avatars/${usual}.png`,
        { signal: AbortSignal.timeout(10000) });
      if (!res.ok) return;
      const data = Buffer.from(await res.arrayBuffer());
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, data);
    }
    const person = people.get(user.id);
    if (ctx !== current || !person || person.avatar !== user.avatar) return;
    person.picture = file;
    publish();
  } catch (err) {
    current.log.warn('Discord picture:', err.message); // shown as a plain circle
  }
}

/** The people as the helper takes them: id|flags|picture|name, separated by tabs. */
function line() {
  return [...people].map(([id, p]) => {
    const flags = `${p.talking ? 's' : ''}${p.muted ? 'm' : ''}${p.deaf ? 'd' : ''}`;
    return `${id}|${flags}|${p.picture}|${p.name.replace(/[\t\r\n]+/g, ' ')}`;
  }).join('\t');
}

function publish() {
  const now = line();
  if (now === sent || !hooks) return;
  sent = now;
  hooks.onPeople(now);
}

/** On while a game with the Discord overlay runs. */
function want(on) {
  if (wanted === on) return;
  wanted = on;
  if (on) { connect(); return; }
  disconnect();
  if (!lasting) problem = null; // Discord being closed doesn't matter now
}

function status() {
  const login = ctx && readLogin();
  return { id: login ? login.id : '', user: login ? login.user || 'your account' : null, connected: Boolean(pipe), inChannel: Boolean(channel), problem };
}

function activate(context, callbacks) {
  ctx = context;
  hooks = callbacks;
}

function deactivate() {
  wanted = false;
  hooks = null;
  disconnect();
  ctx = null;
}

module.exports = { activate, deactivate, want, line, status, connectAccount, forget, openPortal: () => shell.openExternal(PORTAL_URL) };
