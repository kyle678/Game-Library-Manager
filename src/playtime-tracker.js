/**
 * Play time tracking for games launched from this app.
 *
 * After a launch we watch for any running process whose executable lives inside
 * the game's folder. That works the same for Steam games (Steam starts the exe in
 * steamapps/common/<game>), launcher exes that start the real game and exit, and
 * plain exes. A session runs from the first time such a process is seen until the
 * last time it was seen, so time spent in Steam's own update screen doesn't count.
 * Processes running as administrator are seen too. If something in the folder
 * runs only briefly (a launcher stub), we keep waiting for the real game.
 *
 * Active sessions are checkpointed to the store on every poll, so if the app is
 * closed (or crashes) mid-game the session is resumed or finalized on next start.
 */
const { execFile } = require('child_process');
const os = require('os');
const path = require('path');

const POLL_MS = 15 * 1000;
const START_TIMEOUT_MS = 10 * 60 * 1000;  // Steam updates / shader compiles can take a while
const MISSES_TO_END = 2;                  // tolerate a launcher -> game hand-off gap
const MIN_SESSION_MS = 30 * 1000;         // ignore a launcher that opens and closes

function normalizeDir(dir) {
  return path.resolve(dir).toLowerCase().replace(/[\\/]+$/, '') + path.sep;
}

// Get-Process can't read the path of a process running as administrator
// (common for games: Windows' "Run as administrator" compatibility setting,
// or a launcher that elevates), so those games would never be seen. Process
// paths are read with QueryFullProcessImageName instead, which only needs
// PROCESS_QUERY_LIMITED_INFORMATION and works on our own elevated processes.
// The helper is compiled once and cached in the temp folder; bump the version
// in the file name when the source changes.
const PROC_PATHS_CS = `
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
public static class GlmProcPaths {
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool QueryFullProcessImageName(IntPtr h, uint flags, StringBuilder name, ref uint size);
  [DllImport("kernel32.dll")]
  static extern bool CloseHandle(IntPtr h);
  public static string List() {
    var sb = new StringBuilder();
    foreach (var p in Process.GetProcesses()) {
      IntPtr h = OpenProcess(0x1000, false, p.Id);
      if (h == IntPtr.Zero) continue;
      try {
        var name = new StringBuilder(1024);
        uint size = (uint)name.Capacity;
        if (QueryFullProcessImageName(h, 0, name, ref size)) sb.AppendLine(name.ToString());
      } finally { CloseHandle(h); }
    }
    return sb.ToString();
  }
}`;
const PROC_PATHS_DLL = path.join(os.tmpdir(), 'game-library-manager-procpaths-v1.dll');
const PROC_PATHS_PS = `
$ErrorActionPreference = 'Stop'
try {
  $dll = '${PROC_PATHS_DLL.replace(/'/g, "''")}'
  if (-not (Test-Path -LiteralPath $dll)) {
    $tmp = "$dll.$PID.tmp"
    Add-Type -TypeDefinition @'
${PROC_PATHS_CS}
'@ -OutputAssembly $tmp
    try { Move-Item -LiteralPath $tmp -Destination $dll -Force } catch { $dll = $tmp }
  }
  Add-Type -LiteralPath $dll
  [GlmProcPaths]::List()
} catch {
  # Fall back to what Get-Process can see (misses elevated processes).
  (Get-Process).Path
}
`;

/** Full paths of all running processes we can see (lower-cased). */
function listProcessPaths() {
  return new Promise((resolve) => {
    execFile('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(PROC_PATHS_PS, 'utf16le').toString('base64')],
      { windowsHide: true, timeout: 30000, maxBuffer: 4 * 1024 * 1024 },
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
   * @param {(ended: object) => void} [onEnded] called once a tracked launch is over:
   *   { id, outcome: 'played' | 'short' | 'not-started', session: { start, end, durationMs } | null, appWasClosed }.
   *   'played' sessions were added to the play time; 'short' ones were too short to count.
   *   appWasClosed: the game was last seen in an earlier run of the app (it exited while the app was closed).
   */
  constructor(store, onUpdate, timing = {}, onEnded = () => {}) {
    this.store = store;
    this.onUpdate = onUpdate;
    this.onEnded = onEnded;
    this.pollMs = timing.pollMs || POLL_MS;
    this.startTimeoutMs = timing.startTimeoutMs || START_TIMEOUT_MS;
    this.minSessionMs = timing.minSessionMs ?? MIN_SESSION_MS;
    this.sessions = new Map(); // gameId -> { dir, launchedAt, start, lastSeen, misses, resumed }
    this.timer = null;
    this.polling = false;

    // Sessions left over from last run: resume if the game is still running.
    const saved = store.get('playtimeActive', {});
    for (const [gameId, s] of Object.entries(saved)) {
      if (!s || typeof s.dir !== 'string' || typeof s.start !== 'number') continue;
      this.sessions.set(gameId, {
        dir: s.dir, launchedAt: s.start, start: s.start, lastSeen: s.lastSeen || s.start, misses: MISSES_TO_END - 1,
        resumed: true, // cleared the first time the game is seen running in this run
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
      dir: normalizeDir(game.path), launchedAt: Date.now(), start: null, lastSeen: null, misses: 0, resumed: false,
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
            s.resumed = false;
            if (wasIdle) this.onUpdate({ id: gameId, ...this.stats(gameId) });
          } else if (s.start) {
            if (++s.misses >= MISSES_TO_END) this._finish(gameId, s);
          } else if (now - s.launchedAt > this.startTimeoutMs) {
            this.sessions.delete(gameId); // never started (cancelled, failed, or closed instantly)
            console.log(`Play time: ${gameId} never started, not tracking`);
            // It may have run briefly before: then it did start, just not for long enough to count.
            this._ended(s.briefRun
              ? { id: gameId, outcome: 'short', session: s.briefRun, appWasClosed: false }
              : { id: gameId, outcome: 'not-started', session: null, appWasClosed: false });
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
    const duration = s.lastSeen - s.start;
    if (duration < this.minSessionMs && Date.now() - s.launchedAt < this.startTimeoutMs) {
      // Probably a launcher stub that handed off to another launcher (EA app,
      // Ubisoft Connect...) which hasn't started the game yet: keep waiting.
      s.briefRun = { start: s.start, end: s.lastSeen, durationMs: duration };
      s.start = null;
      s.lastSeen = null;
      s.misses = 0;
      this.onUpdate({ id: gameId, ...this.stats(gameId) });
      return;
    }
    this.sessions.delete(gameId);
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
    // onEnded goes first, so the app knows end-of-launch work is pending before
    // onUpdate tells it nothing is tracked any more (and it might quit).
    this._ended({
      id: gameId,
      outcome: duration >= this.minSessionMs ? 'played' : 'short',
      session: { start: s.start, end: s.lastSeen, durationMs: duration },
      appWasClosed: Boolean(s.resumed),
    });
    this.onUpdate({ id: gameId, ...this.stats(gameId) });
  }

  _ended(info) {
    try {
      this.onEnded(info);
    } catch (err) {
      console.error('Play time: end-of-session handler failed:', err);
    }
  }
}

module.exports = PlaytimeTracker;
module.exports.normalizeDir = normalizeDir;
module.exports.listProcessPaths = listProcessPaths;
