/**
 * Whether a game comes with anti-cheat software, which can take a frozen game for tampering.
 * Told by the names of the files in its folder, and by Steam's own list for Valve's (VAC),
 * which has no files of its own.
 */
const fsp = require('fs').promises;
const path = require('path');
const { readAppInfo } = require('./steam-appinfo');

const DEPTH = 5; // Unreal games keep it in <game>/<project>/Binaries/Win64/
const MOST_FOLDERS = 3000;

// The start of a file or folder name.
const SIGNS = [
  [/^(easyanticheat|eac_|eaclauncher|start_protected_game)/i, 'Easy Anti-Cheat'],
  [/^(battleye|beclient|beservice)/i, 'BattlEye'],
  [/^(eaanticheat|eaac\b)/i, 'EA Anticheat'],
  [/^(pnkbstr|punkbuster|pbsvc|pbcl\.)/i, 'PunkBuster'],
  [/^(gameguard|gamemon|npggnt|npgamedll)/i, 'nProtect GameGuard'],
  [/^(xigncode|x3\.xem)/i, 'XIGNCODE3'],
  [/^(anticheatexpert|ace-(base|guard|drv|service|setup))/i, 'Anti-Cheat Expert'],
  [/^(mhyprot|hoyokprotect)/i, 'HoYoverse anti-cheat'],
  [/^(randgrid\.sys)/i, 'Ricochet'],
  [/^(valorant|leagueclient|league of legends)/i, 'Riot Vanguard'],
  [/^(faceit)/i, 'FACEIT'],
  [/^(anti-?cheat)/i, 'anti-cheat'],
  // Battle.net's games keep it inside the program itself.
  [/^(overwatch|diablo iv|wow|blackops4|blackopscoldwar|modernwarfare|cod)\.exe$/i, 'anti-cheat'],
];

function signOf(name) {
  const found = SIGNS.find(([pattern]) => pattern.test(name));
  return found ? found[1] : null;
}

/** The name of the anti-cheat in a game's folder, or null. */
async function inFolder(dir) {
  let level = [dir];
  let read = 0;
  for (let depth = 0; depth <= DEPTH && level.length > 0; depth++) {
    const next = [];
    for (const folder of level) {
      if (++read > MOST_FOLDERS) return null;
      const entries = await fsp.readdir(folder, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        const sign = signOf(entry.name);
        if (sign) return sign;
        if (entry.isDirectory()) next.push(path.join(folder, entry.name));
      }
    }
    level = next;
  }
  return null;
}

/** For a game in steamapps/common/: whether Steam's list says it uses VAC (category 8). */
async function hasVac(dir, appid) {
  const library = path.resolve(dir, '..', '..', '..');
  // The game's manifest says where Steam itself is, which can be on another drive.
  const manifest = await fsp.readFile(path.join(library, 'steamapps', `appmanifest_${appid}.acf`), 'utf8').catch(() => '');
  const launcher = /"LauncherPath"\s+"([^"]+)"/i.exec(manifest);
  for (const steam of [launcher && path.dirname(launcher[1].replace(/\\\\/g, '\\')), library].filter(Boolean)) {
    try {
      const apps = await readAppInfo(path.join(steam, 'appcache'), [appid]);
      const common = apps && apps.get(String(appid));
      if (common) return Boolean(common.category && Number(common.category.category_8));
    } catch (err) {
      console.warn('Could not read Steam\'s app details:', err.message);
    }
  }
  return false;
}

/** The anti-cheat a game uses, as text for people, or null when none was found. */
async function antiCheatOf(game) {
  const found = await inFolder(game.path);
  if (found) return found;
  return game.appid && await hasVac(game.path, game.appid) ? 'Valve Anti-Cheat' : null;
}

module.exports = { antiCheatOf, signOf };
