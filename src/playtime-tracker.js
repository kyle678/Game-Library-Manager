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
 * A game started by a custom command (an emulator such as yuzu, or any program
 * outside the game's folder) is also seen running while that program is. The
 * launch passes the program's path (`programs`, matched exactly: not its
 * folder, which could be shared, such as System32) and the id of the process
 * it spawned (`pids`). The first poll that sees that process learns the path
 * it really runs from, which can differ from the one started (Windows app
 * aliases: System32\notepad.exe runs as WindowsApps\...\Notepad.exe), and
 * matches that path from then on; a process id is only trusted together with
 * its path, so a reused id doesn't count. Children of the program that live
 * in its folder aren't followed (Windows has no cheap way to list them here);
 * emulators run as one process, and the exact path also covers a program that
 * restarts itself.
 *
 * Time a game is paused (game-pause.js) doesn't count: setPaused() tells when.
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

/** Program paths as compared with running processes: full, lower-case. */
function normalizePrograms(list) {
  return Array.isArray(list)
    ? [...new Set(list.filter(p => typeof p === 'string' && p).map(p => path.resolve(p).toLowerCase()))]
    : [];
}

/** Process ids to watch: [{ pid, path }] (path: lower-case once learned, else null). */
function normalizePids(list) {
  if (!Array.isArray(list)) return [];
  return list
    .map(p => (typeof p === 'number' ? { pid: p, path: null } : p))
    .filter(p => p && Number.isInteger(p.pid) && p.pid > 0)
    .map(p => ({ pid: p.pid, path: typeof p.path === 'string' && p.path ? p.path.toLowerCase() : null }))
    .slice(0, 8);
}

/** What a launch started (launchGame's { launchWith, launched }), kept as plain JSON. */
function cleanLaunch(launch) {
  if (!launch || typeof launch !== 'object') return null;
  try {
    return JSON.parse(JSON.stringify(launch));
  } catch {
    return null;
  }
}

// Get-Process can't read the path of a process running as administrator
// (common for games: Windows' "Run as administrator" compatibility setting,
// or a launcher that elevates), so those games would never be seen. Process
// paths are read with QueryFullProcessImageName instead, which only needs
// PROCESS_QUERY_LIMITED_INFORMATION and works on our own elevated processes.
// The helper is compiled once and cached in the temp folder; bump the version
// in the file name when the source changes. Each line is "<pid><TAB><path>".
const PROC_PATHS_CS = `
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
public static class GlmProcList {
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
        if (QueryFullProcessImageName(h, 0, name, ref size)) sb.Append(p.Id).Append('\\t').AppendLine(name.ToString());
      } finally { CloseHandle(h); }
    }
    return sb.ToString();
  }
}`;
const PROC_PATHS_DLL = path.join(os.tmpdir(), 'game-library-manager-procpaths-v2.dll');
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
  [GlmProcList]::List()
} catch {
  # Fall back to what Get-Process can see (misses elevated processes).
  Get-Process | Where-Object { $_.Path } | ForEach-Object { [string]$_.Id + [char]9 + $_.Path }
}
`;

/** Running processes we can see: [{ pid, path }] (path lower-cased), or null when they can't be listed. */
function listProcesses() {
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
        const list = [];
        for (const line of stdout.split(/\r?\n/)) {
          const tab = line.indexOf('\t');
          if (tab < 1) continue;
          const pid = Number(line.slice(0, tab));
          const p = line.slice(tab + 1).trim().toLowerCase();
          if (Number.isInteger(pid) && p) list.push({ pid, path: p });
        }
        resolve(list);
      });
  });
}

/** Full paths of all running processes we can see (lower-cased). */
async function listProcessPaths() {
  const list = await listProcesses();
  return list ? list.map(p => p.path) : null;
}

class PlaytimeTracker {
  /**
   * @param {import('electron-store')} store
   * @param {(update: object) => void} onUpdate called with a game's stats whenever they change
   * @param {object} [timing] overrides for POLL_MS etc. (used by tests)
   * @param {(ended: object) => void} [onEnded] called once a tracked launch is over:
   *   { id, outcome: 'played' | 'short' | 'not-started', session: { start, end, durationMs } | null, appWasClosed, launch }.
   *   launch: what track() was given as options.launch (null if none).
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
    this.sessions = new Map(); // gameId -> { dir, programs, pids, launch, launchedAt, start, lastSeen, misses, resumed }
    this.timer = null;
    this.polling = false;

    // Sessions left over from last run: resume if the game is still running.
    const saved = store.get('playtimeActive', {});
    for (const [gameId, s] of Object.entries(saved)) {
      if (!s || typeof s.dir !== 'string' || typeof s.start !== 'number') continue;
      this.sessions.set(gameId, {
        dir: s.dir, programs: normalizePrograms(s.programs), pids: normalizePids(s.pids), launch: cleanLaunch(s.launch),
        launchedAt: s.start, start: s.start, lastSeen: s.lastSeen || s.start, misses: MISSES_TO_END - 1,
        pausedMs: s.pausedMs > 0 ? s.pausedMs : 0, pausedAt: null, // a pause never outlives the app
        resumed: true, // cleared the first time the game is seen running in this run
      });
    }
    if (this.sessions.size > 0) this._schedule(0);
  }

  /**
   * Stats for one game: { totalMs, sessions, lastPlayed, playingSince, pausedSince, pausedMemory }.
   * playingSince is moved up by the time it was paused, so now - playingSince is the time
   * played (while paused: pausedSince - playingSince). pausedMemory: see setFreed().
   */
  stats(gameId) {
    const saved = this.store.get('playtime', {})[gameId] || { totalMs: 0, sessions: 0, lastPlayed: null };
    const active = this.sessions.get(gameId);
    return {
      totalMs: saved.totalMs || 0,
      sessions: saved.sessions || 0,
      lastPlayed: saved.lastPlayed || null,
      playingSince: active && active.start ? active.start + active.pausedMs : null,
      pausedSince: active && active.start ? active.pausedAt : null,
      pausedMemory: active && active.pausedAt ? active.pausedMemory || null : null,
    };
  }

  /**
   * Call after a successful launch.
   * options.programs: full paths of programs outside the game's folder that also
   * count as the game running (a custom command's program).
   * options.pids: ids of the processes the launch started (a custom command's),
   * which count as the game running, and whose real paths are learned.
   * options.launch: what was started, handed back in onEnded.
   */
  track(game, { programs = [], pids = [], launch = null } = {}) {
    const existing = this.sessions.get(game.id);
    if (existing && existing.start) return; // already being played; keep that session
    this.sessions.set(game.id, {
      dir: normalizeDir(game.path), programs: normalizePrograms(programs), pids: normalizePids(pids), launch: cleanLaunch(launch),
      launchedAt: Date.now(), start: null, lastSeen: null, misses: 0, resumed: false, pausedMs: 0, pausedAt: null,
    });
    this._schedule(Math.min(5000, this.pollMs)); // first check soon so "Playing" shows quickly
  }

  /** True while any launched game is being waited for or played. */
  isTracking() {
    return this.sessions.size > 0;
  }

  /**
   * The exact program paths (full, lower-case) outside the game's folder that
   * count as this game running: a custom command's program as started, and
   * the path its process was seen running from. Empty when the game isn't
   * being waited for or played, or was launched another way.
   */
  programs(gameId) {
    const s = this.sessions.get(gameId);
    return s ? [...s.programs] : [];
  }

  /** The game was paused, or goes on: the time between doesn't count. */
  setPaused(gameId, paused) {
    const s = this.sessions.get(gameId);
    if (!s || !s.start || Boolean(s.pausedAt) === paused) return;
    const now = Date.now();
    s.pausedMemory = null;
    if (paused) {
      s.pausedAt = now;
    } else {
      s.pausedMs += now - s.pausedAt;
      s.pausedAt = null;
    }
    s.lastSeen = now; // it's there, and the time up to here has to be counted
    this.checkpoint();
    this.onUpdate({ id: gameId, ...this.stats(gameId) });
  }

  /** What became of a paused game's video memory: { before, after } in MB, or { kept: reason }. */
  setFreed(gameId, memory) {
    const s = this.sessions.get(gameId);
    if (!s || !s.pausedAt) return;
    s.pausedMemory = memory;
    this.onUpdate({ id: gameId, ...this.stats(gameId) });
  }

  /** The game is known to have ended (it was closed while paused): no need to wait for the next polls. */
  gone(gameId) {
    const s = this.sessions.get(gameId);
    if (!s || !s.start) return;
    this._finish(gameId, s);
    this.checkpoint();
  }

  /** Time paused in a session up to when the game was last seen. */
  _pausedMs(s) {
    return s.pausedMs + (s.pausedAt ? Math.max(0, s.lastSeen - s.pausedAt) : 0);
  }

  /** Names of games currently being played (for the tray tooltip). */
  playingIds() {
    return [...this.sessions].filter(([, s]) => s.start).map(([id]) => id);
  }

  /** Save active sessions so they survive the app closing. */
  checkpoint() {
    const active = {};
    for (const [gameId, s] of this.sessions) {
      if (s.start) active[gameId] = { dir: s.dir, programs: s.programs, pids: s.pids, launch: s.launch, start: s.start, lastSeen: s.lastSeen, pausedMs: this._pausedMs(s) };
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
      const processes = await listProcesses();
      const now = Date.now();
      if (processes) {
        const byPid = new Map(processes.map(p => [p.pid, p.path]));
        for (const [gameId, s] of [...this.sessions]) {
          const startedRunning = this._learnPids(s, byPid);
          const running = startedRunning || processes.some(p => p.path.startsWith(s.dir) || s.programs.includes(p.path));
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
              ? { id: gameId, outcome: 'short', session: s.briefRun, appWasClosed: false, launch: s.launch }
              : { id: gameId, outcome: 'not-started', session: null, appWasClosed: false, launch: s.launch });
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

  /**
   * Checks the processes a launch started: the first time one is seen, its real
   * path is remembered (and added to the programs that count). An id whose
   * process now has another path was reused by Windows and is dropped.
   * Returns true when one of them is running.
   */
  _learnPids(s, byPid) {
    let running = false;
    s.pids = s.pids.filter((entry) => {
      const current = byPid.get(entry.pid);
      if (!current) return entry.path === null; // not seen yet (or gone before the first look): keep waiting
      if (entry.path === null) {
        entry.path = current;
        if (!s.programs.includes(current)) s.programs.push(current);
      } else if (entry.path !== current) {
        return false;
      }
      running = true;
      return true;
    });
    return running;
  }

  _finish(gameId, s) {
    const duration = s.lastSeen - s.start - this._pausedMs(s);
    if (duration < this.minSessionMs && Date.now() - s.launchedAt < this.startTimeoutMs) {
      // Probably a launcher stub that handed off to another launcher (EA app,
      // Ubisoft Connect...) which hasn't started the game yet: keep waiting.
      s.briefRun = { start: s.start, end: s.lastSeen, durationMs: duration };
      s.start = null;
      s.lastSeen = null;
      s.misses = 0;
      s.pausedMs = 0;
      s.pausedAt = null;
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
      launch: s.launch,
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
module.exports.listProcesses = listProcesses;
