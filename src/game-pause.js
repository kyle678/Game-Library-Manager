/**
 * Pausing a running game and resuming it later (game-pause.cs does the work, and says how).
 *
 * One helper runs per paused game, and the pause lasts as long as it does. It is started
 * detached: otherwise Windows ends it together with the app, before it can bring the game's
 * windows back. The game goes on in any case.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const { buildCsHelper } = require('./cs-helper');
const { antiCheatOf } = require('./anti-cheat');

const SOURCE = path.join(__dirname, 'game-pause.cs');
const RECORD = /^paused-[0-9a-f]{12}\.txt$/;
const ANSWER_MS = 20 * 1000;

const REASONS = {
  windows: () => 'Pausing needs Windows 11.',
  none: () => 'The game isn\'t running.',
  admin: () => 'It runs as administrator, and the app doesn\'t, so it can\'t be paused.',
  guarded: () => 'Windows doesn\'t let the app pause it.',
  window: () => 'Its window didn\'t answer, so it wasn\'t paused.',
};

function reasonText(line) {
  const [, reason, ...rest] = line.split(' ');
  return REASONS[reason] ? REASONS[reason]() : `It couldn't be paused: ${rest.join(' ') || 'the helper ended'}`;
}

class GamePause {
  /**
   * dir(): where the helper and its records are kept.
   * onChange(gameId, paused, ended): a game was paused, or goes on, or (ended: true) closed while it was paused.
   * onFreed(gameId, { before, after } | { kept: reason }): some seconds after the pause, what became of its
   *   video memory, in MB.
   */
  constructor({ dir, onChange, onFreed = () => {}, antiCheat = antiCheatOf }) {
    this.dir = dir;
    this.onChange = onChange;
    this.onFreed = onFreed;
    this.antiCheat = antiCheat;
    this.games = new Map(); // gameId -> { child, state: 'pausing' | 'paused' | 'ending', waiting: [], over }
  }

  isPaused(gameId) {
    const g = this.games.get(gameId);
    return Boolean(g && g.state === 'paused');
  }

  count() {
    return this.games.size;
  }

  /** Why a running game can't be paused, or null when it can. Changes nothing. */
  async refusal(game, programs = []) {
    const guard = await this.antiCheat(game);
    if (guard) return `It uses ${guard}, which could take a paused game for cheating.`;
    const exe = await buildCsHelper(this.dir(), SOURCE, 'glm-game-pause');
    const line = await new Promise((resolve) => {
      execFile(exe, ['check', game.path, ...programs], { windowsHide: true, timeout: ANSWER_MS, encoding: 'utf8' },
        (err, stdout) => resolve(String(stdout || '').trim() || 'no failed'));
    });
    return line.startsWith('ok ') ? null : reasonText(line);
  }

  async pause(game, programs = []) {
    if (this.games.has(game.id)) return { success: false, error: 'It is paused already' };
    const g = { child: null, state: 'pausing', waiting: [], record: this._record(game.id) };
    this.games.set(game.id, g);
    try {
      const exe = await buildCsHelper(this.dir(), SOURCE, 'glm-game-pause');
      if (this.stopped) throw new Error('the app is closing');
      g.exe = exe;
      this._start(game.id, g, ['pause', g.record, game.path, ...programs]);
    } catch (err) {
      this.games.delete(game.id);
      return { success: false, error: `It couldn't be paused: ${err.message}` };
    }
    const line = await this._answer(g);
    if (line.startsWith('paused ')) return { success: true };
    if (line === 'timeout') g.child.stdin.end(); // lets the game go, whatever it was doing
    return { success: false, error: reasonText(line.startsWith('no ') ? line : 'no failed') };
  }

  async resume(gameId) {
    return this._finish(gameId, 'resume', /^(resumed |gone$)/);
  }

  /** Ends a paused game: what isn't saved is lost. */
  async close(gameId) {
    return this._finish(gameId, 'close', /^gone$/);
  }

  async _finish(gameId, command, expected) {
    const g = this.games.get(gameId);
    if (!g || g.state !== 'paused') return { success: false, error: 'The game isn\'t paused' };
    g.state = 'ending';
    const answer = this._answer(g);
    g.child.stdin.end(`${command}\n`);
    const line = await answer;
    if (line === 'timeout') g.child.kill(); // Windows lets the game go on then
    return expected.test(line) ? { success: true } : { success: false, error: 'The game didn\'t answer. If it stays stuck, close it in Task Manager.' };
  }

  /** The app closes: every game goes on. The helpers finish by themselves. */
  stop() {
    this.stopped = true;
    for (const g of this.games.values()) if (g.child) g.child.stdin.end();
  }

  /** Bring back windows of games whose pause ended without it (the helper was killed, or the PC crashed). */
  async rescue() {
    let records;
    try {
      records = fs.readdirSync(this.dir()).filter(name => RECORD.test(name)).map(name => path.join(this.dir(), name));
    } catch {
      return; // no such folder yet
    }
    const busy = new Set([...this.games.values()].map(g => g.record));
    for (const record of records.filter(r => !busy.has(r))) await this._rescueOne(record);
  }

  async _rescueOne(record) {
    if (!fs.existsSync(record)) return;
    const exe = await buildCsHelper(this.dir(), SOURCE, 'glm-game-pause');
    await new Promise(resolve => execFile(exe, ['rescue', record], { windowsHide: true, timeout: ANSWER_MS }, resolve));
  }

  _record(gameId) {
    return path.join(this.dir(), `paused-${crypto.createHash('sha1').update(gameId).digest('hex').slice(0, 12)}.txt`);
  }

  _start(gameId, g, args) {
    g.child = spawn(g.exe, args, { windowsHide: true, detached: true, stdio: ['pipe', 'pipe', 'ignore'] });
    let buffered = '';
    g.child.stdout.setEncoding('utf8');
    g.child.stdout.on('data', (chunk) => {
      buffered += chunk;
      const lines = buffered.split(/\r?\n/);
      buffered = lines.pop();
      for (const line of lines) this._line(gameId, g, line);
    });
    g.child.stdin.on('error', () => { /* it ended */ });
    let ended = false;
    const over = (err) => {
      if (ended) return;
      ended = true;
      if (err) console.error('Pause helper:', err.message);
      const was = g.state;
      if (this.games.get(gameId) === g) this.games.delete(gameId);
      this._line(gameId, g, 'no failed');
      if (was === 'paused' || was === 'ending') this.onChange(gameId, false, g.gone === true);
      // It leaves its record only when it was stopped before it could bring the windows back.
      if (!this.stopped) this._rescueOne(g.record).catch(e => console.error('Pause helper:', e.message));
    };
    g.child.on('error', over);
    g.child.on('close', () => over(null));
  }

  _line(gameId, g, line) {
    if (line.startsWith('paused ') && g.state === 'pausing') {
      g.state = 'paused';
      this.onChange(gameId, true);
    }
    if (/^(freed|kept) /.test(line)) { // comes by itself, so it isn't an answer to anything
      const [what, ...rest] = line.split(' ');
      if (g.state === 'paused') this.onFreed(gameId, what === 'freed' ? { before: Number(rest[0]), after: Number(rest[1]) } : { kept: rest[0] });
      return;
    }
    if (line === 'gone') g.gone = true;
    for (const resolve of g.waiting.splice(0)) resolve(line);
  }

  _answer(g) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve('timeout'), ANSWER_MS);
      g.waiting.push((line) => { clearTimeout(timer); resolve(line); });
    });
  }
}

module.exports = { GamePause, reasonText };
