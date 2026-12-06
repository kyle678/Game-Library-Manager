// Custom launch commands and launch arguments.
//
// A game can be started by a program of the user's choosing (an emulator such
// as yuzu, Dolphin or RetroArch, or a launcher) with arguments, instead of one
// of its own executables; and its own exes or Steam can get arguments too.
//
// Security model:
// - Commands are stored and checked in the main process only; the window can
//   only save one through a dedicated IPC that runs validateCommand.
// - The program must be an existing .exe given by an absolute drive path.
//   .bat/.cmd are refused: Windows can only run them through cmd.exe, whose
//   own parsing of the command line (&, |, %VAR%, ^ ...) can't be made safe
//   for arbitrary arguments (the "BatBadBut" class of bugs), and Node refuses
//   to spawn them without a shell for that reason.
// - Arguments are split into argv with the Microsoft C runtime's rules
//   (parseArguments) and spawned with shell: false, so no shell ever sees them.
// - Placeholders ({folder}, {name}, {exe}) are substituted inside each argument
//   after splitting, so a game name with quotes, spaces or & stays one argument.

const fs = require('fs');
const path = require('path');

const MAX_PATH_CHARS = 1024;
const MAX_ARGS_CHARS = 8000;
const MAX_ARGC = 256;
// CreateProcess limit is 32767 characters, including the program.
const MAX_COMMAND_LINE = 32000;

const PLACEHOLDERS = Object.freeze([
  { key: 'folder', description: "the game's folder" },
  { key: 'name', description: "the game's name, as shown in the library" },
  { key: 'exe', description: "the game's own executable (the one it last launched with, or its main one)" },
]);
const PLACEHOLDER_RE = /\{(folder|name|exe)\}/gi;

// Control characters can't be typed into the fields and have no use in a
// command line; NUL would truncate it. Tab is allowed (it separates arguments).
const CONTROL_RE = /[\u0000-\u0008\u000a-\u001f\u007f]/;

/**
 * Splits an argument string into argv the way the Microsoft C runtime (2008
 * and later) does for a program's arguments, which is what almost every
 * Windows program uses:
 * - spaces and tabs separate arguments, except inside double quotes;
 * - 2n backslashes before a quote become n backslashes, and the quote opens
 *   or closes a quoted part; 2n+1 backslashes before a quote become n
 *   backslashes and a literal quote;
 * - backslashes not before a quote are literal (so C:\Games\ works);
 * - inside quotes, "" is a literal quote.
 * Throws when a quote is left open (Windows would quietly take the rest of the
 * line as one argument, which is rarely what was meant).
 */
function parseArguments(input) {
  const text = String(input || '');
  const argv = [];
  let current = '';
  let inArg = false;
  let inQuotes = false;
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '\\') {
      let n = 0;
      while (text[i] === '\\') { n++; i++; }
      if (text[i] === '"') {
        current += '\\'.repeat(Math.floor(n / 2));
        if (n % 2 === 1) {
          current += '"';
          i++;
        }
        // An even count leaves the quote for the next round, which toggles quoting.
      } else {
        current += '\\'.repeat(n);
      }
      inArg = true;
      continue;
    }
    if (c === '"') {
      if (inQuotes && text[i + 1] === '"') {
        current += '"';
        i += 2;
        continue;
      }
      inQuotes = !inQuotes;
      inArg = true;
      i++;
      continue;
    }
    if ((c === ' ' || c === '\t') && !inQuotes) {
      if (inArg) argv.push(current);
      current = '';
      inArg = false;
      i++;
      continue;
    }
    current += c;
    inArg = true;
    i++;
  }
  if (inQuotes) throw new Error('A double quote in the arguments is not closed');
  if (inArg) argv.push(current);
  return argv;
}

/**
 * Quotes one argument so that parseArguments (and the program) reads it back
 * unchanged. Same rules as Node/libuv use when it spawns a program, so the
 * preview shows the command line that is really run.
 */
function quoteArgument(arg) {
  const s = String(arg);
  if (s === '') return '""';
  if (!/[ \t"]/.test(s)) return s;
  let out = '"';
  let backslashes = 0;
  for (const c of s) {
    if (c === '\\') {
      backslashes++;
      continue;
    }
    if (c === '"') {
      out += '\\'.repeat(backslashes * 2 + 1) + '"';
    } else {
      out += '\\'.repeat(backslashes) + c;
    }
    backslashes = 0;
  }
  out += '\\'.repeat(backslashes * 2) + '"';
  return out;
}

function commandLine(program, argv) {
  return [quoteArgument(program), ...argv.map(quoteArgument)].join(' ');
}

/** Replaces placeholders in one argument. vars: { folder, name, exe }; an empty one used is an error. */
function substitute(text, vars) {
  return String(text).replace(PLACEHOLDER_RE, (match, key) => {
    const value = vars[key.toLowerCase()];
    if (typeof value !== 'string' || value === '') {
      throw new Error(key.toLowerCase() === 'exe'
        ? 'The command uses {exe}, but this game has no executable of its own'
        : `The command uses ${match}, which has no value for this game`);
    }
    return value.replace(/\u0000/g, '');
  });
}

/** Arguments text -> argv with placeholders filled in. Throws with a message for the user. */
function expandArguments(args, vars) {
  if (typeof args !== 'string') throw new Error('Arguments must be text');
  if (args.length > MAX_ARGS_CHARS) throw new Error(`Arguments are too long (over ${MAX_ARGS_CHARS} characters)`);
  if (CONTROL_RE.test(args)) throw new Error('Arguments can\'t contain line breaks or control characters');
  const argv = parseArguments(args);
  if (argv.length > MAX_ARGC) throw new Error(`Too many arguments (over ${MAX_ARGC})`);
  return argv.map(a => substitute(a, vars));
}

/** A plain absolute path on a drive (C:\...). UNC, device and relative paths are refused. */
function isDrivePath(p) {
  return typeof p === 'string' && /^[A-Za-z]:\\/.test(p);
}

/** Trims a path the user typed or pasted, including surrounding quotes. */
function cleanPathText(input) {
  if (typeof input !== 'string') return '';
  let p = input.trim();
  if (p.length >= 2 && p.startsWith('"') && p.endsWith('"')) p = p.slice(1, -1).trim();
  return p;
}

/**
 * The program of a command: an existing .exe, by absolute drive path.
 * Returns the normalized path or throws with a message for the user.
 */
function checkProgram(input) {
  const p = cleanPathText(input);
  if (!p) throw new Error('Choose a program');
  if (p.length > MAX_PATH_CHARS || CONTROL_RE.test(p)) throw new Error('That program path is not valid');
  const normalized = path.win32.normalize(p);
  if (!isDrivePath(normalized) || path.win32.normalize(normalized) !== normalized) {
    throw new Error('The program needs a full path, such as C:\\Emulators\\yuzu\\yuzu.exe');
  }
  const ext = path.win32.extname(normalized).toLowerCase();
  if (ext === '.bat' || ext === '.cmd') {
    throw new Error('Batch files (.bat, .cmd) can\'t be used: Windows runs them through cmd.exe, which can\'t be given arguments safely. Use the program they start instead.');
  }
  if (ext !== '.exe') throw new Error('The program must be an .exe file');
  let stat;
  try {
    stat = fs.statSync(normalized);
  } catch {
    throw new Error(`Program not found: ${normalized}`);
  }
  if (!stat.isFile()) throw new Error(`Not a file: ${normalized}`);
  return normalized;
}

/**
 * The "Start in" folder text as stored: '' (the program's folder) or a path,
 * which may use placeholders. Checks its shape only; see resolveStartIn.
 */
function cleanStartIn(input) {
  const p = cleanPathText(input);
  if (!p) return '';
  if (p.length > MAX_PATH_CHARS || CONTROL_RE.test(p)) throw new Error('That "Start in" folder is not valid');
  if (!isDrivePath(p) && !/^\{(folder|exe)\}/i.test(p)) {
    throw new Error('"Start in" needs a full path, such as C:\\Emulators\\yuzu, or {folder}');
  }
  return p;
}

/** The folder a command starts in, with placeholders filled in; must exist. */
function resolveStartIn(startIn, program, vars) {
  if (!startIn) return path.win32.dirname(program);
  let dir = substitute(startIn, vars);
  // {exe} in "Start in" means the exe's folder.
  if (/^\{exe\}/i.test(startIn) && dir.toLowerCase().endsWith('.exe')) dir = path.win32.dirname(dir);
  dir = path.win32.normalize(dir);
  if (!isDrivePath(dir)) throw new Error('"Start in" needs a full path');
  let stat;
  try {
    stat = fs.statSync(dir);
  } catch {
    throw new Error(`"Start in" folder not found: ${dir}`);
  }
  if (!stat.isDirectory()) throw new Error(`"Start in" is not a folder: ${dir}`);
  return dir;
}

/**
 * A command as stored: { program, args, startIn }, checked. Throws with a
 * message for the user. The program must exist now.
 */
function validateCommand(input) {
  if (!input || typeof input !== 'object') throw new Error('No command given');
  const program = checkProgram(input.program);
  const args = typeof input.args === 'string' ? input.args.trim() : '';
  // Checks quoting, length and characters; placeholders are filled in at launch.
  expandArguments(args, { folder: 'x', name: 'x', exe: 'x' });
  const startIn = cleanStartIn(input.startIn);
  return { program, args, startIn };
}

/**
 * Everything needed to start a command for a game: { program, argv, cwd, commandLine }.
 * vars: { folder, name, exe }. Throws with a message for the user.
 */
function resolveCommand(command, vars) {
  const program = checkProgram(command.program);
  const argv = expandArguments(command.args || '', vars);
  const cwd = resolveStartIn(command.startIn || '', program, vars);
  const line = commandLine(program, argv);
  if (line.length > MAX_COMMAND_LINE) throw new Error('The command line is too long for Windows');
  return { program, argv, cwd, commandLine: line };
}

/** Arguments for a game's own exe or Steam, as stored: trimmed text, checked. Throws with a message for the user. */
function validateArgumentsText(input) {
  const args = typeof input === 'string' ? input.trim() : '';
  expandArguments(args, { folder: 'x', name: 'x', exe: 'x' });
  return args;
}

module.exports = {
  PLACEHOLDERS,
  MAX_PATH_CHARS,
  parseArguments,
  quoteArgument,
  commandLine,
  substitute,
  expandArguments,
  checkProgram,
  cleanStartIn,
  resolveStartIn,
  validateCommand,
  resolveCommand,
  validateArgumentsText,
};
