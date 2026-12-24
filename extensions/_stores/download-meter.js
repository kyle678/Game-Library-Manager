/**
 * Following a download made by a store's own app. The stores write no running figure
 * anywhere, but they do log when a download starts, stops and ends, and how much it will
 * write to disk; and Windows counts what a program has written. Together: how far it is.
 *
 * An estimate: the count includes the little a store writes for itself (a percent or two),
 * so it stops at 99% until the log says the download is done.
 */
const fs = require('fs');
const { spawn, execFile } = require('child_process');

const fsp = fs.promises;
const FIRST_READ = 4 * 1024 * 1024; // of a log that is already there
const IDLE_MS = 10000;

const runningSeen = new Map(); // program -> { at, answer }

/** Is a program ('steam.exe') running? Looked up at most every ten seconds. */
function isRunning(program) {
  const seen = runningSeen.get(program);
  if (seen && Date.now() - seen.at < IDLE_MS) return seen.answer;
  const answer = new Promise((resolve) => {
    execFile('tasklist.exe', ['/FI', `IMAGENAME eq ${program}`, '/NH', '/FO', 'CSV'], { windowsHide: true, timeout: 5000 }, (err, stdout) => resolve(Boolean(err) || stdout.toLowerCase().includes(program.toLowerCase())));
  });
  runningSeen.set(program, { at: Date.now(), answer });
  return answer;
}

/** A download as it was last heard of: nothing downloads while the store's app isn't running. */
async function asItStands(progress, program, running = isRunning) {
  if (!progress || !['downloading', 'queued'].includes(progress.state) || await running(program)) return progress;
  return { ...progress, state: 'paused' };
}

/** Gives the lines added to a log since the last time, also when it is replaced by a new one. */
class LogTail {
  constructor() {
    this.file = null;
    this.offset = 0;
    this.rest = Buffer.alloc(0);
  }

  async lines(file) {
    const handle = await fsp.open(file, 'r').catch(() => null);
    if (!handle) return [];
    try {
      const { size } = await handle.stat();
      if (file !== this.file || size < this.offset) {
        this.offset = file !== this.file ? Math.max(0, size - FIRST_READ) : 0;
        this.file = file;
        this.rest = Buffer.alloc(0);
      }
      const buf = Buffer.alloc(Math.min(size - this.offset, FIRST_READ));
      const { bytesRead } = await handle.read(buf, 0, buf.length, this.offset);
      this.offset += bytesRead;
      const data = Buffer.concat([this.rest, buf.subarray(0, bytesRead)]);
      const end = data.lastIndexOf(10) + 1; // an unfinished last line waits for the next time
      this.rest = data.subarray(end);
      return data.toString('utf8', 0, end).split(/\r?\n/).filter(Boolean);
    } finally {
      await handle.close();
    }
  }
}

/** What a program has written since it started, in bytes. Runs only while it is being asked. */
class WriteMeter {
  constructor(program) {
    this.program = program; // 'steam.exe'
    this.child = null;
    this.value = null;
    this.idle = null;
  }

  /** The latest count, or null when it isn't known (yet). */
  written() {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.stop(), IDLE_MS);
    if (!this.child) this._start();
    return this.value;
  }

  _start() {
    // Ends with the app, whatever happens to it.
    const script = `while (Get-Process -Id ${process.pid} -ErrorAction SilentlyContinue) {
      $sum = (Get-CimInstance Win32_Process -Filter "Name='${this.program}'" -Property WriteTransferCount | Measure-Object WriteTransferCount -Sum).Sum
      [Console]::Out.WriteLine([string][uint64]$sum); Start-Sleep -Milliseconds 1000 }`;
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    this.child = child;
    child.stdout.on('data', (chunk) => {
      const last = String(chunk).trim().split(/\s+/).pop();
      if (this.child === child && /^\d+$/.test(last)) this.value = Number(last);
    });
    const gone = () => { if (this.child === child) { this.child = null; this.value = null; } };
    child.on('error', gone);
    child.on('exit', gone);
  }

  stop() {
    clearTimeout(this.idle);
    if (this.child) this.child.kill();
    this.child = null;
    this.value = null;
  }
}

/**
 * Downloads by the store's id for the game: note() what the log says, ask with progress().
 * A change is { state, done?, total?, size? }: total is what the download writes to disk in
 * all, size what comes over the network (packed, so less).
 */
class Downloads {
  constructor(meter) {
    this.meter = meter;
    this.games = new Map(); // ref -> { state, done, total, at }
    this.seen = new Map(); // ref -> the count when last asked
  }

  note(ref, at, change) {
    this.games.set(ref, { done: 0, total: null, size: null, ...this.games.get(ref), ...change, at });
  }

  /**
   * What is known of a download noted since then: { state, done, total }, or null. In bytes
   * downloaded, as the stores show it, when its size is known.
   */
  progress(ref, since) {
    const now = this.meter.written();
    const before = this.seen.get(ref);
    if (now !== null) this.seen.set(ref, now);
    const game = this.games.get(ref);
    if (!game || game.at < since) return null;
    const counted = now !== null && before !== undefined;
    if (game.state === 'downloading') {
      if (counted && now > before) game.done += now - before;
      if (counted) game.known = true;
    }
    const known = game.total && (game.known || game.done > 0);
    const total = game.size || game.total;
    return { state: game.state, done: known ? Math.round(Math.min(game.done / game.total, 0.99) * total) : null, total };
  }

  /**
   * The same for a download that began before the app followed it. How much was written before
   * isn't known, so there's no figure until the log gives a new one.
   */
  earlier(ref, since) {
    const game = this.games.get(ref);
    if (!game) return null;
    if (game.at >= since && game.done > 0) return this.progress(ref, since);
    return { state: game.state, done: null, total: game.size || game.total };
  }

  /** The games being installed or updated, as far as the log tells. */
  going() {
    return [...this.games].filter(([, g]) => !['installed', 'cancelled'].includes(g.state)).map(([ref]) => ref);
  }

  /** Is anything coming in right now? */
  busy() {
    return [...this.games.values()].some(g => g.state === 'downloading' || g.state === 'queued');
  }

  stop() {
    this.meter.stop();
  }
}

module.exports = { LogTail, WriteMeter, Downloads, asItStands };
