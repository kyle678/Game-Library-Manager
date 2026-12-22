/**
 * Builds the overlay helper (overlay-helper.cs) with the .NET Framework's compiler, once per
 * version of its source, and runs it. The source is copied out first because the compiler
 * can't read from inside the app's asar archive.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');

const SOURCE = path.join(__dirname, 'overlay-helper.cs');
const REFERENCES = ['PresentationFramework.dll', 'PresentationCore.dll', 'WindowsBase.dll', 'System.Xaml.dll'];

let building = null;

function build(dir) {
  if (!building) building = compile(dir).catch((err) => { building = null; throw err; });
  return building;
}

async function compile(dir) {
  const source = fs.readFileSync(SOURCE, 'utf8');
  const version = crypto.createHash('sha1').update(source).digest('hex').slice(0, 10);
  const exe = path.join(dir, `glm-overlay-${version}.exe`);
  if (fs.existsSync(exe)) return exe;

  const framework = path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319');
  const csc = path.join(framework, 'csc.exe');
  if (!fs.existsSync(csc)) throw new Error('The .NET Framework C# compiler (csc.exe) was not found');
  // Old builds are no longer needed (one may still be running, so ignore failures).
  for (const name of fs.readdirSync(dir)) {
    if (/^glm-overlay-.*\.(exe|cs|tmp)$/i.test(name)) {
      try { fs.unlinkSync(path.join(dir, name)); } catch { /* in use */ }
    }
  }
  const cs = path.join(dir, `glm-overlay-${version}.cs`);
  const tmp = `${exe}.${process.pid}.tmp`;
  fs.writeFileSync(cs, `\ufeff${source}`); // the BOM tells the compiler it's UTF-8
  try {
    await new Promise((resolve, reject) => {
      const args = ['/nologo', '/target:winexe', '/platform:x64', '/optimize+', `/lib:${path.join(framework, 'WPF')}`,
        ...REFERENCES.map(r => `/reference:${r}`), `/out:${tmp}`, cs];
      execFile(csc, args, { windowsHide: true, timeout: 120000 }, (err, stdout) => {
        if (!err) { resolve(); return; }
        const detail = String(stdout || '').split(/\r?\n/).filter(l => /error/i.test(l)).join(' ');
        reject(new Error(`Could not build the overlay helper: ${detail || err.message}`));
      });
    });
    fs.renameSync(tmp, exe);
  } finally {
    for (const file of [cs, tmp]) {
      try { fs.unlinkSync(file); } catch { /* already gone */ }
    }
  }
  return exe;
}

/** Runs a short command (prepare) and waits for it. */
function once(exe, args) {
  return new Promise((resolve, reject) => {
    execFile(exe, args, { windowsHide: true, timeout: 5000 }, err => (err ? reject(err) : resolve()));
  });
}

/** Starts a long one (run, restore). onLine gets each line it writes. */
function start(exe, args, onLine, onExit) {
  const child = spawn(exe, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  let buffered = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffered += chunk;
    const lines = buffered.split(/\r?\n/);
    buffered = lines.pop();
    lines.forEach(onLine);
  });
  child.stdin.on('error', () => { /* it exited */ });
  child.on('error', onExit);
  child.on('exit', () => onExit(null));
  return child;
}

module.exports = { build, once, start };
