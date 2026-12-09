/**
 * Host input, main process: builds and runs input-helper.cs, which types and
 * moves the mouse on this PC for the person watching the stream, and closes a
 * game that no one is watching any more.
 *
 * The client sends small events over the stream's data channels (see
 * player.js); capture.js passes them here, and InputSink checks every one
 * before it reaches the helper:
 *   { t: 'k', c: KeyboardEvent.code, d: 0|1 }   key
 *   { t: 'm', x: dx, y: dy }                    relative mouse move
 *   { t: 'a', x: 0-65535, y: 0-65535 }          absolute position on the picture
 *   { t: 'b', b: 0-4, d: 0|1 }                  button (left, right, middle, back, forward)
 *   { t: 'w', y: vertical, x: horizontal }      wheel, 120 = one notch
 *   { t: 'r' }                                  release everything held
 *   { t: 'g', i: 0-3, s: seq, b: XUSB buttons, lt, rt: 0-255, lx, ly, rx, ry: -32768-32767,
 *     k?: 'ds4', tp?: 0|1 }                     a controller's whole state, as an Xbox 360
 *                                               controller's (XUSB). k: the client's pad is a
 *                                               DualShock 4; tp: its touchpad is clicked. It
 *                                               becomes a virtual Xbox 360 controller or
 *                                               DualShock 4 on this PC, through ViGEmBus (see
 *                                               padKind and ds4Command)
 *   { t: 'gx', i: 0-3 }                         that controller was unplugged
 *   { t: 'front' }                              bring the game back to the front, if it's
 *                                               behind something (no click)
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');

const HELPER_SOURCE = path.join(__dirname, 'input-helper.cs');

// KeyboardEvent.code -> [set 1 scan code, extended]. Keys missing here are ignored.
const KEYS = new Map(Object.entries({
  Escape: [0x01], Digit1: [0x02], Digit2: [0x03], Digit3: [0x04], Digit4: [0x05], Digit5: [0x06],
  Digit6: [0x07], Digit7: [0x08], Digit8: [0x09], Digit9: [0x0A], Digit0: [0x0B], Minus: [0x0C],
  Equal: [0x0D], Backspace: [0x0E], Tab: [0x0F], KeyQ: [0x10], KeyW: [0x11], KeyE: [0x12],
  KeyR: [0x13], KeyT: [0x14], KeyY: [0x15], KeyU: [0x16], KeyI: [0x17], KeyO: [0x18], KeyP: [0x19],
  BracketLeft: [0x1A], BracketRight: [0x1B], Enter: [0x1C], ControlLeft: [0x1D], KeyA: [0x1E],
  KeyS: [0x1F], KeyD: [0x20], KeyF: [0x21], KeyG: [0x22], KeyH: [0x23], KeyJ: [0x24], KeyK: [0x25],
  KeyL: [0x26], Semicolon: [0x27], Quote: [0x28], Backquote: [0x29], ShiftLeft: [0x2A],
  Backslash: [0x2B], KeyZ: [0x2C], KeyX: [0x2D], KeyC: [0x2E], KeyV: [0x2F], KeyB: [0x30],
  KeyN: [0x31], KeyM: [0x32], Comma: [0x33], Period: [0x34], Slash: [0x35], ShiftRight: [0x36],
  NumpadMultiply: [0x37], AltLeft: [0x38], Space: [0x39], CapsLock: [0x3A], F1: [0x3B], F2: [0x3C],
  F3: [0x3D], F4: [0x3E], F5: [0x3F], F6: [0x40], F7: [0x41], F8: [0x42], F9: [0x43], F10: [0x44],
  NumLock: [0x45, 1], ScrollLock: [0x46], Numpad7: [0x47], Numpad8: [0x48], Numpad9: [0x49],
  NumpadSubtract: [0x4A], Numpad4: [0x4B], Numpad5: [0x4C], Numpad6: [0x4D], NumpadAdd: [0x4E],
  Numpad1: [0x4F], Numpad2: [0x50], Numpad3: [0x51], Numpad0: [0x52], NumpadDecimal: [0x53],
  IntlBackslash: [0x56], F11: [0x57], F12: [0x58], F13: [0x64], F14: [0x65], F15: [0x66],
  KanaMode: [0x70], IntlRo: [0x73], Convert: [0x79], NonConvert: [0x7B], IntlYen: [0x7D],
  NumpadEnter: [0x1C, 1], ControlRight: [0x1D, 1], NumpadDivide: [0x35, 1], PrintScreen: [0x37, 1],
  AltRight: [0x38, 1], Home: [0x47, 1], ArrowUp: [0x48, 1], PageUp: [0x49, 1], ArrowLeft: [0x4B, 1],
  ArrowRight: [0x4D, 1], End: [0x4F, 1], ArrowDown: [0x50, 1], PageDown: [0x51, 1], Insert: [0x52, 1],
  Delete: [0x53, 1], MetaLeft: [0x5B, 1], MetaRight: [0x5C, 1], ContextMenu: [0x5D, 1],
  AudioVolumeMute: [0x20, 1], AudioVolumeDown: [0x2E, 1], AudioVolumeUp: [0x30, 1],
  MediaPlayPause: [0x22, 1], MediaStop: [0x24, 1], MediaTrackNext: [0x19, 1], MediaTrackPrevious: [0x10, 1],
}));

function compilerPath() {
  const windir = process.env.WINDIR || 'C:\\Windows';
  for (const fw of ['Framework64', 'Framework']) {
    const csc = path.join(windir, 'Microsoft.NET', fw, 'v4.0.30319', 'csc.exe');
    if (fs.existsSync(csc)) return csc;
  }
  return null;
}

const building = new Map(); // dir -> Promise<exe path>; each extension builds into its own folder

/**
 * Build the helper into `dir` once per version of its source and return the
 * exe's path. The source is copied out first: the compiler can't read from
 * inside the app's asar archive, where bundled extensions are packed.
 */
function buildHelper(dir) {
  if (building.has(dir)) return building.get(dir);
  const promise = new Promise((resolve, reject) => {
    const source = fs.readFileSync(HELPER_SOURCE, 'utf8');
    const version = crypto.createHash('sha1').update(source).digest('hex').slice(0, 10);
    const exe = path.join(dir, `glm-stream-input-${version}.exe`);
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
    for (const name of fs.readdirSync(dir)) {
      if (/^glm-stream-input-.*\.(exe|cs)$/i.test(name)) {
        try { fs.unlinkSync(path.join(dir, name)); } catch { /* still running */ }
      }
    }
    const cs = path.join(dir, `glm-stream-input-${version}.cs`);
    const tmpExe = `${exe}.${process.pid}.tmp`;
    fs.writeFileSync(cs, source);
    execFile(csc, ['/nologo', '/target:exe', '/optimize+', `/out:${tmpExe}`, cs],
      { windowsHide: true, timeout: 120000 }, (err, stdout) => {
        try { fs.unlinkSync(cs); } catch { /* ignore */ }
        if (err) {
          try { fs.unlinkSync(tmpExe); } catch { /* ignore */ }
          const detail = String(stdout || '').split(/\r?\n/).filter(l => /error/i.test(l)).join(' ');
          reject(new Error(`Could not build the input helper: ${detail || err.message}`));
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
  building.set(dir, promise);
  promise.catch(() => building.delete(dir)); // try again next time
  return promise;
}

/**
 * The helper's "rects" line: 'full' (the game fills the display) or a list of
 * [x0, y0, x1, y1] pixel boxes on the display that show the game (may be empty).
 */
function parseRegion(line) {
  const parts = line.split(' ').slice(1);
  if (parts[0] === 'full') return 'full';
  const n = Number(parts[0]);
  if (!Number.isInteger(n) || n < 0 || n > 64 || parts.length !== 1 + n * 4) return null;
  const nums = parts.slice(1).map(Number);
  if (nums.some(v => !Number.isFinite(v))) return null;
  const boxes = [];
  for (let i = 0; i < n; i++) boxes.push(nums.slice(i * 4, i * 4 + 4));
  return boxes;
}

const int = (v, min, max) => (Number.isFinite(v) ? Math.max(min, Math.min(max, Math.round(v))) : null);

/**
 * What a controller becomes on this PC: 'ds4' (a DualShock 4) or 'xbox' (an
 * Xbox 360 controller). padAs is the host's choice: 'match' (as the client's
 * pad is, the default), 'xbox' or 'ds4'.
 */
function padKind(e, padAs = 'match') {
  if (padAs === 'xbox' || padAs === 'ds4') return padAs;
  return e && e.k === 'ds4' ? 'ds4' : 'xbox';
}

// XUSB button -> DS4_BUTTONS bit (ViGEm Common.h). Guide has none: the PS button is never sent.
const XUSB_TO_DS4 = [
  [0x1000, 1 << 5], [0x2000, 1 << 6], [0x4000, 1 << 4], [0x8000, 1 << 7], // A B X Y -> cross circle square triangle
  [0x0100, 1 << 8], [0x0200, 1 << 9], [0x0020, 1 << 12], [0x0010, 1 << 13], // LB RB Back Start -> L1 R1 share options
  [0x0040, 1 << 14], [0x0080, 1 << 15], // stick clicks -> L3 R3
];
// The d-pad as a hat (DS4_DPAD_DIRECTIONS): 0 north, clockwise to 7 north-west, 8 none.
// Index: up 1, down 2, left 4, right 8 (the XUSB d-pad bits); opposite directions cancel out.
const HAT = [8, 0, 4, 8, 6, 7, 5, 6, 2, 1, 3, 2, 8, 0, 4, 8];
const L2_R2_PRESSED = 8; // of 255: a trigger this far in also sets its digital bit, as a real DS4 does
const stick8 = (v, flip) => Math.max(0, Math.min(255, Math.round(128 + (flip ? -v : v) / 256)));

/**
 * The helper's "g4" line for a checked XUSB state: DS4_REPORT values, sticks
 * 0-255 centred at 128 with up = 0 (XUSB has up positive), d-pad as a hat.
 * The touchpad click (tp) goes in bSpecial; PS never does.
 */
function ds4Command(i, [b, lt, rt, lx, ly, rx, ry], tp) {
  let buttons = HAT[b & 0xF];
  for (const [x, d] of XUSB_TO_DS4) if (b & x) buttons |= d;
  if (lt >= L2_R2_PRESSED) buttons |= 1 << 10;
  if (rt >= L2_R2_PRESSED) buttons |= 1 << 11;
  const special = tp ? 1 << 1 : 0;
  return `g4 ${i} ${buttons} ${special} ${lt} ${rt} ${stick8(lx)} ${stick8(ly, true)} ${stick8(rx)} ${stick8(ry, true)}`;
}

/**
 * Turns checked input events into helper commands. Exported for testing.
 * @param {object} e
 * @param {'match'|'xbox'|'ds4'} [padAs] what controllers become (see padKind)
 */
function toCommand(e, padAs) {
  if (!e || typeof e !== 'object') return null;
  switch (e.t) {
    case 'k': {
      const key = typeof e.c === 'string' && KEYS.get(e.c);
      return key ? `k ${key[0]} ${key[1] ? 1 : 0} ${e.d ? 1 : 0}` : null;
    }
    case 'm': {
      const x = int(e.x, -10000, 10000);
      const y = int(e.y, -10000, 10000);
      return x === null || y === null || (x === 0 && y === 0) ? null : `m ${x} ${y}`;
    }
    case 'a': {
      const x = int(e.x, 0, 65535);
      const y = int(e.y, 0, 65535);
      return x === null || y === null ? null : `a ${x} ${y}`;
    }
    case 'b': {
      const b = int(e.b, 0, 4);
      return b === null ? null : `b ${b} ${e.d ? 1 : 0}`;
    }
    case 'w': {
      const y = int(e.y || 0, -12000, 12000);
      const x = int(e.x || 0, -12000, 12000);
      return y === null || x === null || (x === 0 && y === 0) ? null : `w ${y} ${x}`;
    }
    case 'r':
      return 'r';
    case 'g': {
      const i = int(e.i, 0, 3);
      const v = [int(e.b, 0, 0xFFFF), int(e.lt, 0, 255), int(e.rt, 0, 255),
        int(e.lx, -32768, 32767), int(e.ly, -32768, 32767), int(e.rx, -32768, 32767), int(e.ry, -32768, 32767)];
      if (i === null || v.includes(null)) return null;
      return padKind(e, padAs) === 'ds4' ? ds4Command(i, v, e.tp === 1 || e.tp === true) : `g ${i} ${v.join(' ')}`;
    }
    case 'gx': {
      const i = int(e.i, 0, 3);
      return i === null ? null : `gx ${i}`;
    }
    case 'front':
      return 'front';
    case 'tap': { // a tap on the phone's picture: a click there, only on the game (see input-helper.cs)
      const x = int(e.x, 0, 65535);
      const y = int(e.y, 0, 65535);
      return x === null || y === null ? null : `t ${x} ${y}`;
    }
    default:
      return null;
  }
}

/** The helper process for one stream. */
class InputSink {
  /**
   * @param {string} helperDir where to build the helper (the extension's data folder)
   * @param {{ x: number, y: number, width: number, height: number }} rect the streamed display, physical pixels
   * @param {{ info: Function }} log
   * @param {object} [opts]
   * @param {(text: string) => void} [opts.onNotice] something the person watching should know
   * @param {string} [opts.gameDir] the game's folder: input only reaches the game (see input-helper.cs)
   * @param {string[]} [opts.gamePrograms] exact programs outside that folder that are also the game
   *        (a custom launch command's: see gameIdentity); more can come later with addGameProgram
   * @param {() => string} [opts.padAs] what controllers become on this PC: 'match' (default:
   *        a DualShock 4 for a client's DualShock 4, otherwise an Xbox 360 controller), 'xbox', 'ds4'
   * @param {boolean} [opts.hidePointer] keep every Windows pointer blank for the whole stream, so the
   *        capture never draws one (Phone Streaming); this.pointerReady settles once they are
   * @param {(e: { front?: boolean, procs?: number, failed?: string, adminPrompt?: boolean, region?: 'full'|number[][],
   *        away?: boolean, untrusted?: true, fill?: string, followed?: string }) => void} [opts.onGame]
   *        whether the game is in front, how many of its programs run, or that the helper failed;
   *        away: the game is in front but on another monitor than the streamed one (nothing of it is
   *        shown); untrusted: the streamed display can't be matched to a monitor (nothing is ever shown);
   *        fill: the helper's answer to fill() (also one that came too late for it);
   *        followed: a program the game started (a launcher's game) that is the game from now on
   */
  constructor(helperDir, rect, log, { onNotice = () => {}, gameDir = null, gamePrograms = [], onGame = () => {}, hidePointer = false, padAs = () => 'match' } = {}) {
    this.log = log;
    this.onNotice = onNotice;
    this.padAs = padAs;
    this.padTold = [null, null, null, null]; // the kind the client was last told a pad plays as
    this.onGame = onGame;
    this.padSeq = [-1, -1, -1, -1]; // controller states arrive unordered: keep only the newest
    this.proc = null;
    this.closed = false;
    this.fillWaiting = null; // fill()'s answer, from the helper
    this.queue = [`d ${Math.round(rect.x)} ${Math.round(rect.y)} ${Math.round(rect.width)} ${Math.round(rect.height)}`];
    let pointerHidden = () => {};
    this.pointerReady = hidePointer ? new Promise((resolve) => { pointerHidden = resolve; }) : Promise.resolve();
    if (hidePointer) this.queue.push('p 0'); // before 'f'
    // The exact programs first, so the game is whole from the helper's first look.
    if (gameDir) for (const program of gamePrograms) this.queue.push(fxLine(program));
    if (gameDir) this.queue.push(`f ${path.resolve(gameDir).replace(/[\r\n]/g, '')}`);
    this.ready = buildHelper(helperDir).then((exe) => {
      if (this.closed) return;
      const proc = spawn(exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
      let out = '';
      proc.stdout.setEncoding('utf8');
      proc.stdout.on('data', (chunk) => {
        out += chunk;
        let nl;
        while ((nl = out.indexOf('\n')) >= 0) {
          const line = out.slice(0, nl).trim();
          out = out.slice(nl + 1);
          if (line === 'fg 1' || line === 'fg 0') this.onGame({ front: line === 'fg 1' });
          else if (line === 'pointer-hidden') pointerHidden();
          else if (/^procs \d+$/.test(line)) this.onGame({ procs: Number(line.slice(6)) });
          else if (line === 'uac 1' || line === 'uac 0') this.onGame({ adminPrompt: line === 'uac 1' });
          else if (line === 'away 1' || line === 'away 0') this.onGame({ away: line === 'away 1' });
          else if (line === 'display-untrusted') this.onGame({ untrusted: true });
          else if (line.startsWith('fx-refused ')) this.log.info(`input helper: not treated as the game: ${line.slice(11)}`);
          else if (line.startsWith('follow ')) this.onGame({ followed: line.slice(7) });
          else if (line.startsWith('follow-refused ')) this.log.info(`input helper: started by the game, but not treated as the game: ${line.slice(15)}`);
          else if (/^tap [a-z-]+( -?\d+ -?\d+)?$/.test(line)) this.log.info(`input helper: ${line}`);
          else if (line.startsWith('follow-through ')) this.log.info(`input helper: started by the game, looking through it (never shown) for the programs it starts: ${line.slice(15)}`);
          else if (/^fill [a-z-]+$/.test(line)) {
            const result = line.slice(5);
            this.onGame({ fill: result });
            const waiting = this.fillWaiting;
            this.fillWaiting = null;
            if (waiting) waiting(result);
          }
          else if (line.startsWith('rects ')) {
            const region = parseRegion(line);
            if (region) this.onGame({ region });
          }
          else if (line.startsWith('pad-error ')) {
            const why = line.slice(10);
            this.log.info(`input helper: controller: ${why}`);
            this.onNotice(why === 'ViGEmBus is not installed'
              ? 'Controllers need ViGEmBus on the host PC (github.com/nefarius/ViGEmBus). Keyboard and mouse still work.'
              : `The controller can't be used on the host: ${why}`);
          }
        }
      });
      proc.on('error', err => this.log.info(`input helper: ${err.message}`));
      proc.on('exit', () => {
        pointerHidden(); // nothing to wait for any more ('failed' ends the stream)
        if (this.fillWaiting) this.fillWaiting('failed');
        if (this.proc !== proc) return;
        this.proc = null;
        if (!this.closed) this.onGame({ failed: 'the host helper stopped' });
      });
      proc.stdin.on('error', () => {}); // it exited; 'exit' handles it
      this.proc = proc;
      this._write(this.queue.splice(0));
    });
    this.ready.catch((err) => {
      pointerHidden();
      this.log.info(`input helper: ${err.message}`);
      this.onGame({ failed: err.message });
    });
  }

  _write(lines) {
    if (this.proc && lines.length) this.proc.stdin.write(`${lines.join('\n')}\n`);
  }

  /** Another exact program of the game (one learned after the launch: see gameIdentity). */
  addGameProgram(program) {
    if (this.closed || typeof program !== 'string' || !program) return;
    if (this.proc) this._write([fxLine(program)]);
    else this.queue.push(fxLine(program));
  }

  /**
   * "Fill the screen": the game's main window in front made borderless and the
   * size of the streamed display (on), or put back as it was (off); see
   * input-helper.cs Fill. Never from a client's event (send): only the host
   * asks. Resolves to the helper's answer: 'on' | 'off' | 'already' |
   * 'not-front' | 'none' | 'changed' | 'failed', or 'busy' while one is under way.
   */
  fill(on) {
    return this._askWindow(`fill ${on ? 1 : 0}`);
  }

  /**
   * "Toggle full screen": press the game's own full screen shortcut (codes:
   * KeyboardEvent.code values, modifiers first; see fullscreen-key.js) on this
   * PC, only while the game is in front, with the picture black until its
   * window has changed (input-helper.cs FullscreenKey). Never from a client's
   * event (send). Resolves to 'pressed' | 'not-front' | 'refused' | 'failed',
   * or 'busy' while a window change is under way.
   */
  pressFullscreenKey(codes) {
    const keys = Array.isArray(codes) ? codes.map(c => KEYS.get(c)) : [];
    if (!keys.length || keys.length > 4 || keys.some(k => !k)) return Promise.resolve('refused');
    return this._askWindow(`fskey ${keys.map(k => `${k[0]} ${k[1] ? 1 : 0}`).join(' ')}`);
  }

  /** A change of the game's window: one at a time, answered by a "fill <result>" line. */
  _askWindow(line) {
    if (this.closed || !this.proc) return Promise.resolve('failed');
    if (this.fillWaiting) return Promise.resolve('busy');
    return new Promise((resolve) => {
      const done = (result) => {
        clearTimeout(timer);
        if (this.fillWaiting === done) this.fillWaiting = null;
        resolve(result);
      };
      const timer = setTimeout(() => done('failed'), 6000);
      this.fillWaiting = done;
      this._write([line]);
    });
  }

  /** One event from the client (unchecked). */
  send(event) {
    if (event && event.t === 'g') {
      const i = int(event.i, 0, 3);
      const seq = Number(event.s);
      if (i === null || !Number.isFinite(seq)) return;
      // Older than the last state: arrived late, drop it (a big jump back means the window was reopened).
      if (seq <= this.padSeq[i] && this.padSeq[i] - seq < 1000) return;
      this.padSeq[i] = seq;
    }
    const padAs = event && event.t === 'g' ? this.padAs() : 'match';
    const cmd = toCommand(event, padAs);
    if (cmd && event.t === 'g') this._tellPadKind(event, padAs);
    if (!cmd || cmd.startsWith('f ') || cmd.startsWith('fx ') || cmd.startsWith('d ') || this.closed) return;
    if (this.proc) this._write([cmd]);
    else if (this.queue.length < 50) this.queue.push(cmd);
  }

  /** The host's setting makes this pad something else than it is: say so once (and on every change). */
  _tellPadKind(event, padAs) {
    const i = int(event.i, 0, 3);
    const kind = padKind(event, padAs);
    if (this.padTold[i] === kind) return;
    const first = this.padTold[i] === null;
    this.padTold[i] = kind;
    if (first && kind === padKind(event)) return; // as the client's own pad is: nothing to say
    this.onNotice(kind === 'ds4'
      ? 'Your controller plays as a DualShock 4 on the PC, as set there.'
      : 'Your controller plays as an Xbox 360 controller on the PC, as set there.');
  }

  /** Stop: the helper lets go of every key and button before it exits. */
  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.proc) {
      const { proc } = this;
      proc.stdin.end();
      setTimeout(() => { if (proc.exitCode === null) proc.kill(); }, 2000);
    }
    this.proc = null;
  }
}

/**
 * Client side: hides this PC's pointer over a game stream at the Windows
 * level (the helper's "cursor" mode), for when the page's own cursor: none
 * isn't honoured. The helper starts on the first hide and puts the user's
 * pointers back on show, on close, and if this process goes away.
 */
class CursorHider {
  constructor(helperDir, log) {
    this.helperDir = helperDir;
    this.log = log;
    this.proc = null;
    this.starting = null;
    this.hidden = false;
    this.closed = false;
  }

  set(hide) {
    hide = Boolean(hide);
    if (this.closed || hide === this.hidden) return;
    this.hidden = hide;
    if (this.proc) this._write();
    else if (hide && !this.starting) this._start();
  }

  _start() {
    this.starting = buildHelper(this.helperDir).then((exe) => {
      if (this.closed) return;
      const proc = spawn(exe, ['cursor'], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
      proc.stdin.on('error', () => {});
      proc.on('exit', () => { if (this.proc === proc) this.proc = null; });
      this.proc = proc;
      this._write();
    }).catch((err) => {
      this.log.info(`Could not hide the pointer: ${err.message}`);
    }).finally(() => { this.starting = null; });
  }

  _write() {
    if (this.proc) this.proc.stdin.write(this.hidden ? 'h 1\n' : 'h 0\n');
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.hidden = false;
    if (this.proc) {
      const { proc } = this;
      proc.stdin.end(); // it puts the pointers back and exits
      setTimeout(() => { if (proc.exitCode === null) proc.kill(); }, 2000);
    }
    this.proc = null;
  }
}

/**
 * Host side of a game stream: the sound of the game's own programs only (the
 * helper's "audio" mode, Windows' process loopback), never the rest of the
 * PC's. Calls onSound with raw 48 kHz 16-bit stereo, 10 ms or more at a time,
 * silence included, and onProblem once if a program's sound can't be
 * recorded (that sound is then left out).
 */
const SOUND_BLOCK = 480 * 4; // 10 ms of 48 kHz 16-bit stereo

class GameAudio {
  /** gamePrograms: exact programs outside gameDir that are also the game (see gameIdentity). */
  constructor(helperDir, gameDir, log, { gamePrograms = [], onSound = () => {}, onProblem = () => {} } = {}) {
    this.log = log;
    this.proc = null;
    this.closed = false;
    this.later = []; // programs added before the helper ran
    let problem = false;
    const report = (why) => {
      if (problem) return;
      problem = true;
      onProblem(why);
    };
    buildHelper(helperDir).then((exe) => {
      if (this.closed) return;
      const proc = spawn(exe, ['audio', path.resolve(gameDir), ...gamePrograms.map(cleanPathArg)], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      let pending = Buffer.alloc(0);
      proc.stdout.on('data', (chunk) => {
        pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
        const whole = pending.length - (pending.length % SOUND_BLOCK);
        if (!whole) return;
        onSound(pending.subarray(0, whole));
        pending = pending.subarray(whole);
      });
      let err = '';
      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', (chunk) => {
        err += chunk;
        let nl;
        while ((nl = err.indexOf('\n')) >= 0) {
          const line = err.slice(0, nl).trim();
          err = err.slice(nl + 1);
          if (!line) continue;
          this.log.info(`game sound: ${line}`);
          if (line.startsWith('audio-error ')) report(line.replace(/^audio-error \d+ /, ''));
          if (line.startsWith('fx-refused ')) this.log.info(`game sound: not treated as the game: ${line.slice(11)}`);
        }
      });
      proc.on('error', e => this.log.info(`game sound: ${e.message}`));
      proc.on('exit', () => { if (this.proc === proc) this.proc = null; });
      proc.stdin.on('error', () => {});
      this.proc = proc;
      if (this.later.length) proc.stdin.write(`${this.later.splice(0).map(fxLine).join('\n')}\n`);
    }).catch((e) => {
      this.log.info(`game sound: ${e.message}`);
      report(e.message);
    });
  }

  /** Another exact program of the game (see InputSink.addGameProgram). */
  addGameProgram(program) {
    if (this.closed || typeof program !== 'string' || !program) return;
    if (this.proc) this.proc.stdin.write(`${fxLine(program)}\n`);
    else this.later.push(program);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.proc) {
      const { proc } = this;
      proc.stdin.end(); // it stops on its own
      setTimeout(() => { if (proc.exitCode === null) proc.kill(); }, 1000);
    }
    this.proc = null;
  }
}

function runHelper(helperDir, args, timeout) {
  return buildHelper(helperDir).then(exe => new Promise((resolve, reject) => {
    execFile(exe, args, { windowsHide: true, timeout }, (err, stdout) => {
      if (err) reject(err);
      else resolve(String(stdout).trim());
    });
  }));
}

/** Milliseconds since this PC last had keyboard or mouse input. */
async function idleMs(helperDir) {
  const out = await runHelper(helperDir, ['idle'], 15000);
  const ms = Number(out);
  if (!Number.isFinite(ms)) throw new Error(`unexpected answer "${out}"`);
  return ms;
}

/**
 * True when `dir` is a folder that's safe to close every program in: not a
 * drive or a top-level folder, and not one that holds Windows or this app.
 */
function safeGameFolder(dir) {
  if (typeof dir !== 'string' || !dir.trim()) return false;
  const full = path.resolve(dir);
  const parts = full.split(/[\\/]+/).filter(Boolean);
  if (parts.length < 3) return false; // C:\Games is too broad, C:\Games\Something is fine
  const norm = p => `${path.resolve(p).toLowerCase().replace(/[\\/]+$/, '')}${path.sep}`;
  const inside = (child, parent) => norm(child).startsWith(norm(parent));
  const keep = [process.execPath, process.env.WINDIR || 'C:\\Windows', process.env.USERPROFILE, process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'], process.env.ProgramData, process.env.APPDATA, process.env.LOCALAPPDATA].filter(Boolean);
  // The game folder must not contain (or be) any of these, nor be inside Windows.
  return !keep.some(p => inside(p, full)) && !inside(full, process.env.WINDIR || 'C:\\Windows');
}

function cleanPathArg(p) {
  return path.resolve(String(p)).replace(/[\r\n]/g, '');
}

function fxLine(program) {
  return `fx ${cleanPathArg(program)}`;
}

// Programs that are never "the game" of a custom launch command: they would
// show the desktop, files, other programs, web pages or a command line.
// Windows' own folder is refused as a whole (see safeGameProgram). Kept in
// step with UNSAFE_NAMES in input-helper.cs, which refuses them too.
const UNSAFE_PROGRAMS = new Set([
  'explorer.exe', 'cmd.exe', 'powershell.exe', 'pwsh.exe', 'powershell_ise.exe', 'conhost.exe', 'openconsole.exe',
  'windowsterminal.exe', 'wt.exe', 'bash.exe', 'wsl.exe', 'wslhost.exe', 'mintty.exe', 'rundll32.exe', 'mshta.exe',
  'wscript.exe', 'cscript.exe', 'regedit.exe', 'mmc.exe', 'taskmgr.exe', 'msiexec.exe', 'dllhost.exe', 'svchost.exe',
  'msedge.exe', 'chrome.exe', 'firefox.exe', 'brave.exe', 'opera.exe', 'iexplore.exe',
  'steam.exe', 'steamwebhelper.exe',
]);

/**
 * Why an exact program can't be streamed as the game, or null when it can: it
 * must be a full drive path to an .exe, not one of Windows' own programs (or
 * anything else in the Windows folder: no exceptions), a shell, a browser,
 * Steam, this app or the helper itself. A custom command that starts one of
 * these would make it the game and show whatever it shows.
 */
function unsafeGameProgram(program) {
  if (typeof program !== 'string' || !program.trim()) return 'no program';
  if (!/^[a-zA-Z]:[\\/]/.test(program)) return 'not a full path on a drive';
  const full = path.win32.resolve(program);
  const name = path.win32.basename(full).toLowerCase();
  if (path.win32.extname(name) !== '.exe') return 'not an .exe';
  if (UNSAFE_PROGRAMS.has(name) || name.startsWith('glm-stream-input')) return `${name} shows more than a game`;
  const lower = full.toLowerCase();
  const windir = path.win32.resolve(process.env.WINDIR || 'C:\\Windows').toLowerCase().replace(/\\+$/, '');
  if (lower.startsWith(`${windir}\\`)) return "it is one of Windows' own programs";
  if (lower === path.win32.resolve(process.execPath).toLowerCase()) return 'it is this app';
  return null;
}

/**
 * What counts as the game on this PC while it's streamed or closed: its folder,
 * and for a game whose Launch target is a custom command (an emulator) the
 * exact files of that command's program, as configured, with its real path
 * (8.3 names and links resolved), and the path it was seen running from after
 * the app launched it (ctx.games.programs: Windows may run another file, as
 * for app aliases). Never the program's folder. Everything comes from the app
 * (ctx.games), nothing from the client. Also, for any game, the programs a
 * stream of it saw its own programs start since this app started
 * (rememberFollowed: a launcher that starts the real game from another folder),
 * so a running game can be resumed and closed after its launcher has quit.
 * @returns {{ dir: string, programs: string[], refused: { program: string, why: string }[], custom: boolean,
 *   program: string|null }} program: the custom command's program as configured
 *   refused: programs left out as unsafe; for a stream, a refused configured
 *   program means the game can't be streamed (see streams.js)
 */
/** gameId -> Set of exact programs the helper followed from the game's own (FollowLaunched in input-helper.cs). */
const followedPrograms = new Map();
const MAX_FOLLOWED = 8;

/** A program the input helper saw the game start, and made the game too (see gameIdentity). */
function rememberFollowed(gameId, program) {
  if (typeof gameId !== 'string' || typeof program !== 'string' || unsafeGameProgram(program)) return;
  let set = followedPrograms.get(gameId);
  if (!set) followedPrograms.set(gameId, set = new Set());
  if (set.size < MAX_FOLLOWED) set.add(path.win32.resolve(program).toLowerCase());
}

function gameIdentity(ctx, game) {
  const command = game && game.launchCommand;
  const custom = Boolean(command && command.custom && command.kind === 'custom');
  const programs = [];
  const refused = [];
  const add = (program) => {
    if (typeof program !== 'string' || !program) return;
    const why = unsafeGameProgram(program);
    if (why) {
      if (!refused.some(r => r.program.toLowerCase() === program.toLowerCase())) refused.push({ program, why });
      return;
    }
    const full = path.win32.resolve(program);
    if (!programs.some(p => p.toLowerCase() === full.toLowerCase())) programs.push(full);
  };
  if (custom) {
    add(command.program);
    try { add(fs.realpathSync.native(command.program)); } catch { /* not there now: the configured path only */ }
    const learned = ctx && ctx.games && typeof ctx.games.programs === 'function' ? ctx.games.programs(game.id) : [];
    for (const program of learned || []) add(program);
  }
  for (const program of (game && followedPrograms.get(game.id)) || []) add(program);
  return { dir: game.path, programs, refused, custom, program: custom ? command.program : null };
}

/**
 * Close every program of the game (its folder, and the exact programs of
 * gameIdentity): ask politely, wait up to graceSeconds, then end the rest.
 * `game` is gameIdentity's result, or the game's folder alone.
 * @returns {Promise<{ found: number, asked: number, ended: number, failed: number }>}
 */
async function closeGame(helperDir, game, graceSeconds = 20) {
  const { dir, programs = [] } = typeof game === 'string' ? { dir: game } : game;
  if (!safeGameFolder(dir)) throw new Error(`Not closing programs in ${dir}: the folder is too broad`);
  const exact = programs.filter(p => !unsafeGameProgram(p)).map(cleanPathArg);
  const out = await runHelper(helperDir, ['close', path.resolve(dir), String(graceSeconds), ...exact], (graceSeconds + 60) * 1000);
  const m = /^closed (\d+) (\d+) (\d+) (\d+)/.exec(out);
  if (!m) throw new Error(`unexpected answer "${out}"`);
  return { asked: Number(m[1]), ended: Number(m[2]), failed: Number(m[3]), found: Number(m[4]) };
}

module.exports = {
  InputSink, CursorHider, GameAudio, parseRegion, toCommand, padKind, closeGame, idleMs, safeGameFolder,
  unsafeGameProgram, gameIdentity, rememberFollowed, KEYS,
};
