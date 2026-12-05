// ===================================
// Performance Mode: the Windows commands it runs.
//
// powercfg reads and switches power plans; taskkill asks programs to close.
// Everything goes through the child_process module object (cp.execFile, not a
// destructured copy) so tests can replace those functions and never touch the
// real power plan.
//
// Never creates, changes or deletes a power plan: it only switches between the
// plans Windows already has.
// ===================================
const cp = require('child_process');

const ULTIMATE = 'e9a42b02-d5df-448d-aa00-03f14749eb61';
const HIGH = '8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c';
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// powercfg lines look like "Power Scheme GUID: <guid>  (Name) *" in English;
// the words around the GUID are translated, the GUID and brackets are not.
const SCHEME_LINE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s*(?:\((.*)\))?\s*(\*)?\s*$/i;
const TIMEOUT_MS = 8000;

function run(file, args) {
  return new Promise((resolve, reject) => {
    cp.execFile(file, args, { windowsHide: true, timeout: TIMEOUT_MS }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = String(stdout || '');
        err.stderr = String(stderr || '');
        reject(err);
      } else {
        resolve(String(stdout || ''));
      }
    });
  });
}

function parseLine(line) {
  const m = SCHEME_LINE.exec(line.trim());
  if (!m) return null;
  return { guid: m[1].toLowerCase(), name: (m[2] || '').trim() || m[1].toLowerCase(), active: Boolean(m[3]) };
}

/** The power plans Windows has: [{ guid, name, active }]. */
async function list() {
  const out = await run('powercfg', ['/list']);
  const plans = [];
  for (const line of out.split(/\r?\n/)) {
    const plan = parseLine(line);
    if (plan && !plans.some(p => p.guid === plan.guid)) plans.push(plan);
  }
  return plans;
}

/** The active plan: { guid, name }. */
async function getActive() {
  const out = await run('powercfg', ['/getactivescheme']);
  for (const line of out.split(/\r?\n/)) {
    const plan = parseLine(line);
    if (plan) return { guid: plan.guid, name: plan.name };
  }
  throw new Error('Could not read the active power plan');
}

function checkGuid(guid) {
  if (typeof guid !== 'string' || !GUID.test(guid)) throw new Error('Not a power plan id');
  return guid.toLowerCase();
}

/** getActive, waiting for it: for turning off, when the app may be quitting. */
function getActiveSync() {
  const out = String(cp.execFileSync('powercfg', ['/getactivescheme'], { windowsHide: true, timeout: TIMEOUT_MS }) || '');
  for (const line of out.split(/\r?\n/)) {
    const plan = parseLine(line);
    if (plan) return { guid: plan.guid, name: plan.name };
  }
  throw new Error('Could not read the active power plan');
}

/** Make `guid` the active plan. */
async function setActive(guid) {
  await run('powercfg', ['/setactive', checkGuid(guid)]);
}

/** setActive, waiting for it. */
function setActiveSync(guid) {
  cp.execFileSync('powercfg', ['/setactive', checkGuid(guid)], { windowsHide: true, timeout: TIMEOUT_MS, stdio: 'ignore' });
}

/** The plan to switch to: the chosen one if it still exists, else Ultimate, else High Performance. */
function pickTarget(plans, choice) {
  if (choice && choice !== 'auto') return plans.find(p => p.guid === choice) || null;
  return plans.find(p => p.guid === ULTIMATE) || plans.find(p => p.guid === HIGH) || null;
}

/**
 * Ask a program to close, the way clicking its X does (taskkill without /F).
 * Resolves to true if Windows sent the request, false if it wasn't running or
 * can't be closed that way. `exe` must already be checked by the caller.
 */
async function closeProgram(exe) {
  try {
    await run('taskkill', ['/IM', exe]);
    return true;
  } catch {
    return false;
  }
}

module.exports = { ULTIMATE, HIGH, list, getActive, getActiveSync, setActive, setActiveSync, pickTarget, closeProgram, parseLine };
