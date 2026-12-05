/**
 * NVIDIA driver profile (DRS) settings for one game's exe, through the C# helper
 * in nv-helper.cs (built with the .NET Framework's csc.exe, run as a child
 * process, spoken to over stdin/stdout).
 *
 * WHICH SETTINGS, AND WHERE THEIR IDS COME FROM
 * Every setting id and value below is from:
 *   [H] NVIDIA's NvApiDriverSettings.h, https://github.com/NVIDIA/nvapi (main
 *       branch, 2026). The driver on the test PC (621.40) also reports these
 *       names through NvAPI_DRS_GetSettingNameFromId and their allowed values
 *       through NvAPI_DRS_EnumAvailableSettingValues.
 *   [P] NVIDIA Profile Inspector's CustomSettingNames.xml,
 *       https://github.com/Orbmu2k/nvidiaProfileInspector, only to name the
 *       values of the multi-frame count (1 = 2x ... 5 = 6x).
 *
 * Left out on purpose:
 *   - NVIDIA Smooth Motion (driver frame generation for games without DLSS FG):
 *     not in [H]. [P] lists "Smooth Motion - Enable" as 0xB0D384C0, but driver
 *     621.40 rejects that id (NvAPI_DRS_SetSetting returns
 *     NVAPI_SETTING_NOT_FOUND) and no profile on the test PC uses it, so there
 *     is no id that can be written reliably. It can be turned on in the NVIDIA App.
 *     Checked on that driver: turning it on for one game in the NVIDIA App adds
 *     two settings to the game's profile (its setting count goes 8 -> 10, and
 *     back when it's turned off), but neither can be read through the public
 *     NVAPI: NvAPI_DRS_EnumSettings doesn't list them, and NvAPI_DRS_GetSetting
 *     on every id from 0x00000000 to 0xFFFFFFFE finds no new value in the
 *     profile. The NVIDIA App stores it in a way other programs can't reach.
 *   - NVIDIA Image Scaling (NIS): no per-application setting in [H]. In the
 *     driver it's a global switch that also adds lower resolutions for games to
 *     pick, so a per-game launcher setting can't control it reliably.
 *     Switching the global setting on at launch and off at exit was tried too:
 *     turning it on in the NVIDIA Control Panel (driver 621.40) writes settings
 *     to the base profile that can't be read or written under any id, plus
 *     registry values that need administrator rights, so it was left out.
 *   - Low Latency / Ultra Low Latency mode: not in [H] (only "Maximum
 *     pre-rendered frames" is), and Reflex games override it anyway.
 */
const { spawn, execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const HELPER_SOURCE = path.join(__dirname, 'nv-helper.cs');
const REQUEST_TIMEOUT_MS = 15000;
const IDLE_STOP_MS = 60 * 1000; // the helper exits after a minute without requests

/** Names of the profiles this extension creates for games that have none start with this. */
const PROFILE_PREFIX = 'GLM - ';

// Driver setting ids.
const ID = Object.freeze({
  DLSS_FG_OVERRIDE: 0x10E41E03,         // [H] NGX_DLSS_FG_OVERRIDE_ID: 0 off, 1 on
  DLSSG_MULTI_FRAME_COUNT: 0x104D6667,  // [H] NGX_DLSSG_MULTI_FRAME_COUNT_ID: generated frames per rendered frame, 1..15
  DLSS_SR_OVERRIDE: 0x10E41E01,         // [H] NGX_DLSS_SR_OVERRIDE_ID: 0 off, 1 on
  DLSS_SR_MODE: 0x10AFB768,             // [H] NGX_DLSS_SR_MODE_ID (EValues_NGX_DLSS_SR_MODE)
  DLSS_SR_PRESET: 0x10E41DF3,           // [H] NGX_DLSS_SR_OVERRIDE_RENDER_PRESET_SELECTION_ID
  FRAME_RATE_LIMIT: 0x10835002,         // [H] FRL_FPS_ID: 0 off, 1..1023 fps
});
const MANAGED_IDS = Object.freeze(Object.values(ID));

/**
 * Settings this extension never chooses, but that another program (seen with
 * the NVIDIA App running) adds to a profile, as user values of 0, once the DLSS
 * Frame Generation override is on. They're saved with the original values and
 * put back whenever the override is removed, so the profile ends up exactly as
 * it was. All from [H]:
 */
const COMPANION_IDS = Object.freeze({
  [ID.DLSS_FG_OVERRIDE]: Object.freeze([
    0x10308298, // NGX_DLSSG_MODE_ID
    0x10562D0F, // NGX_DLSSG_DYNAMIC_MULTI_FRAME_COUNT_MAX_ID
    0x10CF4125, // NGX_DLSSG_DYNAMIC_TARGET_FRAME_RATE_ID
    0x10E41DF1, // NGX_DLSS_FG_OVERRIDE_RENDER_PRESET_SELECTION_ID
  ]),
});

/** Every setting whose original value is saved: the managed ones and their companions. */
const TRACKED_IDS = Object.freeze([...MANAGED_IDS, ...Object.values(COMPANION_IDS).flat()]);

/**
 * Settings to put back to their original value for these wanted values (see
 * settingsFor): managed settings left at "Game decides", plus the companions of
 * those settings.
 */
function idsToRestore(wanted) {
  const out = [];
  for (const id of MANAGED_IDS) {
    if (wanted[id] !== null && wanted[id] !== undefined) continue;
    out.push(id, ...(COMPANION_IDS[id] || []));
  }
  return out;
}

const hex = (id) => `0x${id.toString(16).toUpperCase().padStart(8, '0')}`;

/**
 * What the page and the overlay show. `value` is what's saved per game;
 * 'default' always means "leave it to the game / to the profile's own value".
 * Every one of these is read by the driver when the game starts, so a change
 * made while the game is running needs a restart (`restart: true`).
 */
const FEATURES = Object.freeze([
  {
    key: 'dlssFrameGen',
    label: 'DLSS Frame Generation',
    group: 'framegen',
    dlssOnly: true,
    restart: true,
    help: 'Overrides the frame generation factor in games that have DLSS Frame Generation. 3x and up need an RTX 50 series GPU.',
    options: [
      { value: 'default', label: 'Game decides' },
      // NGX_DLSSG_MULTI_FRAME_COUNT is the number of generated frames: 1 = 2x ... 5 = 6x ([P] lists 2x-6x).
      { value: '2', label: '2x' },
      { value: '3', label: '3x' },
      { value: '4', label: '4x' },
      { value: '5', label: '5x' },
      { value: '6', label: '6x' },
    ],
  },
  {
    key: 'dlssMode',
    label: 'DLSS Super Resolution mode',
    group: 'upscaling',
    dlssOnly: true,
    restart: true,
    help: 'Overrides the DLSS quality mode (render resolution) the game picks.',
    options: [
      { value: 'default', label: 'Game decides' },
      { value: 'dlaa', label: 'DLAA (native resolution)' },
      { value: 'quality', label: 'Quality' },
      { value: 'balanced', label: 'Balanced' },
      { value: 'performance', label: 'Performance' },
      { value: 'ultra', label: 'Ultra Performance' },
    ],
  },
  {
    key: 'dlssPreset',
    label: 'DLSS model',
    group: 'upscaling',
    dlssOnly: true,
    restart: true,
    help: 'Uses the newest DLSS Super Resolution model the driver has, instead of the one the game ships with.',
    options: [
      { value: 'default', label: 'Game decides' },
      { value: 'latest', label: 'Latest' },
    ],
  },
  {
    key: 'fpsCap',
    label: 'Frame rate limit',
    group: 'other',
    dlssOnly: false,
    restart: true,
    help: 'The driver\'s Max Frame Rate for this game. 0 = don\'t change.',
    number: { min: 0, max: 1023 },
  },
]);

// EValues_NGX_DLSS_SR_MODE in [H].
const SR_MODE_VALUES = Object.freeze({ performance: 0, balanced: 1, quality: 2, dlaa: 4, ultra: 5 });
const SR_PRESET_LATEST = 0x00ffffff; // NGX_DLSS_SR_OVERRIDE_RENDER_PRESET_SELECTION_RENDER_PRESET_Latest in [H]

const DEFAULT_CHOICES = Object.freeze({ dlssFrameGen: 'default', dlssMode: 'default', dlssPreset: 'default', fpsCap: 0 });

/** A complete, valid set of per-game choices from whatever was saved or sent. */
function normalizeChoices(input) {
  const c = input && typeof input === 'object' ? input : {};
  const out = {};
  for (const f of FEATURES) {
    if (f.number) {
      const n = Math.round(Number(c[f.key]));
      out[f.key] = Number.isFinite(n) ? Math.min(f.number.max, Math.max(f.number.min, n)) : DEFAULT_CHOICES[f.key];
    } else {
      out[f.key] = f.options.some(o => o.value === c[f.key]) ? c[f.key] : DEFAULT_CHOICES[f.key];
    }
  }
  return out;
}

/**
 * Driver values for a set of choices: id -> number, or id -> null for "put back
 * what the profile had before" (every managed id is in the result).
 */
function settingsFor(choices) {
  const c = normalizeChoices(choices);
  const out = Object.fromEntries(MANAGED_IDS.map(id => [id, null]));
  if (c.dlssFrameGen !== 'default') {
    out[ID.DLSS_FG_OVERRIDE] = 1;
    out[ID.DLSSG_MULTI_FRAME_COUNT] = Number(c.dlssFrameGen) - 1;
  }
  if (c.dlssMode !== 'default' || c.dlssPreset !== 'default') {
    out[ID.DLSS_SR_OVERRIDE] = 1;
    if (c.dlssMode !== 'default') out[ID.DLSS_SR_MODE] = SR_MODE_VALUES[c.dlssMode];
    if (c.dlssPreset === 'latest') out[ID.DLSS_SR_PRESET] = SR_PRESET_LATEST;
  }
  if (c.fpsCap > 0) out[ID.FRAME_RATE_LIMIT] = c.fpsCap;
  return out;
}

// ---------------------------------------------------------------------------
// The helper
// ---------------------------------------------------------------------------

function compilerPath() {
  const windir = process.env.WINDIR || 'C:\\Windows';
  const csc = path.join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  return fs.existsSync(csc) ? csc : null; // nvapi64.dll needs a 64-bit process
}

/**
 * Build the helper into `dir` (once per version of its source) and return the exe path.
 * The source is copied out first because the compiler can't read from inside app.asar.
 */
function buildHelper(dir) {
  return new Promise((resolve, reject) => {
    let source;
    try {
      source = fs.readFileSync(HELPER_SOURCE, 'utf8');
    } catch (err) {
      reject(new Error(`NVIDIA helper source missing: ${err.message}`));
      return;
    }
    const version = crypto.createHash('sha1').update(source).digest('hex').slice(0, 10);
    const exe = path.join(dir, `glm-nv-${version}.exe`);
    if (fs.existsSync(exe)) {
      resolve(exe);
      return;
    }
    const csc = compilerPath();
    if (!csc) {
      reject(new Error('The 64-bit .NET Framework C# compiler (csc.exe) was not found'));
      return;
    }
    fs.mkdirSync(dir, { recursive: true });
    for (const name of fs.readdirSync(dir)) {
      if (/^glm-nv-.*\.(exe|cs)$/i.test(name)) {
        try { fs.unlinkSync(path.join(dir, name)); } catch { /* in use */ }
      }
    }
    const cs = path.join(dir, `glm-nv-${version}.cs`);
    const tmpExe = `${exe}.${process.pid}.tmp`;
    fs.writeFileSync(cs, source);
    execFile(csc, ['/nologo', '/target:exe', '/platform:x64', '/optimize+', `/out:${tmpExe}`, cs],
      { windowsHide: true, timeout: 120000 }, (err, stdout) => {
        try { fs.unlinkSync(cs); } catch { /* ignore */ }
        if (err) {
          try { fs.unlinkSync(tmpExe); } catch { /* ignore */ }
          const detail = String(stdout || '').split(/\r?\n/).filter(l => /error/i.test(l)).join(' ');
          reject(new Error(`Could not build the NVIDIA helper: ${detail || err.message}`));
          return;
        }
        try {
          fs.renameSync(tmpExe, exe);
        } catch (renameErr) {
          if (!fs.existsSync(exe)) {
            reject(renameErr);
            return;
          }
        }
        resolve(exe);
      });
  });
}

function clean(value) {
  return String(value).replace(/[\t\r\n]/g, ' ');
}

/** Runs the helper on demand and stops it when idle. */
class DrsClient {
  constructor(helperDir, log = console) {
    this.helperDir = helperDir;
    this.log = log;
    this.child = null;
    this.ready = null;      // promise that settles when the helper said ready
    this.pending = new Map();
    this.nextId = 1;
    this.idleTimer = null;
    this.closed = false;
  }

  async _ensure() {
    if (this.closed) throw new Error('The NVIDIA extension is off');
    if (this.ready) return this.ready;
    this.ready = (async () => {
      const exe = await buildHelper(this.helperDir);
      if (this.closed) throw new Error('The NVIDIA extension is off');
      await new Promise((resolve, reject) => {
        const child = spawn(exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
        this.child = child;
        let buffered = '';
        let started = false;
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk) => {
          buffered += chunk;
          let nl;
          while ((nl = buffered.indexOf('\n')) >= 0) {
            const line = buffered.slice(0, nl).replace(/\r$/, '');
            buffered = buffered.slice(nl + 1);
            let msg;
            try { msg = JSON.parse(line); } catch { this.log.error('NVIDIA helper:', line); continue; }
            if (!started && 'ready' in msg) {
              started = true;
              if (msg.ready) resolve();
              else reject(new Error(msg.error || 'NVAPI is not available'));
              continue;
            }
            const req = this.pending.get(String(msg.id));
            if (!req) continue;
            this.pending.delete(String(msg.id));
            clearTimeout(req.timer);
            if (msg.ok) req.resolve(msg);
            else {
              const err = new Error(msg.error || 'NVIDIA helper error');
              err.status = msg.status;
              req.reject(err);
            }
          }
        });
        child.stderr.on('data', (chunk) => this.log.error('NVIDIA helper:', String(chunk).trim()));
        child.stdin.on('error', () => { /* exited; handled below */ });
        child.on('error', (err) => { if (!started) reject(err); });
        child.on('exit', (code) => {
          if (!started) reject(new Error(`NVIDIA helper exited (${code})`));
          if (this.child === child) {
            this.child = null;
            this.ready = null;
          }
          for (const req of this.pending.values()) {
            clearTimeout(req.timer);
            req.reject(new Error('The NVIDIA helper stopped'));
          }
          this.pending.clear();
        });
      });
    })();
    try {
      return await this.ready;
    } catch (err) {
      this.ready = null;
      this._kill();
      throw err;
    }
  }

  async request(...fields) {
    await this._ensure();
    const id = String(this.nextId++);
    clearTimeout(this.idleTimer);
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('The NVIDIA helper did not answer'));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write([id, ...fields.map(clean)].join('\t') + '\n');
    }).finally(() => {
      if (this.pending.size === 0) {
        clearTimeout(this.idleTimer);
        this.idleTimer = setTimeout(() => this._kill(), IDLE_STOP_MS);
      }
    });
    return result;
  }

  _kill() {
    clearTimeout(this.idleTimer);
    const child = this.child;
    this.child = null;
    this.ready = null;
    if (!child) return;
    try { child.stdin.end(); } catch { /* gone */ }
    setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, 1000);
  }

  close() {
    this.closed = true;
    this._kill();
  }

  // --- commands --------------------------------------------------------

  /** { driver: '621.40', branch, gpus: [names] } */
  async status() {
    const r = await this.request('status');
    return { driver: r.driver, branch: r.branch, gpus: r.gpus };
  }

  /**
   * The profile that applies to `exe` and the managed settings in it:
   * { profile: { name, predefined, apps, settings } | null,
   *   settings: { [id]: { present, value, userSet, location, predefined } } }
   */
  async read(exe) {
    const r = await this.request('read', exe, TRACKED_IDS.map(hex).join(','));
    const settings = {};
    for (const id of TRACKED_IDS) settings[id] = r.settings[hex(id)] || { present: false };
    return { profile: r.profile, settings };
  }

  /**
   * Set and delete user values in the profile for `exe`, creating the profile
   * `newProfileName` for it if none applies. Returns { profile, created }.
   */
  async write(exe, newProfileName, sets, deletes) {
    const assignments = Object.entries(sets).map(([id, v]) => `${hex(Number(id))}=${v >>> 0}`).join(';');
    return this.request('write', exe, newProfileName, assignments, deletes.map(hex).join(','));
  }

  /** Delete a profile this extension created (the helper refuses others). */
  async deleteProfile(name) {
    return this.request('deleteprofile', name, PROFILE_PREFIX);
  }

  /** The foreground window: { hwnd (string), pid, rect ({ x, y, width, height } in physical pixels, or null) }. */
  async foregroundWindow() {
    const r = await this.request('fgget');
    return { hwnd: r.hwnd, pid: r.pid, rect: r.rect || null };
  }

  /** Activate a window again (restoring it if minimized). Returns true if Windows allowed it. */
  async activateWindow(hwnd) {
    const r = await this.request('fgset', String(hwnd));
    return r.done === true;
  }
}

module.exports = {
  ID,
  MANAGED_IDS,
  TRACKED_IDS,
  idsToRestore,
  FEATURES,
  DEFAULT_CHOICES,
  PROFILE_PREFIX,
  normalizeChoices,
  settingsFor,
  hex,
  DrsClient,
  buildHelper,
};
