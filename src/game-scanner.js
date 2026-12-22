const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { loadSteamGenres } = require('./steam-appinfo');

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp']);

// Executables that are never the game itself (installers, crash handlers, runtimes...)
const EXCLUDED_EXE_PATTERNS = [
  /unins/, /setup/, /^install/, /installer/, /redist/, /vcredist/, /dxweb/, /directx/,
  /dotnetfx/, /prereq/, /crash(handler|report|pad|sender|dump|_?reporter)/, /bugsplat/,
  /createdump/, /bugreport/, /errorreport/, /uxrender/,
  /easyanticheat/, /battleye/, /cefprocess/, /webhelper/,
];

// Directories that only contain runtimes / third-party tooling
const SKIPPED_DIR_PATTERNS = [
  /redist/, /directx/, /dotnet/, /easyanticheat/, /battleye/, /__installer/,
  /^engine$/, /^support$/, /^prereq/,
];

// Directories whose pictures belong to something else: a soundtrack's album art isn't the game's cover
const SKIPPED_ART_DIR_PATTERNS = [
  /sound[ _-]?tracks?/, /(^|[^a-z])(ost|music)([^a-z]|$)/, /^bonus/,
];

// Launchers that should be preferred over the binaries they start
// (e.g. Riot games must be started through their client, not the game exe).
const PREFERRED_EXES = new Set(['leagueclient', 'riotclientservices']);

const DEFAULT_STEAM_ROOTS = [
  'C:\\Program Files (x86)\\Steam',
  'C:\\Program Files\\Steam',
];

const EXE_SEARCH_DEPTH = 3;
const COVER_SEARCH_DEPTH = 2;
const MAX_EXECUTABLES = 25;

function normalize(str) {
  return String(str || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

async function readDirSafe(dirPath) {
  try {
    return await fsp.readdir(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function exists(p) {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Minimal parser for the top-level key/value pairs of a Steam .acf/.vdf file.
 * Only the first occurrence of each key is kept, which is the AppState-level one.
 */
function parseVdfFlat(text) {
  const result = {};
  const re = /"([^"\\]*(?:\\.[^"\\]*)*)"\s+"([^"\\]*(?:\\.[^"\\]*)*)"/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const key = m[1].toLowerCase();
    if (!(key in result)) {
      result[key] = m[2].replace(/\\(.)/g, '$1');
    }
  }
  return result;
}

class GameScanner {
  constructor(gamesDir) {
    this.gamesDir = gamesDir;
    this.steamManifests = new Map(); // lowercase installdir -> manifest info
    this.steamCacheDirs = []; // existing appcache/librarycache directories
    this.steamGenres = new Map(); // appid -> genre names
  }

  async scan() {
    await this._loadSteamManifests();

    const entries = await readDirSafe(this.gamesDir);
    const dirs = entries.filter(e => e.isDirectory());
    const games = [];

    for (const dir of dirs) {
      try {
        const game = await this._analyzeGame(dir.name);
        if (game) games.push(game);
      } catch (err) {
        console.error(`Error analyzing ${dir.name}:`, err);
      }
    }

    return games;
  }

  // ---------------------------------------------------------------
  // Steam library support
  // ---------------------------------------------------------------

  async _loadSteamManifests() {
    // A Steam library's games live in <library>/steamapps/common/<installdir>,
    // with their manifests in <library>/steamapps/appmanifest_<appid>.acf
    const steamappsDir = path.dirname(this.gamesDir);
    if (path.basename(this.gamesDir).toLowerCase() !== 'common' ||
        path.basename(steamappsDir).toLowerCase() !== 'steamapps') {
      return;
    }

    const steamRoots = new Set([path.dirname(steamappsDir)]);
    const entries = await readDirSafe(steamappsDir);

    for (const entry of entries) {
      if (!entry.isFile() || !/^appmanifest_\d+\.acf$/i.test(entry.name)) continue;
      try {
        const text = await fsp.readFile(path.join(steamappsDir, entry.name), 'utf8');
        const data = parseVdfFlat(text);
        if (!data.appid || !data.installdir) continue;

        this.steamManifests.set(data.installdir.toLowerCase(), {
          appid: data.appid,
          name: data.name || data.installdir,
          sizeOnDisk: Number(data.sizeondisk) || 0,
          lastPlayed: Number(data.lastplayed) || 0,
        });

        if (data.launcherpath) steamRoots.add(path.dirname(data.launcherpath));
      } catch (err) {
        console.error(`Error reading Steam manifest ${entry.name}:`, err);
      }
    }

    if (this.steamManifests.size === 0) return;

    for (const root of [...steamRoots, ...DEFAULT_STEAM_ROOTS]) {
      const cacheDir = path.join(root, 'appcache', 'librarycache');
      const already = this.steamCacheDirs.some(d => d.toLowerCase() === cacheDir.toLowerCase());
      if (!already && await exists(cacheDir)) {
        this.steamCacheDirs.push(cacheDir);
      }
    }

    // Genres come from the Steam client's appinfo cache, next to librarycache.
    const appIds = [...this.steamManifests.values()].map(m => m.appid);
    for (const cacheDir of this.steamCacheDirs) {
      const appinfo = path.join(path.dirname(cacheDir), 'appinfo.vdf');
      const genres = await loadSteamGenres(appinfo, appIds);
      if (genres.size > 0) {
        this.steamGenres = genres;
        break;
      }
    }
  }

  /**
   * Find Steam's cached library artwork for an app.
   * Newer clients store it as librarycache/<appid>/[<hash>/]library_600x900.jpg,
   * older clients as librarycache/<appid>_library_600x900.jpg.
   */
  async _findSteamArt(appid) {
    for (const cacheDir of this.steamCacheDirs) {
      const files = await this._listFiles(path.join(cacheDir, String(appid)), 2);

      const pick = async (names) => {
        for (const name of names) {
          const matches = files.filter(f => path.basename(f).toLowerCase() === name);
          if (matches.length === 1) return matches[0];
          if (matches.length > 1) return this._newest(matches);
          const flat = path.join(cacheDir, `${appid}_${name}`);
          if (await exists(flat)) return flat;
        }
        return null;
      };

      // Portrait art: newer clients name it library_capsule.jpg
      const cover = await pick(['library_600x900_2x.jpg', 'library_600x900.jpg', 'library_capsule.jpg']);
      const hero = await pick(['library_hero.jpg']);
      const header = await pick(['library_header.jpg', 'header.jpg']);

      if (cover || hero || header) {
        return {
          coverImage: cover || header || hero,
          heroImage: hero || header || cover,
        };
      }
    }
    return null;
  }

  async _newest(files) {
    let best = files[0];
    let bestTime = -1;
    for (const f of files) {
      try {
        const { mtimeMs } = await fsp.stat(f);
        if (mtimeMs > bestTime) {
          bestTime = mtimeMs;
          best = f;
        }
      } catch {
        // ignore unreadable files
      }
    }
    return best;
  }

  async _listFiles(dirPath, maxDepth, depth = 0, out = []) {
    const entries = await readDirSafe(dirPath);
    for (const entry of entries) {
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        if (depth < maxDepth) await this._listFiles(full, maxDepth, depth + 1, out);
      } else if (entry.isFile()) {
        out.push(full);
      }
    }
    return out;
  }

  // ---------------------------------------------------------------
  // Per-game analysis
  // ---------------------------------------------------------------

  async _analyzeGame(folderName) {
    const dirPath = path.join(this.gamesDir, folderName);
    const steam = this.steamManifests.get(folderName.toLowerCase()) || null;
    const name = steam ? steam.name : folderName;

    const executables = await this._findExecutables(dirPath, [folderName, name]);

    // Non-Steam folders need something to launch. Steam games are launched
    // through Steam, so they are kept even if no executable is found.
    if (!steam && executables.length === 0) return null;

    let art = steam ? await this._findSteamArt(steam.appid) : null;
    if (!art) {
      const local = await this._findCoverImage(dirPath);
      if (local) art = { coverImage: local, heroImage: local };
    }

    const uninstallerPath = steam ? null : await this._findUninstaller(dirPath);

    return {
      id: dirPath,
      name,
      folderName,
      path: dirPath,
      source: steam ? 'steam' : 'folder',
      appid: steam ? steam.appid : null,
      executables,
      coverImage: art ? art.coverImage : null,
      heroImage: art ? art.heroImage : null,
      folderSize: steam && steam.sizeOnDisk > 0 ? steam.sizeOnDisk : null,
      lastPlayed: steam && steam.lastPlayed > 0 ? steam.lastPlayed * 1000 : null,
      genres: steam ? this.steamGenres.get(String(steam.appid)) || [] : [],
      hasUninstaller: Boolean(steam) || uninstallerPath !== null,
      uninstallerPath,
    };
  }

  _isExcludedExe(fileName) {
    const lower = fileName.toLowerCase();
    return EXCLUDED_EXE_PATTERNS.some(re => re.test(lower));
  }

  _isSkippedDir(dirName) {
    const lower = dirName.toLowerCase();
    return SKIPPED_DIR_PATTERNS.some(re => re.test(lower));
  }

  async _findExecutables(dirPath, names) {
    const found = [];

    const walk = async (current, depth) => {
      const entries = await readDirSafe(current);
      const subdirs = [];
      for (const entry of entries) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) {
          if (depth < EXE_SEARCH_DEPTH && !this._isSkippedDir(entry.name)) subdirs.push(full);
        } else if (entry.isFile() && path.extname(entry.name).toLowerCase() === '.exe') {
          if (!this._isExcludedExe(entry.name)) found.push(full);
        }
      }
      for (const sub of subdirs) {
        if (found.length >= MAX_EXECUTABLES) return;
        await walk(sub, depth + 1);
      }
    };

    await walk(dirPath, 0);

    const scored = found.map(exe => ({ exe, score: this._scoreExecutable(exe, dirPath, names) }));
    scored.sort((a, b) => b.score - a.score || a.exe.localeCompare(b.exe));
    return scored.map(s => s.exe);
  }

  _scoreExecutable(exePath, gameDir, names) {
    const base = normalize(path.basename(exePath, path.extname(exePath)));
    const depth = path.relative(gameDir, exePath).split(path.sep).length - 1;
    let score = -depth * 15;

    if (PREFERRED_EXES.has(base)) score += 150;

    let match = 0;
    for (const n of names) {
      const target = normalize(n);
      if (!target || !base) continue;
      if (base === target) match = Math.max(match, 100);
      else if (base.length >= 3 && (target.includes(base) || base.includes(target))) match = Math.max(match, 60);
      else if (base.slice(0, 4) === target.slice(0, 4)) match = Math.max(match, 20);
    }
    score += match;

    if (/server/.test(base)) score -= 40;
    if (/(config|settings|editor|benchmark|tool)/.test(base)) score -= 25;
    if (/(smapi|modding)/.test(base)) score -= 20;
    if (/launcher/.test(base)) score -= 10;
    if (/ux$/.test(base)) score -= 15;

    return score;
  }

  /**
   * Fallback for non-Steam games: only accept images that are clearly cover art,
   * so random textures, icons and splash screens are never used.
   */
  async _findCoverImage(dirPath) {
    const keywords = [
      ['library_600x900', 60], ['cover', 50], ['boxart', 45], ['box_art', 45],
      ['keyart', 40], ['key_art', 40], ['capsule', 35], ['poster', 30],
    ];
    const rejects = /(icon|session|save|thumb|@2x|~ipad|~iphone|^default|achievement|avatar)/;

    let best = null;
    let bestScore = 0;

    const walk = async (current, depth) => {
      const entries = await readDirSafe(current);
      for (const entry of entries) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) {
          const skipped = this._isSkippedDir(entry.name) || SKIPPED_ART_DIR_PATTERNS.some(p => p.test(entry.name.toLowerCase()));
          if (depth < COVER_SEARCH_DEPTH && !skipped) await walk(full, depth + 1);
          continue;
        }
        if (!entry.isFile()) continue;
        const lower = entry.name.toLowerCase();
        if (!IMAGE_EXTS.has(path.extname(lower)) || rejects.test(lower)) continue;

        let score = 0;
        for (const [kw, pts] of keywords) {
          if (lower.includes(kw)) score = Math.max(score, pts);
        }
        if (lower === 'folder.jpg' || lower === 'folder.png') score = Math.max(score, 10);
        if (score === 0) continue;
        score -= depth * 5;

        if (score > bestScore) {
          bestScore = score;
          best = full;
        }
      }
    };

    await walk(dirPath, 0);
    return best;
  }

  async _findUninstaller(dirPath) {
    const entries = await readDirSafe(dirPath);
    const exes = entries
      .filter(e => e.isFile() && path.extname(e.name).toLowerCase() === '.exe')
      .map(e => e.name);

    const preferred = ['unins000.exe', 'uninstall.exe', 'uninstaller.exe'];
    for (const name of preferred) {
      const match = exes.find(e => e.toLowerCase() === name);
      if (match) return path.join(dirPath, match);
    }
    const generic = exes.find(e => /^unins/i.test(e));
    return generic ? path.join(dirPath, generic) : null;
  }

  /**
   * A cheap summary of a folder's top level (each entry's name, size and change
   * time, plus the folder's own change time). Installs, uninstalls and most
   * updates change it, so a cached folder size can be reused while it matches.
   * Returns null if the folder can't be read.
   */
  static async getFolderFingerprint(dirPath) {
    let dirStat;
    try {
      dirStat = await fsp.stat(dirPath);
    } catch {
      return null;
    }
    const entries = await readDirSafe(dirPath);
    const parts = await Promise.all(entries.map(async (entry) => {
      try {
        const st = await fsp.stat(path.join(dirPath, entry.name));
        return `${entry.name}|${st.isDirectory() ? 'd' : st.size}|${Math.round(st.mtimeMs)}`;
      } catch {
        return `${entry.name}|?`;
      }
    }));
    parts.sort();
    parts.unshift(String(Math.round(dirStat.mtimeMs)));
    return crypto.createHash('sha1').update(parts.join('\n')).digest('hex').slice(0, 16);
  }

  /** Total size of all files under dirPath, computed asynchronously. */
  static async getFolderSize(dirPath, isCancelled = () => false) {
    let total = 0;
    const stack = [dirPath];
    while (stack.length > 0) {
      if (isCancelled()) return null;
      const current = stack.pop();
      const entries = await readDirSafe(current);
      const sizes = await Promise.all(entries.map(async (entry) => {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
          return 0;
        }
        if (!entry.isFile()) return 0;
        try {
          return (await fsp.stat(full)).size;
        } catch {
          return 0; // skip unreadable files
        }
      }));
      // Sum after the awaits finish: `total += await ...` inside the callbacks
      // reads `total` before awaiting, so parallel stats would overwrite each other.
      for (const size of sizes) total += size;
    }
    return total;
  }
}

/**
 * Accepts a Steam library root (D:\Steam), its steamapps folder, or the
 * common folder itself, and returns the folder that actually holds the games.
 */
async function resolveGamesDir(folder) {
  const base = path.basename(folder).toLowerCase();
  if (base === 'common') return folder;
  const candidate = base === 'steamapps'
    ? path.join(folder, 'common')
    : path.join(folder, 'steamapps', 'common');
  return (await exists(candidate)) ? candidate : folder;
}

module.exports = GameScanner;
module.exports.resolveGamesDir = resolveGamesDir;
