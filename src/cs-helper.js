/**
 * Builds a small C# helper with the .NET Framework's compiler, once per version of its source.
 * The source is copied out first: the compiler can't read from inside the app's asar archive.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

/** source: the .cs file. name: the exe's name, such as glm-store-window. Resolves to the exe's path. */
async function buildCsHelper(dir, source, name) {
  const code = fs.readFileSync(source, 'utf8');
  const version = crypto.createHash('sha1').update(code).digest('hex').slice(0, 10);
  const exe = path.join(dir, `${name}-${version}.exe`);
  if (fs.existsSync(exe)) return exe;
  const csc = path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  if (!fs.existsSync(csc)) throw new Error('The .NET Framework C# compiler (csc.exe) was not found');
  fs.mkdirSync(dir, { recursive: true });
  for (const old of fs.readdirSync(dir)) {
    if (old.startsWith(`${name}-`) && /\.(exe|cs|tmp)$/i.test(old)) try { fs.unlinkSync(path.join(dir, old)); } catch { /* in use */ }
  }
  const cs = path.join(dir, `${name}-${version}.cs`);
  const tmp = `${exe}.${process.pid}.tmp`;
  fs.writeFileSync(cs, `\ufeff${code}`); // the BOM tells the compiler it's UTF-8
  try {
    await new Promise((resolve, reject) => {
      execFile(csc, ['/nologo', '/target:winexe', '/platform:x64', '/optimize+', `/out:${tmp}`, cs], { windowsHide: true, timeout: 60000 },
        (err, stdout) => (err ? reject(new Error(`Could not build ${name}: ${String(stdout).trim() || err.message}`)) : resolve()));
    });
    fs.renameSync(tmp, exe);
  } finally {
    for (const file of [cs, tmp]) try { fs.unlinkSync(file); } catch { /* already gone */ }
  }
  return exe;
}

module.exports = { buildCsHelper };
