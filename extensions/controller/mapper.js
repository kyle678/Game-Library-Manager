/**
 * Controller compatibility layer: lets a PS4 controller (or any XInput pad)
 * play keyboard-and-mouse games.
 *
 * The work is done by a small C# helper (pad-helper.cs, next to this file), built
 * with the C# compiler that ships with Windows and run as a child process. This
 * module builds it, starts it, and tells it which layout to use for which game
 * folder. The helper only sends input while one of those games is the window in
 * front, so the controller never types into other apps.
 *
 * A layout ("profile") looks like:
 *   {
 *     buttons: { cross: 'Space', circle: 'Left Ctrl', ..., up: '1', ... },
 *     leftStick:  { mode: 'keys' | 'mouse' | 'none', up: 'W', down: 'S', left: 'A', right: 'D' },
 *     rightStick: { mode: 'mouse', up: '', down: '', left: '', right: '' },
 *     sensitivity: 14,   // mouse speed, 1-60
 *     deadzone: 0.15,    // 0-0.6
 *     invertY: false,
 *   }
 * Bindings are names from ACTIONS ('' = nothing).
 */
const { spawn, execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const HELPER_SOURCE = path.join(__dirname, 'pad-helper.cs');

const BUTTONS = [
  ['cross', 'Cross ✕'], ['circle', 'Circle ○'], ['square', 'Square □'], ['triangle', 'Triangle △'],
  ['l1', 'L1'], ['r1', 'R1'], ['l2', 'L2'], ['r2', 'R2'],
  ['l3', 'L3 (press left stick)'], ['r3', 'R3 (press right stick)'],
  ['share', 'Share'], ['options', 'Options'], ['touchpad', 'Touchpad click'], ['ps', 'PS button'],
  ['up', 'D-pad Up'], ['down', 'D-pad Down'], ['left', 'D-pad Left'], ['right', 'D-pad Right'],
];
const BUTTON_IDS = BUTTONS.map(([id]) => id);
// Bit order of the helper's state reports (Inputs.Names in pad-helper.cs).
const STATE_BITS = ['cross', 'circle', 'square', 'triangle', 'l1', 'r1', 'l2', 'r2',
  'share', 'options', 'l3', 'r3', 'ps', 'touchpad', 'up', 'down', 'left', 'right'];
const STICK_DIRS = ['up', 'down', 'left', 'right'];
const STICK_MODES = ['keys', 'mouse', 'none'];

// Action name -> helper code (k<virtual key>, m<mouse button>, w<wheel>).
const ACTIONS = new Map();
for (let c = 65; c <= 90; c++) ACTIONS.set(String.fromCharCode(c), `k${c}`);
for (let d = 0; d <= 9; d++) ACTIONS.set(String(d), `k${48 + d}`);
for (let f = 1; f <= 12; f++) ACTIONS.set(`F${f}`, `k${111 + f}`);
for (const [name, vk] of [
  ['Space', 0x20], ['Enter', 0x0D], ['Escape', 0x1B], ['Tab', 0x09], ['Backspace', 0x08],
  ['Left Shift', 0xA0], ['Right Shift', 0xA1], ['Left Ctrl', 0xA2], ['Right Ctrl', 0xA3],
  ['Left Alt', 0xA4], ['Right Alt', 0xA5], ['Caps Lock', 0x14],
  ['Up Arrow', 0x26], ['Down Arrow', 0x28], ['Left Arrow', 0x25], ['Right Arrow', 0x27],
  ['Insert', 0x2D], ['Delete', 0x2E], ['Home', 0x24], ['End', 0x23], ['Page Up', 0x21], ['Page Down', 0x22],
  ['`', 0xC0], ['-', 0xBD], ['=', 0xBB], ['[', 0xDB], [']', 0xDD], ['\\', 0xDC],
  [';', 0xBA], ["'", 0xDE], [',', 0xBC], ['.', 0xBE], ['/', 0xBF],
  ['Numpad 0', 0x60], ['Numpad 1', 0x61], ['Numpad 2', 0x62], ['Numpad 3', 0x63], ['Numpad 4', 0x64],
  ['Numpad 5', 0x65], ['Numpad 6', 0x66], ['Numpad 7', 0x67], ['Numpad 8', 0x68], ['Numpad 9', 0x69],
  ['Numpad +', 0x6B], ['Numpad -', 0x6D], ['Numpad *', 0x6A], ['Numpad /', 0x6F],
]) ACTIONS.set(name, `k${vk}`);
for (const [name, code] of [
  ['Mouse Left', 'm1'], ['Mouse Right', 'm2'], ['Mouse Middle', 'm3'], ['Mouse Back', 'm4'], ['Mouse Forward', 'm5'],
  ['Wheel Up', 'w1'], ['Wheel Down', 'w2'],
]) ACTIONS.set(name, code);

// A layout that suits most first/third-person PC games.
const DEFAULT_PROFILE = Object.freeze({
  buttons: Object.freeze({
    cross: 'Space', circle: 'Left Ctrl', square: 'R', triangle: 'E',
    l1: 'Q', r1: 'F', l2: 'Mouse Right', r2: 'Mouse Left',
    l3: 'Left Shift', r3: 'V',
    share: 'Tab', options: 'Escape', touchpad: 'M', ps: '',
    up: '1', down: '2', left: '3', right: '4',
  }),
  leftStick: Object.freeze({ mode: 'keys', up: 'W', down: 'S', left: 'A', right: 'D' }),
  rightStick: Object.freeze({ mode: 'mouse', up: 'Up Arrow', down: 'Down Arrow', left: 'Left Arrow', right: 'Right Arrow' }),
  sensitivity: 14,
  deadzone: 0.15,
  invertY: false,
});

const GAME_LAYOUTS = ['default', 'custom'];

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function cleanAction(value, fallback) {
  if (value === '') return '';
  return typeof value === 'string' && ACTIONS.has(value) ? value : fallback;
}

function cleanStick(stick, fallback) {
  const s = stick && typeof stick === 'object' ? stick : {};
  const out = { mode: STICK_MODES.includes(s.mode) ? s.mode : fallback.mode };
  for (const dir of STICK_DIRS) out[dir] = cleanAction(s[dir], fallback[dir]);
  return out;
}

/** A complete, valid profile from whatever was saved or sent by the page. */
function normalizeProfile(input, fallback = DEFAULT_PROFILE) {
  const p = input && typeof input === 'object' ? input : {};
  const buttons = {};
  const inButtons = p.buttons && typeof p.buttons === 'object' ? p.buttons : {};
  for (const id of BUTTON_IDS) buttons[id] = cleanAction(inButtons[id], fallback.buttons[id]);
  return {
    buttons,
    leftStick: cleanStick(p.leftStick, fallback.leftStick),
    rightStick: cleanStick(p.rightStick, fallback.rightStick),
    sensitivity: Math.round(clampNumber(p.sensitivity, 1, 60, fallback.sensitivity)),
    deadzone: Math.round(clampNumber(p.deadzone, 0, 0.6, fallback.deadzone) * 100) / 100,
    invertY: typeof p.invertY === 'boolean' ? p.invertY : fallback.invertY,
  };
}

/**
 * Per-game setting: { enabled, layout: 'default' | 'custom', profile }.
 * Off unless the game is ticked, since many games support controllers themselves.
 * The game's own profile is used only with the 'custom' layout, but is kept
 * otherwise so switching back restores it.
 */
function normalizeGameSetting(input, defaultProfile) {
  const s = input && typeof input === 'object' ? input : {};
  // Older saves had { mode: 'default' | 'custom' | 'off' } and no enabled flag: they stay off.
  const legacyLayout = s.mode === 'custom' ? 'custom' : 'default';
  const layout = GAME_LAYOUTS.includes(s.layout) ? s.layout : legacyLayout;
  const enabled = s.enabled === true;
  const hasProfile = s.profile && typeof s.profile === 'object';
  const profile = layout === 'custom' || hasProfile ? normalizeProfile(s.profile, defaultProfile) : null;
  return { enabled, layout, profile };
}

/** The helper's command lines for one profile. */
function profileCommands(n, profile) {
  const lines = [`profile\t${n}`,
    `set\t${n}\tdeadzone\t${profile.deadzone}`,
    `set\t${n}\tsens\t${profile.sensitivity}`,
    `set\t${n}\tinverty\t${profile.invertY ? 1 : 0}`,
    `set\t${n}\tlstick\t${profile.leftStick.mode}`,
    `set\t${n}\trstick\t${profile.rightStick.mode}`];
  const bind = (input, action) => {
    if (action && ACTIONS.has(action)) lines.push(`bind\t${n}\t${input}\t${ACTIONS.get(action)}`);
  };
  for (const id of BUTTON_IDS) bind(id, profile.buttons[id]);
  for (const dir of STICK_DIRS) {
    bind(`ls_${dir}`, profile.leftStick[dir]);
    bind(`rs_${dir}`, profile.rightStick[dir]);
  }
  return lines;
}

function compilerPath() {
  const windir = process.env.WINDIR || 'C:\\Windows';
  for (const fw of ['Framework64', 'Framework']) {
    const csc = path.join(windir, 'Microsoft.NET', fw, 'v4.0.30319', 'csc.exe');
    if (fs.existsSync(csc)) return csc;
  }
  return null;
}

/**
 * Build the helper into `dir` (once per version of its source) and return the exe path.
 * The source is copied out first because the compiler can't read from inside the app's asar archive
 * (bundled extensions are packed into it).
 */
function buildHelper(dir) {
  return new Promise((resolve, reject) => {
    let source;
    try {
      source = fs.readFileSync(HELPER_SOURCE, 'utf8');
    } catch (err) {
      reject(new Error(`Controller helper source missing: ${err.message}`));
      return;
    }
    const version = crypto.createHash('sha1').update(source).digest('hex').slice(0, 10);
    const exe = path.join(dir, `glm-pad-${version}.exe`);
    if (fs.existsSync(exe)) {
      resolve(exe);
      return;
    }
    const csc = compilerPath();
    if (!csc) {
      reject(new Error('The .NET Framework C# compiler (csc.exe) was not found'));
      return;
    }
    fs.mkdirSync(dir, { recursive: true });
    // Old builds are no longer needed (they may still be running, so ignore failures).
    for (const name of fs.readdirSync(dir)) {
      if (/^glm-pad-.*\.(exe|cs)$/i.test(name)) {
        try { fs.unlinkSync(path.join(dir, name)); } catch { /* in use */ }
      }
    }
    const cs = path.join(dir, `glm-pad-${version}.cs`);
    const tmpExe = `${exe}.${process.pid}.tmp`;
    fs.writeFileSync(cs, source);
    execFile(csc, ['/nologo', '/target:exe', '/optimize+', `/out:${tmpExe}`, cs],
      { windowsHide: true, timeout: 120000 }, (err, stdout) => {
        try { fs.unlinkSync(cs); } catch { /* ignore */ }
        if (err) {
          try { fs.unlinkSync(tmpExe); } catch { /* ignore */ }
          const detail = String(stdout || '').split(/\r?\n/).filter(l => /error/i.test(l)).join(' ');
          reject(new Error(`Could not build the controller helper: ${detail || err.message}`));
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

class ControllerMapper {
  /**
   * @param {string} helperDir folder to build the helper into (the app's user data folder)
   * @param {(status: object) => void} onStatus connection / active game / error changes
   * @param {(state: object) => void} onState live controller state while monitoring
   * @param {{ info: Function, error: Function }} [log]
   */
  constructor(helperDir, onStatus, onState, log = console) {
    this.helperDir = helperDir;
    this.log = log;
    this.onStatus = onStatus;
    this.onState = onState;
    this.child = null;
    this.starting = null;
    this.wanted = false;
    this.monitoring = false;
    this.commands = null;     // last configuration, re-sent if the helper restarts
    this.restartDelay = 1000;
    this.restartTimer = null;
    this.status = { running: false, device: 'none', activeDir: '', elevated: false, error: null };
  }

  _setStatus(patch) {
    Object.assign(this.status, patch);
    this.onStatus({ ...this.status });
  }

  /** Start the helper (if it isn't running) — needed for mapping and for the live preview. */
  async start() {
    this.wanted = true;
    if (this.child || this.starting) return this.starting;
    this.starting = (async () => {
      try {
        const exe = await buildHelper(this.helperDir);
        if (!this.wanted) return;
        this._spawn(exe);
      } catch (err) {
        this.log.error('Controller helper:', err.message);
        this._setStatus({ running: false, error: err.message });
      } finally {
        this.starting = null;
      }
    })();
    return this.starting;
  }

  stop() {
    this.wanted = false;
    clearTimeout(this.restartTimer);
    if (this.child) {
      const child = this.child;
      this.child = null;
      try { child.stdin.end(); } catch { /* already gone */ }
      setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, 1000);
    }
    this._setStatus({ running: false, device: 'none', activeDir: '', elevated: false });
  }

  _spawn(exe) {
    const child = spawn(exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    this._setStatus({ running: true, error: null });
    let buffered = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffered += chunk;
      let nl;
      while ((nl = buffered.indexOf('\n')) >= 0) {
        this._onLine(buffered.slice(0, nl).replace(/\r$/, ''));
        buffered = buffered.slice(nl + 1);
      }
    });
    child.stderr.on('data', (chunk) => this.log.error('Controller helper:', String(chunk).trim()));
    child.stdin.on('error', () => { /* helper exited; handled below */ });
    child.on('error', (err) => {
      this.log.error('Controller helper failed to start:', err.message);
      this._setStatus({ error: err.message });
    });
    child.on('exit', (code) => {
      if (this.child !== child) return; // stopped on purpose
      this.child = null;
      this._setStatus({ running: false, device: 'none', activeDir: '', elevated: false });
      if (!this.wanted) return;
      this.log.error(`Controller helper exited (${code}); restarting`);
      clearTimeout(this.restartTimer);
      this.restartTimer = setTimeout(() => this.start(), this.restartDelay);
      this.restartDelay = Math.min(this.restartDelay * 2, 30000);
    });
    if (this.commands) this._write(this.commands);
    if (this.monitoring) this._write(['monitor\t1']);
  }

  _onLine(line) {
    const [kind, ...f] = line.split('\t');
    switch (kind) {
      case 'device':
        this.restartDelay = 1000; // it's working
        this._setStatus({ device: f[0] || 'none' });
        break;
      case 'active':
        this._setStatus({ activeDir: f[0] || '' });
        break;
      case 'elevated':
        this._setStatus({ elevated: f[0] === '1' });
        break;
      case 'state': {
        const mask = Number(f[0]) || 0;
        const pressed = STATE_BITS.filter((_, i) => mask & (1 << i));
        this.onState({ pressed, lx: Number(f[1]), ly: Number(f[2]), rx: Number(f[3]), ry: Number(f[4]) });
        break;
      }
      case 'error':
        this.log.error('Controller helper:', f.join(' '));
        break;
    }
  }

  _write(lines) {
    if (!this.child || !this.child.stdin.writable) return;
    this.child.stdin.write(lines.join('\n') + '\n');
  }

  /**
   * Set which games are mapped.
   * @param {{ dir: string, profile: object }[]} games
   */
  configure(games) {
    const profiles = new Map(); // JSON -> index, so games sharing a layout share a profile
    const lines = ['reset'];
    for (const { dir, profile } of games) {
      const key = JSON.stringify(profile);
      let n = profiles.get(key);
      if (n === undefined) {
        n = profiles.size;
        profiles.set(key, n);
        lines.push(...profileCommands(n, profile));
      }
      lines.push(`game\t${n}\t${dir.replace(/[\t\r\n]/g, ' ')}`);
    }
    lines.push('commit');
    this.commands = lines;
    this._write(lines);
  }

  /** Stream controller state (for the layout editor's live preview). */
  setMonitoring(on) {
    this.monitoring = Boolean(on);
    this._write([`monitor\t${this.monitoring ? 1 : 0}`]);
  }
}

module.exports = {
  ControllerMapper,
  DEFAULT_PROFILE,
  BUTTONS,
  ACTIONS,
  STICK_MODES,
  GAME_LAYOUTS,
  normalizeProfile,
  normalizeGameSetting,
  profileCommands,
  buildHelper,
};
