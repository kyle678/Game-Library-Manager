/**
 * Saving a whole running game to disk, closing it, and bringing it back later, also after a restart of the PC.
 * The tool that does the work is native/game-save (its README says how). It has to be in the game from its
 * start, so only a game started with start() can be saved, and only games it is known to work with are offered.
 *
 * In dir(): one folder per version of the tool (a save only works with the very tool it was made with, at the
 * same path), session-<id> for each game running with the tool, and save-<id> for each save.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

/** Games this was tried with. program: started directly, relative to the game's folder. */
const GAMES = [
  { name: 'Hollow Knight', program: 'hollow_knight.exe', args: [] },
  { name: 'Hollow Knight: Silksong', program: 'Hollow Knight Silksong.exe', args: ['-force-d3d11'] },
  { name: 'Stray', program: path.join('Hk_project', 'Binaries', 'Win64', 'Stray-Win64-Shipping.exe'), args: ['-dx11'] },
];

// Windows' libraries the game gets an own copy of, each at a fixed address.
const OWN_PARTS = ['ucrtbase', 'vcruntime140', 'vcruntime140_1', 'msvcp140', 'xaudio2_9'];
const OWN_PARTS_AT = 0x231000000000n;
const OWN_PARTS_STEP = 0x10000000n;

const FOLDER = /^(session|save)-[0-9a-z]{6,20}-[0-9a-f]{6}$/;
const TOOL_FOLDER = /^tool-[0-9a-f]{12}$/;
const PLAIN_PATH = /^[\x20-\x7e]{1,200}$/; // the tool doesn't know other characters
const NEEDED_BYTES = 10 * 1024 ** 3;
const START_MS = 25 * 1000;
const RETURN_MS = 60 * 1000;
const SAVE_MS = 4 * 60 * 1000;
const WATCH_MS = 2000;

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

/** The tool's settings for a game, or null when saving isn't offered for it. */
function profileOf(game, games = GAMES) {
  // Games from Steam start through Steam, which the tool wasn't tried with.
  if (!game || game.source === 'steam' || !game.path) return null;
  return games.find(g => fs.existsSync(path.join(game.path, g.program))) || null;
}

/** A copy of a 64-bit library that always loads at the given address. */
function atAddress(file, address) {
  const b = Buffer.from(file);
  const pe = b.readUInt32LE(0x3c);
  const opt = pe + 24;
  const sections = opt + b.readUInt16LE(pe + 20);
  const count = b.readUInt16LE(pe + 6);
  if (b.readUInt16LE(opt) !== 0x20b) throw new Error('not a 64-bit library');
  const delta = address - b.readBigUInt64LE(opt + 24);
  const offset = (rva) => {
    for (let i = 0; i < count; i++) {
      const s = sections + 40 * i + 8;
      const at = b.readUInt32LE(s + 4);
      if (rva >= at && rva < at + Math.max(b.readUInt32LE(s), b.readUInt32LE(s + 8))) return b.readUInt32LE(s + 12) + rva - at;
    }
    throw new Error('bad relocation');
  };
  const table = b.readUInt32LE(opt + 112 + 40);
  const size = b.readUInt32LE(opt + 112 + 44);
  for (let done = 0; done < size;) {
    const block = offset(table + done);
    const page = b.readUInt32LE(block);
    const length = b.readUInt32LE(block + 4);
    if (length < 8) throw new Error('bad relocation');
    for (let i = 8; i < length; i += 2) {
      const entry = b.readUInt16LE(block + i);
      if (entry >> 12 === 10) {
        const at = offset(page + (entry & 0xfff));
        b.writeBigUInt64LE(BigInt.asUintN(64, b.readBigUInt64LE(at) + delta), at);
      } else if (entry >> 12 !== 0) throw new Error('unknown relocation');
    }
    done += length;
  }
  b.writeBigUInt64LE(address, opt + 24);
  b.writeUInt16LE(b.readUInt16LE(opt + 70) & ~0xe0, opt + 70); // no moving to another address
  b.writeUInt32LE(0, opt + 112 + 32); // the signature doesn't match any more
  b.writeUInt32LE(0, opt + 112 + 36);
  return b;
}

/** Why a save didn't come back, from the tool's log. */
function whyNot(log) {
  if (/^(different build|part missing): /m.test(log) && !/ threads at the gate/.test(log)) return 'The game or Windows was updated since it was saved, so this save no longer works.';
  if (/^stack place /m.test(log)) return 'Its place in memory was taken. Try again.';
  if (/^device [0-9a-f]{8} /m.test(log)) return 'The graphics card didn\'t accept it.';
  return 'It couldn\'t be brought back. The save is kept.';
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'latin1');
  } catch {
    return '';
  }
}

class GameSaves {
  /**
   * dir(): where saves are kept. tool(): the folder with layer.dll and start.exe.
   * onChange(): the saves, or the games that can be saved now, changed.
   * onEnded(gameId): a game that could be saved has closed.
   * toJpeg(bmp): a picture's file as a JPEG buffer.
   */
  constructor({ dir, tool, onChange = () => {}, onEnded = () => {}, toJpeg = null, games = GAMES }) {
    this.games = games;
    this.dir = dir;
    this.tool = tool;
    this.onChange = onChange;
    this.onEnded = onEnded;
    this.toJpeg = toJpeg;
    this.sessions = new Map(); // gameId -> { folder, pid, state: 'starting' | 'running' | 'saving', ... }
    this.timer = null;
  }

  available() {
    return process.platform === 'win32' && process.arch === 'x64' && PLAIN_PATH.test(this.dir())
      && ['layer.dll', 'start.exe'].every(f => fs.existsSync(path.join(this.tool(), f)));
  }

  supports(game) {
    const profile = this.available() ? profileOf(game, this.games) : null;
    return Boolean(profile && PLAIN_PATH.test(path.join(game.path, profile.program)));
  }

  /** What start() would run: { program, args, cwd }. */
  programOf(game) {
    const profile = profileOf(game, this.games);
    const program = path.join(game.path, profile.program);
    return { program, args: profile.args, cwd: path.dirname(program) };
  }

  /** 'starting', 'running' (it can be saved), 'saving', or null. */
  stateOf(gameId) {
    const s = this.sessions.get(gameId);
    return s ? s.state : null;
  }

  states() {
    return Object.fromEntries([...this.sessions].map(([id, s]) => [id, s.state]));
  }

  list() {
    return this._folders('save-').map(name => this._read(name)).filter(Boolean).sort((a, b) => b.savedAt - a.savedAt);
  }

  get(id) {
    return FOLDER.test(id) && id.startsWith('save-') ? this._read(id) : null;
  }

  /** The picture of a save: { type, data } or null. */
  picture(id) {
    if (!this.get(id)) return null;
    for (const [file, type] of [['picture.jpg', 'image/jpeg'], ['picture.bmp', 'image/bmp']]) {
      try {
        return { type, data: fs.readFileSync(path.join(this.dir(), id, file)) };
      } catch { /* the next one */ }
    }
    return null;
  }

  /** Starts a game so that it can be saved, or (from: a save's id) brings a save back. */
  async start(game, from = null) {
    if (this.sessions.has(game.id)) return { success: false, error: 'It is running already' };
    const save = from ? this.get(from) : null;
    if (from && (!save || save.gameId !== game.id)) return { success: false, error: 'That save is gone' };
    if (!this.supports(game)) return { success: false, error: 'This game can\'t be saved from the app' };
    const session = { state: 'starting', pid: null, tool: null, folder: null, launch: null };
    this.sessions.set(game.id, session);
    this.onChange();
    try {
      session.launch = save ? { program: save.program, args: save.args } : this.programOf(game);
      if (!fs.existsSync(session.launch.program)) throw new Error('Its program is gone');
      session.tool = save ? save.tool : await this._prepareTool();
      if (!fs.existsSync(path.join(this.dir(), session.tool, 'layer.dll'))) throw new Error('The tool this save was made with is gone');
      await this._run(game, session, save);
      session.state = 'running';
      fs.writeFileSync(path.join(session.folder, 'session.json'), JSON.stringify({
        pid: session.pid, gameId: game.id, name: game.name, tool: session.tool, program: session.launch.program, args: session.launch.args,
      }));
      session.name = game.name;
      this._watch();
      return { success: true, pid: session.pid };
    } catch (err) {
      this.sessions.delete(game.id);
      if (session.folder) this._remove(session.folder);
      return { success: false, error: err.message };
    } finally {
      this.onChange();
    }
  }

  async _run(game, session, save) {
    for (let turn = 1; ; turn++) {
      session.folder = this._newFolder('session');
      session.pid = await this._startProgram(session, save);
      if (!save) return;
      const log = path.join(session.folder, 'rec.log');
      const until = Date.now() + RETURN_MS;
      while (alive(session.pid) && !/^READY /m.test(readText(log)) && Date.now() < until) await wait(150);
      if (/^READY /m.test(readText(log))) {
        await wait(1500); // it goes on now: does it last?
        if (alive(session.pid)) return;
      }
      if (alive(session.pid)) this._end(session.pid);
      const text = readText(log);
      this._keepLog(log);
      // Windows sometimes puts something of its own where the game has to be; the next try is another roll.
      if (!/^stack place /m.test(text) || turn === 6) throw new Error(whyNot(text));
      await wait(300);
      this._remove(session.folder);
    }
  }

  _startProgram({ folder, tool, launch }, save) {
    const tools = path.join(this.dir(), tool);
    const env = { ...process.env, REC_FIRST: '1', REC_SAVE: '1' };
    delete env.ELECTRON_RUN_AS_NODE;
    if (save) Object.assign(env, { REC_RESTORE: '1', REC_FROM: path.join(this.dir(), save.id) });
    return new Promise((resolve, reject) => {
      execFile(path.join(tools, 'start.exe'), [path.join(tools, 'layer.dll'), folder, launch.program, ...launch.args],
        { env, windowsHide: true, timeout: START_MS, encoding: 'utf8' }, (err, stdout) => {
          const pid = Number((/pid (\d+)/.exec(stdout) || [])[1]);
          if (pid && (!err || save)) resolve(pid); // a save that can't come back says why in its log
          else {
            if (pid) this._end(pid);
            reject(new Error(/start failed 740/.test(stdout) ? 'It only runs as administrator, so it can\'t be saved.' : 'The game didn\'t start with the save tool'));
          }
        });
    });
  }

  /** Saves a running game and closes it. When that fails, the game goes on. */
  async save(gameId) {
    const s = this.sessions.get(gameId);
    if (!s || s.state !== 'running') return { success: false, error: 'The game isn\'t running in a way that can be saved' };
    const { bavail, bsize } = fs.statfsSync(this.dir());
    if (bavail * bsize < NEEDED_BYTES) return { success: false, error: `Saving needs ${NEEDED_BYTES / 1024 ** 3} GB free on ${path.parse(this.dir()).root}` };
    s.state = 'saving';
    this.onChange();
    const log = path.join(s.folder, 'rec.log');
    const failures = () => (readText(log).match(/^NOT SAVED: .*/gm) || []);
    const before = failures().length;
    try {
      execFile(path.join(this.dir(), s.tool, 'start.exe'), ['ask', String(s.pid)], { windowsHide: true, timeout: 30000 }, () => { /* the log tells */ });
      const until = Date.now() + SAVE_MS;
      while (alive(s.pid)) {
        const failed = failures().slice(before).pop();
        if (failed) return { success: false, error: /disk/.test(failed) ? 'There wasn\'t enough room on the disk. The game goes on.' : 'The game was too busy to save. Try again at a quieter moment.' };
        if (Date.now() > until) return { success: false, error: 'The game didn\'t answer, so it wasn\'t saved' };
        await wait(250);
      }
      this.sessions.delete(gameId);
      this.onEnded(gameId);
      const id = await this._finish({ ...s, gameId });
      return id ? { success: true, id } : { success: false, error: 'The game closed before it was saved' };
    } catch (err) {
      return { success: false, error: `It couldn't be saved: ${err.message}` };
    } finally {
      if (this.sessions.has(gameId)) s.state = 'running';
      this.onChange();
    }
  }

  /** Deletes a save. */
  async remove(id) {
    if (!this.get(id)) return { success: false, error: 'That save is gone' };
    const now = [...this.sessions.values()].some(s => s.state === 'starting');
    if (now) return { success: false, error: 'Wait until the game is back' };
    const ok = this._remove(path.join(this.dir(), id));
    this._tidyTools();
    this.onChange();
    return ok ? { success: true } : { success: false, error: 'It couldn\'t be deleted. Try again in a moment.' };
  }

  /** After the app starts: games still running from before can be saved again; what others left is tidied up. */
  async recover() {
    for (const name of this._folders('session-')) {
      const folder = path.join(this.dir(), name);
      if ([...this.sessions.values()].some(s => s.folder === folder)) continue;
      let info = null;
      try {
        info = JSON.parse(fs.readFileSync(path.join(folder, 'session.json'), 'utf8'));
      } catch { /* it never started, or not completely */ }
      if (info && TOOL_FOLDER.test(info.tool) && Number.isInteger(info.pid) && await this._isOurs(info)) {
        this.sessions.set(info.gameId, { ...info, state: 'running', folder, launch: { program: info.program, args: info.args } });
        this._watch();
      } else if (info && TOOL_FOLDER.test(info.tool)) {
        await this._finish({ ...info, folder, launch: { program: info.program, args: info.args } }); // saved while the app was closing
      } else this._remove(folder);
    }
    this._tidyTools();
    this.onChange();
  }

  _isOurs({ pid, tool }) {
    return new Promise(resolve => execFile(path.join(this.dir(), tool, 'start.exe'), ['here', String(pid)], { windowsHide: true, timeout: 10000 }, err => resolve(!err)));
  }

  /** A session whose game has ended: becomes a save when it was saved completely, else goes. Resolves to the save's id. */
  async _finish(s) {
    const has = f => fs.existsSync(path.join(s.folder, f));
    const text = readText(path.join(s.folder, 'rec.log'));
    if (!/^SAVED in /m.test(text) || !has('capture.bin') || !has('memory.bin')) {
      if (/^exception /m.test(text)) this._keepLog(path.join(s.folder, 'rec.log'));
      this._remove(s.folder);
      return null;
    }
    if (this.toJpeg && has('picture.bmp')) {
      try {
        fs.writeFileSync(path.join(s.folder, 'picture.jpg'), this.toJpeg(fs.readFileSync(path.join(s.folder, 'picture.bmp'))));
        fs.unlinkSync(path.join(s.folder, 'picture.bmp'));
      } catch (err) {
        console.error('Picture of a save:', err.message);
      }
    }
    const size = fs.readdirSync(s.folder).reduce((sum, f) => sum + fs.statSync(path.join(s.folder, f)).size, 0);
    fs.writeFileSync(path.join(s.folder, 'save.json'), JSON.stringify({
      gameId: s.gameId, name: s.name, program: s.launch.program, args: s.launch.args, tool: s.tool, savedAt: Date.now(), size, windows: os.release(),
    }, null, 2));
    const target = path.join(this.dir(), path.basename(s.folder).replace(/^session-/, 'save-'));
    for (let turn = 1; ; turn++) {
      try {
        fs.renameSync(s.folder, target);
        return path.basename(target);
      } catch (err) {
        if (turn === 20) throw err; // a virus scanner reads new files for a while
        await wait(500);
      }
    }
  }

  _read(name) {
    try {
      const s = JSON.parse(fs.readFileSync(path.join(this.dir(), name, 'save.json'), 'utf8'));
      if (!TOOL_FOLDER.test(s.tool) || typeof s.program !== 'string' || !Array.isArray(s.args)) return null;
      return { ...s, id: name };
    } catch {
      return null;
    }
  }

  _folders(start) {
    try {
      return fs.readdirSync(this.dir()).filter(name => name.startsWith(start) && FOLDER.test(name));
    } catch {
      return []; // nothing was ever saved
    }
  }

  _newFolder(kind) {
    const folder = path.join(this.dir(), `${kind}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`);
    fs.mkdirSync(folder, { recursive: true });
    return folder;
  }

  _remove(folder) {
    if (!FOLDER.test(path.basename(folder)) || path.dirname(folder) !== path.normalize(this.dir())) return false;
    try {
      fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      return true;
    } catch (err) {
      console.error('Game saves:', err.message);
      return false;
    }
  }

  _end(pid) {
    try { process.kill(pid); } catch { /* it ended */ }
  }

  _keepLog(log) {
    try { fs.copyFileSync(log, path.join(this.dir(), 'last-problem.log')); } catch { /* only for looking into it */ }
  }

  /** Notices when a game that could be saved is closed. */
  _watch() {
    if (this.timer) return;
    this.timer = setInterval(async () => {
      for (const [gameId, s] of this.sessions) {
        if (s.state !== 'running' || alive(s.pid)) continue;
        this.sessions.delete(gameId);
        this.onEnded(gameId);
        await this._finish({ ...s, gameId }).catch(err => console.error('Game saves:', err.message));
        this.onChange();
      }
      if (this.sessions.size === 0) {
        clearInterval(this.timer);
        this.timer = null;
      }
    }, WATCH_MS);
    if (this.timer.unref) this.timer.unref();
  }

  /** Puts this version of the tool in place, with copies of this PC's Windows libraries. Resolves to its folder's name. */
  async _prepareTool() {
    const system = path.join(process.env.WINDIR || 'C:\\Windows', 'System32');
    const files = ['layer.dll', 'start.exe'].map(f => [f, fs.readFileSync(path.join(this.tool(), f))]);
    const parts = OWN_PARTS.map(n => [n, fs.readFileSync(path.join(system, `${n}.dll`))]);
    const hash = crypto.createHash('sha1');
    for (const [name, data] of [...files, ...parts]) hash.update(name).update(data);
    const name = `tool-${hash.digest('hex').slice(0, 12)}`;
    const folder = path.join(this.dir(), name);
    if (fs.existsSync(folder)) return name;
    const making = `${folder}.${process.pid}.tmp`;
    fs.rmSync(making, { recursive: true, force: true });
    fs.mkdirSync(path.join(making, 'crt', 'own_parts'), { recursive: true });
    for (const [file, data] of files) fs.writeFileSync(path.join(making, file), data);
    parts.forEach(([part, data], i) => {
      fs.writeFileSync(path.join(making, 'crt', 'own_parts', `g_${part}.dll`), atAddress(data, OWN_PARTS_AT + BigInt(i) * OWN_PARTS_STEP));
    });
    fs.renameSync(making, folder);
    return name;
  }

  /** Older versions of the tool stay as long as a save or a running game needs them. */
  _tidyTools() {
    const used = new Set([...this.list().map(s => s.tool), ...[...this.sessions.values()].map(s => s.tool)]);
    let names = [];
    try { names = fs.readdirSync(this.dir()).filter(n => TOOL_FOLDER.test(n) && !used.has(n)); } catch { /* no folder yet */ }
    for (const name of names) {
      try { fs.rmSync(path.join(this.dir(), name), { recursive: true, force: true }); } catch { /* in use: next time */ }
    }
  }
}

module.exports = { GameSaves, GAMES, profileOf, atAddress, whyNot };
