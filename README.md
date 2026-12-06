# Game Library Manager

A game launcher and library manager for Windows. Point it at the folders where
your games are installed (Steam libraries included) and it builds one library
with covers, play time, save backups and launching, plus optional extensions
for streaming your games to another PC or your phone.

## Features

- **One library for every game folder.** Steam libraries are read from their
  manifests (names, genres, art). Any other folder is treated as one game per
  subfolder. Games you uninstall stay in the library, marked as not installed.
- **Launching.** Launch with Steam or a game's own exe, add launch arguments, or
  set a **custom launch command** (for example an emulator such as yuzu with
  `-f -g "{folder}\game.nsp"`). Desktop shortcuts can launch a game directly.
- **Play time.** Tracked for every game started from the app, including
  emulators started by a custom command.
- **Sort and filter.** Sort by name, size, play time, last played or date added,
  in either direction. Filter by genre and folder, or search. Keep favorites,
  hidden games and your own collections.
- **Saves.** Finds a game's save folders, backs them up and restores them.
- **Covers and details.** Steam art, your own cover images, or covers found by
  the Cover Art extension.
- **Updates.** Checks GitHub for a new release and installs it, after verifying
  the installer's checksum.
- **Extensions.** Optional features, each off until you turn it on (see below).

## Requirements

- Windows 10 or 11, 64-bit.
- For streaming with controllers: [ViGEmBus](https://github.com/nefarius/ViGEmBus)
  on the PC that hosts the games.
- Some extensions have their own needs (an NVIDIA GPU, the Discord desktop
  app, [Ollama](https://ollama.com), a free SteamGridDB API key). Each one
  says so in its description.

## Install

1. Open the repository's **Releases** page and download the latest
   `Game-Library-Manager-Setup-<version>.exe`.
2. Run it. The installer is not code-signed, so Windows SmartScreen may show
   "Windows protected your PC": choose **More info → Run anyway**.
3. Choose where to install it. Desktop and Start menu shortcuts are created.
4. Start the app, open **Settings** (⚙) → **Library & Data** and use
   **+ Add Folder** under **Game Folders** to add each folder your games are installed in, for example
   `D:\Games` or a Steam library such as `C:\Program Files (x86)\Steam`. The
   library scans right away.

### Updates

Settings → General checks for new releases. The repository is private, so the
updater needs a GitHub token:

1. On GitHub: **Settings → Developer settings → Fine-grained tokens → Generate
   new token**.
2. Give it access to this repository only, with **Contents: Read-only**.
3. Paste it into **Settings → General → GitHub token** and press **Save**. It is
   stored encrypted by Windows on this PC.

An update is downloaded in the background and installed when you choose
**Restart and update**. If you stream between PCs, update all of them.

## Extensions

Open **Settings → Extensions** to turn extensions on and off and change their
settings. Bundled extensions:

| Extension | What it does |
| --- | --- |
| AI Genre Detection | Suggests genres for games Steam has none for, using a local Ollama model. |
| Back Up Saves After Playing | Backs up a game's saves when you close it, if they changed. |
| Backlog Status | Mark games as Backlog, Playing, Beaten or Dropped, with a badge, filter and sort. |
| Controller as Keyboard & Mouse | Play keyboard-and-mouse games with a PS4 or XInput controller. |
| Cover Art (SteamGridDB) | Finds covers for games that have none. |
| Discord Rich Presence | Shows what you're playing on your Discord profile. |
| Disk Cleanup Helper | Lists big games you haven't played in a while. Never deletes anything. |
| Game Notes | Notes per game, saved as you type. |
| Game Streaming | Stream games from another PC running this app, with keyboard, mouse and controller. |
| Mod Manager | Add mods from a folder, files or a .zip and turn them on and off; replaced files are backed up. |
| NVIDIA Frame Generation & Upscaling | Per-game DLSS overrides and frame rate limits, with an in-game overlay. |
| Performance Mode | High-performance power plan while you play, and closing programs you list. |
| Phone Streaming | Play your games on your phone's browser on your home network. |
| Play Time Stats | Totals, most played games and hours per week. |
| Remote Desktop | See and use another paired PC's whole desktop. |
| Stream Settings | Per-game streaming choices, set from the laptop or phone before you launch. |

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
| `scripts/make-icons.js` | Builds the app icons during `npm run build`. |

## License

[MIT](LICENSE)
