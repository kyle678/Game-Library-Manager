# Game Library Manager

**Every game you own in one library, playable from anywhere in your house.**

Game Library Manager is a launcher for Windows that pulls Steam, emulators and
any other installed games into a single library, then lets you play them on
your laptop or your phone by streaming from the PC they're installed on. Streaming
stays on your own network: no accounts and no cloud service in between.

## Highlights

### Stream your games to a laptop or phone

- **Play from any PC or your phone's browser.** Your gaming PC does the work;
  the laptop on the couch or the phone in your hand just shows the game. Phones
  need no app, only a browser on the same Wi-Fi.
- **Only the game is ever shown.** Other windows, the desktop and other
  monitors are blacked out on the host, and input reaches the game and nothing
  else, so a stream can't be used to poke around your PC.
- **Controllers just work.** Xbox and PlayStation controllers on the client
  show up on the host as real controllers, and a PS4 controller on your phone
  can appear as a genuine DualShock 4 for games that show PlayStation buttons.
- **Change settings before you play.** ⚙ Settings on any game opens its stream
  settings, launch options and extension settings, editable from the laptop or
  phone before you press Play.
- **Pick up where you left off.** A dropped connection reconnects, and a game
  already running on the host shows as "Playing on *PC*" with **Resume**.
- **Wake the host from sleep.** Wake on LAN wakes a sleeping gaming PC from the
  other device, and the app starts with Windows and waits in the tray.
- **Built for real play:** Esc goes to the game, full screen on the host with
  one shortcut, and your stats overlay shortcut (FPS and more) from the phone
  menu.

### A library that keeps itself up to date

- **One library for every game folder.** Steam libraries are read from their
  manifests (names, genres, art). Any other folder is treated as one game per
  subfolder. Games you uninstall stay in the library, marked as not installed.
- **Games you own but haven't installed**, from Steam, Epic, EA, Battle.net, GOG and itch.io, with their
  covers: choose **Not installed** under **Show**, and install one through its
  store, with the store's window over the app and the download shown on the game. A game you own in both shows once. No sign-in: the lists come from the
  stores' own files on your PC.
- **Downloads in one place.** **Downloads** in the sidebar shows what Steam,
  Epic, the EA app and Battle.net are downloading, and the installed Steam and
  Epic games that have an update, with a button that opens each in its store to
  update it. It needs the store's library extension.
- **Emulators are first-class.** Give a game a custom launch command (yuzu with
  `-f -g "{folder}\game.nsp"`, for example) and it launches, tracks play time
  and streams like any other game.
- **Sort and filter your way.** Name, size, play time, last played or date
  added, in either direction; filter by genre, folder or search; favorites,
  hidden games and your own collections.
- **Play time** for every game started from the app.
- **Pause a game and play another.** While a game runs, its panel has a
  **Pause** button: the game is frozen, uses no processor or graphics time and
  gives its memory back, usually its video memory too, until you press
  **Resume**. Paused games are listed under **Paused** in the sidebar. Save
  first, as a restart of the PC loses a paused game. Closing the app resumes
  it. Needs Windows 11, and leaves out games with anti-cheat or running as
  administrator.
- **Save a whole running game (experimental).** Press **Check if it can be
  saved** in a game's window: the app saves the game, brings it back and closes
  it, which takes about two minutes. If it passes, start it with **Launch so it
  can be saved**, and **Save and close** writes the game to disk as it is at
  that moment. Bring it back from **Saved** in the sidebar, even after a restart
  of the PC. It is barely tested (Hollow Knight, Silksong and Stray) and the
  check can't find every problem, so use it at your own discretion and only for
  a short while: once the game is back, save inside it and start it the normal
  way as soon as you can. A save takes 1 to 5 GB and breaks when the game,
  Windows or the graphics driver is updated or hardware changes. For 64-bit games using
  Direct3D 11 only, and not for copies started through Steam, online games or
  games with anti-cheat.
- **Save backups.** Finds a game's save folders, backs them up and restores
  them, or backs them up automatically when you close the game.
- **Covers and details** from Steam, your own images, or SteamGridDB.
- **Safe updates.** New releases are downloaded from GitHub and checked against
  their published checksum before they install.

### Add only what you want with extensions

Everything beyond the library is an extension you turn on when you want it:
streaming, mod management, Discord presence, DLSS overrides, a backlog
tracker, play time stats and more (the full list is [below](#extensions)).
You can write your own, too; see the
[developer guide](extensions/README.md).

## Requirements

- Windows 10 or 11, 64-bit.
- For streaming with controllers: [ViGEmBus](https://github.com/nefarius/ViGEmBus)
  on the PC that hosts the games.
- Some extensions have their own needs (an NVIDIA GPU, the Discord desktop
  app, [Ollama](https://ollama.com), a free SteamGridDB API key). Each one
  says so in its description.

## Install

1. Download the latest `Game-Library-Manager-Setup-<version>.exe` from the
   [Releases](https://github.com/kyle678/Game-Library-Manager/releases/latest)
   page.
2. Run it. The installer is not code-signed, so Windows SmartScreen may show
   "Windows protected your PC": choose **More info → Run anyway**.
3. Choose where to install it. Desktop and Start menu shortcuts are created.
4. Start the app, open **Settings** (⚙) → **Library & Data** and use
   **+ Add Folder** under **Game Folders** to add each folder your games are installed in, for example
   `D:\Games` or a Steam library such as `C:\Program Files (x86)\Steam`. The
   library scans right away.

### Updates

The app checks for new releases on start, and **Settings → General → Check for
updates** checks any time. An update is downloaded in the background and
installed when you choose **Restart and update**. The app then opens with what's
new; **What's new** beside the version shows it again. If you stream between PCs,
update all of them.

No GitHub token is needed. The optional **GitHub token** field is only for a
private fork, or if GitHub's limit on anonymous requests gets in the way: use a
fine-grained token with **Contents: Read-only** on that repository. It is
stored encrypted by Windows on this PC.


## Extensions

Open **Settings → Extensions** to turn extensions on and off and change their
settings. Bundled extensions:

| Extension | What it does |
| --- | --- |
| AI Genre Detection | Suggests genres for games Steam has none for, using a local Ollama model. |
| Back Up Saves After Playing | Backs up a game's saves when you close it, if they changed. |
| Backlog Status | Mark games as Backlog, Playing, Beaten or Dropped, with a badge, filter and sort. |
| Battle.net Library | Shows the Battle.net games you own that aren't installed, and opens them in Battle.net to install. |
| Controller as Keyboard & Mouse | Play keyboard-and-mouse games with a PS4 or XInput controller. |
| Cover Art (SteamGridDB) | Finds covers for games that have none. |
| Discord Rich Presence | Shows what you're playing on your Discord profile. |
| Disk Cleanup Helper | Lists big games you haven't played in a while. Never deletes anything. |
| EA Library | Shows the EA games you own that aren't installed, and opens the EA app to install them. |
| Epic Library | Shows the Epic games you own that aren't installed, and installs or uninstalls them through the Epic Games Launcher. Marks installed games that have an update, and opens them there to update. |
| Game Notes | Notes per game, saved as you type. |
| Game Streaming | Stream games from another PC running this app, with keyboard, mouse and controller, and per-game Stream Settings you can change before you play. |
| GOG Library | Shows the GOG games you own that aren't installed, and opens GOG Galaxy to install them. |
| itch.io Library | Shows the itch.io games you own that aren't installed, and opens the itch app to install them. |
| Mod Manager | Add mods from a folder, files or a .zip and turn them on and off; replaced files are backed up. |
| NVIDIA Frame Generation & Upscaling | Per-game DLSS overrides and frame rate limits, with an in-game overlay. |
| Overlay | A resource monitor, a custom crosshair and your Discord voice channel over your games, and frame mode: the game slightly smaller than the screen, with PC figures and your inputs beside it. |
| Performance Mode | High-performance power plan while you play, and closing programs you list. |
| Phone Streaming | Play your games on your phone's browser on your home network, with the same per-game Stream Settings. |
| Play Time Stats | Totals, most played games and hours per week. |
| Remote Desktop | See and use another paired PC's whole desktop. |
| Steam Library | Shows the Steam games you own that aren't installed, and installs or uninstalls them through Steam. Marks installed games that have an update, and opens them there to update. Your Steam family's games are kept apart. |
| Store | One page of popular games on Steam and Epic with prices and discounts. Marks games you own; picking one opens its page in the store. Epic's prices come from CheapShark. |

Extensions are trusted local code with full access to your PC: only install
ones you wrote or trust. **Install from folder…** in Settings → Extensions adds
your own. The developer guide is [extensions/README.md](extensions/README.md).

## Streaming

### From another PC (Game Streaming)

1. Install the app on both PCs and turn on **Game Streaming** on both.
2. On the PC with the games (the host), install
   [ViGEmBus](https://github.com/nefarius/ViGEmBus) if you want to use
   controllers, and allow the app through Windows Firewall on private networks
   when asked.
3. On the other PC, pair with the host using the PIN the host shows. PCs on the
   same network are found automatically, or enter the host's address.
4. Pick a game, check its settings (⚙ Settings) and press **▶ Stream**.

In the stream window: **Esc** goes to the game, **Ctrl+Alt+Shift+Z** (or
Alt+Tab) releases the mouse, **Ctrl+Alt+Shift+O** opens the menu, **F11**
toggles the window's full screen and **Ctrl+Alt+Shift+F** toggles the game's
full screen on the host.

### From a phone (Phone Streaming)

1. On the host, turn on **Phone Streaming** and open its settings.
2. On your phone, on the same Wi-Fi, open the address it shows (or scan the QR
   code), accept the certificate warning once, and pair with the PIN.
3. Pair a controller with your phone and press Play on a game.

### Keeping the host available

- Turn on **Settings → General → Start with Windows** on the host so the app
  runs in the tray after you sign in. Closing the window keeps it running in
  the tray while a streaming host is on.
- To wake a sleeping host from another PC (**Wake** in Game Streaming), the
  host needs a wired network card with Wake on LAN on (driver setting "Wake on
  Magic Packet" and, often, a BIOS setting). Its Settings section checks this.
  A host that asks for sign-in after waking can't be streamed until it's
  unlocked.

Streams only ever show the game: other windows and the desktop are blacked out,
and input reaches only the game. Remote Desktop is the separate, explicit way to
share a whole screen.

## Where your data is kept

Everything the app saves is in `%APPDATA%\game-library-manager\`: your game
folders list, settings, play time, extension data, and installed extensions
(in `extensions\`). Tokens, keys and pairing secrets are encrypted by Windows.
Nothing is uploaded except the requests each feature names (GitHub for updates,
Steam and SteamGridDB for art, Discord, Ollama).

**Settings → Library & Data → Export / Import** moves your library, play time
and settings to another PC.

### Reading your library from another app

Other programs on your PC can read the library from
`%APPDATA%\game-library-manager\config.json`. Treat it as read only: the app
owns the file and overwrites changes made by others.

Check `libraryFormat` first (from version 1.6.83; a file without it is format
`1`). It goes up when a field below is removed, renamed or changes meaning, so
stop and say so if it is higher than you support. New fields can appear at any
time without a new number.

A game's id is the full path of its folder. Any field can be missing. Games
owned in a store but never found on this PC aren't saved in the file; an id
starting with `owned:` in `favorites`, `hiddenGames` or a collection is one of
those, so skip ids that aren't in `knownGames`.

| Field | What it holds |
| --- | --- |
| `libraryFormat` | The format number, `1` |
| `knownGames` | id → game: `name`, `source` (`steam` or `folder`), `appid` (Steam), `library` (its library folder), `libraryLabel`, `folderSize` (bytes), `genres`, `coverImage` (a picture's path), `launchTarget`, `lastSeen`, `firstSeen`. Uninstalled games stay in the list, so check that the folder exists |
| `playtime` | id → `totalMs`, `sessions`, `lastPlayed` |
| `recentlyPlayed` | Ids, latest first |
| `favorites`, `hiddenGames` | Ids |
| `collections` | List of `id`, `name`, `gameIds` |
| `launchOptions` | List of `extension`, `label`: one entry per extension that is on and offers its own way of launching. Pass `--with=<extension id>` (from this list) with `--launch-game=` to ask that extension to launch the game its own way |
| `ext:cover-art` → `covers` | id → `file`, a picture in `extension-data\cover-art\covers\` |
| `ext:ai-genres` → `aiGenreCache` | id → `genres`, `isGame` (`false` for launchers and tools) |
| `ext:game-notes` → `index` | id → `preview`, `updatedAt` |

Times are milliseconds since 1970. Play sessions are in
`extension-data\playtime-stats\sessions.jsonl`, one per line: `g` (id), `s`
(start) and `d` (length in milliseconds). The `ext:` fields and this log exist
only if that extension has been used. Everything else in the file is private to
the app and can change in any version.

To start a game through the app, so play time and extensions work:

```powershell
& "$env:LOCALAPPDATA\Programs\Game Library Manager\Game Library Manager.exe" "--launch-game=D:\Games\My Game"
```

It works whether or not the app is already open. Add `--with=overlay` to start it in frame mode (with the Overlay extension on).

## Building from source

You need [Node.js](https://nodejs.org) 20 or later and Git.

```powershell
git clone https://github.com/kyle678/Game-Library-Manager.git
cd Game-Library-Manager
npm install
```

| Command | What it does |
| --- | --- |
| `npm start` | Runs the app from source. |
| `npm run dev` | Runs it with the developer tools open. |
| `npm run build` | Builds the installer into `dist\`. |
| `npm run game-save` | Builds the tool for saving whole games, which the build includes. Needs `g++` (MSYS2 ucrt64); without it the app has no such button. |
| `npm test` | Runs the tests. |

Only one copy of the app runs at a time: quit the installed app (including
from the tray) before `npm start`, or the command just brings the installed
copy to the front.

### Publishing a release

1. Bump `version` in `package.json` (`npm version <x.y.z> --no-git-tag-version`)
   and commit.
2. `npm run build`.
3. Create a GitHub release tagged `v<x.y.z>` and upload, from `dist\`:
   - the installer, renamed to `Game-Library-Manager-Setup-<x.y.z>.exe` (the
     name `latest.yml` lists),
   - its `.blockmap`, renamed the same way,
   - `latest.yml`.

   The updater refuses a release without `latest.yml`, because it checks the
   installer against the checksum in it.

## Project layout

| Path | Contents |
| --- | --- |
| `src/main.js` | Main process: scanning, launching, saves, IPC, tray. |
| `src/preload.js` | The API the page gets (`window.api`). |
| `src/extensions/` | The extension host (`ctx`). |
| `index.html`, `renderer.js`, `styles.css` | The app window. |
| `contributions.js`, `extensions-ui.js` | Library sort/filter/badge registries and the page-side extension API (`window.glm`). |
| `extensions/` | Bundled extensions; `_streaming/` is the shared streaming engine and `_template/` a starter. |
| `native/game-save/` | The tool that saves a whole running game (see its README). |
| `scripts/make-icons.js` | Builds the app icons during `npm run build`. |

## License

[MIT](LICENSE)
