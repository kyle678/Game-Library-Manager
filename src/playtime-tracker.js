/**
 * Play time tracking for games launched from this app.
 *
 * After a launch we watch for any running process whose executable lives inside
 * the game's folder. That works the same for Steam games (Steam starts the exe in
 * steamapps/common/<game>), launcher exes that start the real game and exit, and
 * plain exes. A session runs from the first time such a process is seen until the
 * last time it was seen, so time spent in Steam's own update screen doesn't count.
 *
 * Active sessions are checkpointed to the store on every poll, so if the app is
 * closed (or crashes) mid-game the session is resumed or finalized on next start.
 */
const { execFile } = require('child_process');
const path = require('path');

const POLL_MS = 15 * 1000;
const START_TIMEOUT_MS = 10 * 60 * 1000;  // Steam updates / shader compiles can take a while
const MISSES_TO_END = 2;                  // tolerate a launcher -> game hand-off gap
const MIN_SESSION_MS = 30 * 1000;         // ignore a launcher that opens and closes

function normalizeDir(dir) {
  return path.resolve(dir).toLowerCase().replace(/[\\/]+$/, '') + path.sep;
}

/** Full paths of all running processes we can see (lower-cased). */
function listProcessPaths() {
  return new Promise((resolve) => {
    execFile('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', '(Get-Process).Path'],
      { windowsHide: true, timeout: 10000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          console.error('Could not list processes for play time:', err.message);
          resolve(null);
          return;
        }
        resolve(stdout.split(/\r?\n/).map(s => s.trim().toLowerCase()).filter(Boolean));
      });
  });
}

class PlaytimeTracker {
  /**
   * @param {import('electron-store')} store
   * @param {(update: object) => void} onUpdate called with a game's stats whenever they change
   * @param {object} [timing] overrides for POLL_MS etc. (used by tests)
   */
  constructor(store, onUpdate, timing = {}) {
    this.store = store;
    this.onUpdate = onUpdate;
    this.pollMs = timing.pollMs || POLL_MS;
    this.startTimeoutMs = timing.startTimeoutMs || START_TIMEOUT_MS;
    this.minSessionMs = timing.minSessionMs ?? MIN_SESSION_MS;
    this.sessions = new Map(); // gameId -> { dir, launchedAt, start, lastSeen, misses }
    this.timer = null;
    this.polling = false;

    // Sessions left over from last run: resume if the game is still running.
    const saved = store.get('playtimeActive', {});
    for (const [gameId, s] of Object.entries(saved)) {
      if (!s || typeof s.dir !== 'string' || typeof s.start !== 'number') continue;
      this.sessions.set(gameId, {
        dir: s.dir, launchedAt: s.start, start: s.start, lastSeen: s.lastSeen || s.start, misses: MISSES_TO_END - 1,
      });
    }
    if (this.sessions.size > 0) this._schedule(0);
  }

  /** Stats for one game: { totalMs, sessions, lastPlayed, playingSince }. */
  stats(gameId) {
    const saved = this.store.get('playtime', {})[gameId] || { totalMs: 0, sessions: 0, lastPlayed: null };
    const active = this.sessions.get(gameId);
    return {
      totalMs: saved.totalMs || 0,
      sessions: saved.sessions || 0,
      lastPlayed: saved.lastPlayed || null,
      playingSince: active && active.start ? active.start : null,
    };
  }

  /** Call after a successful launch. */
  track(game) {
    const existing = this.sessions.get(game.id);
    if (existing && existing.start) return; // already being played; keep that session
    this.sessions.set(game.id, {
      dir: normalizeDir(game.path), launchedAt: Date.now(), start: null, lastSeen: null, misses: 0,
    });
    this._schedule(Math.min(5000, this.pollMs)); // first check soon so "Playing" shows quickly
  }

  /** True while any launched game is being waited for or played. */
  isTracking() {
    return this.sessions.size > 0;
  }

  /** Names of games currently being played (for the tray tooltip). */
  playingIds() {
    return [...this.sessions].filter(([, s]) => s.start).map(([id]) => id);
  }

  /** Save active sessions so they survive the app closing. */
  checkpoint() {
    const active = {};
    for (const [gameId, s] of this.sessions) {
      if (s.start) active[gameId] = { dir: s.dir, start: s.start, lastSeen: s.lastSeen };
    }
    this.store.set('playtimeActive', active);
  }

  stop() {
    clearTimeout(this.timer);
    this.timer = null;
    this.checkpoint();
  }

  _schedule(delay = this.pollMs) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this._poll(), delay);
  }

  async _poll() {
    if (this.polling) return;
    this.polling = true;
    try {
      const paths = await listProcessPaths();
      const now = Date.now();
      if (paths) {
        for (const [gameId, s] of [...this.sessions]) {
          const running = paths.some(p => p.startsWith(s.dir));
          if (running) {
            const wasIdle = !s.start;
            if (wasIdle) s.start = now;
            s.lastSeen = now;
            s.misses = 0;
            if (wasIdle) this.onUpdate({ id: gameId, ...this.stats(gameId) });
          } else if (s.start) {
            if (++s.misses >= MISSES_TO_END) this._finish(gameId, s);
          } else if (now - s.launchedAt > this.startTimeoutMs) {
            this.sessions.delete(gameId); // never started (cancelled, failed, or closed instantly)
            console.log(`Play time: ${gameId} never started, not tracking`);
            this.onUpdate({ id: gameId, ...this.stats(gameId) });
          }
        }
      }
      this.checkpoint();
    } finally {
      this.polling = false;
      if (this.sessions.size > 0) this._schedule();
    }
  }

  _finish(gameId, s) {
    this.sessions.delete(gameId);
    const duration = s.lastSeen - s.start;
    if (duration >= this.minSessionMs) {
      const all = this.store.get('playtime', {});
      const prev = all[gameId] || { totalMs: 0, sessions: 0, lastPlayed: null };
      all[gameId] = {
        totalMs: (prev.totalMs || 0) + duration,
        sessions: (prev.sessions || 0) + 1,
        lastPlayed: s.lastSeen,
      };
      this.store.set('playtime', all);
      console.log(`Play time: ${gameId} +${Math.round(duration / 60000)} min`);
    }
    this.onUpdate({ id: gameId, ...this.stats(gameId) });
  }
}

module.exports = PlaytimeTracker;
module.exports.normalizeDir = normalizeDir;
