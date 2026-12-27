# Extensions

This guide explains how Game Library Manager's extensions work and how to write
one. It is checked against the code in:

- `src/extensions/host.js`: the extension host in the main process (finding,
  turning on and off, `ctx`, genre and metadata suggestions, before-launch
  handlers, the `glm-ext://` files).
- `src/extensions/library.js`: `ctx.library` (favorites, hidden games,
  collections).
- `extensions-ui.js`: `window.glm` for page scripts, loading extension files into
  the page, and **Settings → Extensions**.
- `contributions.js`: the registries behind sort options, filters, tile badges,
  toolbar buttons and the game menu (shared by the app and extensions), the
  guard every extension callback runs through, and the popup menu.
- `src/main.js` (section "Extensions") and `src/preload.js` (`window.api.ext`):
  the IPC between them.

## Contents

1. [Overview](#overview)
2. [Where extensions live](#where-extensions-live)
3. [Lifecycle](#lifecycle)
4. [manifest.json](#manifestjson)
5. [Main script and `ctx`](#main-script-and-ctx)
6. [Suggested genres, covers and descriptions](#suggested-genres-covers-and-descriptions)
7. [Page script and `window.glm`](#page-script-and-windowglm)
   - [The library view: sort, filters, badges, toolbar, game menu](#the-library-view-sort-filters-badges-toolbar-game-menu)
   - [When your callbacks fail](#when-your-callbacks-fail)
8. [How extension files reach the page](#how-extension-files-reach-the-page)
9. [Saved data](#saved-data)
10. [Packaging (bundled extensions)](#packaging-bundled-extensions)
11. [Walkthrough: a small extension](#walkthrough-a-small-extension)
12. [Installing, testing and debugging](#installing-testing-and-debugging)
13. [The bundled extensions](#the-bundled-extensions)

## Overview

An extension adds an optional feature to the app. It is a folder with:

- `manifest.json`: its id, name, version and files;
- a **main script** (Node.js) that runs in Electron's main process: reading files,
  starting programs, talking to the network, saving data;
- optionally a **page script** and a **stylesheet** that run in the app window:
  Settings sections, controls in a game's panel, overlays.

The two halves talk through private IPC channels (`ctx.ipc` on the main side,
`glm.invoke` / `glm.on` on the page side).

> **Extensions are trusted local code.** There is no sandbox and no permission
> system. The main script has full Node.js access (files, processes, network),
> and the page script runs inside the app window with the same access as the
> app's own page code. Only install extensions you wrote or fully trust. There is
> no extension store, no signing and no auto-update.

What the host does give you: each extension's IPC channels and storage are kept
apart from other extensions; listeners and handlers registered through `ctx` are
removed when the extension turns off; a crash in `activate` turns the extension
off and shows the error in Settings instead of breaking the app.

## Where extensions live

| Kind | Folder | Default |
| --- | --- | --- |
| Bundled | `extensions/<id>/` in this repo, packed into the app | off |
| Installed | `%APPDATA%\game-library-manager\extensions\<id>\` | off |

- The folder name must equal the manifest's `id`; otherwise it shows in Settings
  with an error and can't be turned on.
- Folders whose name starts with `_` or `.` are skipped. `extensions/_template/`
  (the [starter template](#installing-testing-and-debugging)) is one; it isn't
  packed into builds either.
- Bundled extensions can share code through such a folder: `extensions/_streaming/`
  is the engine Game Streaming and Remote Desktop both `require('../_streaming/…')`.
  It is packed into builds but never loaded as an extension. Two things to know:
  an *installed* copy of either extension has no `../_streaming` next to it, so
  it must bring its own; and turning an extension off and on reloads only its
  own folder, so after changing a shared module, restart the app.
- If the same id exists in both places, the **installed** copy is used (Settings
  shows "Installed · replaces the bundled copy"). Removing the installed copy
  brings the bundled one back, turned off.
- Both folders are re-read whenever Settings → Extensions is shown, and when an
  extension is turned on or off, installed or removed. A new folder dropped into
  the installed folder shows up the next time Settings opens.
- Which extensions are on is saved in the app's store (`config.json` in the app
  data folder) under `extensions`: `{ "<id>": true }`. Every extension, bundled
  ones included, is off until turned on in Settings (or by
  [`enableIfLegacy`](#manifestjson)).

**Settings → Extensions** lists every extension found, with its version, source
and any error, and has:

- a switch to turn each one on or off (takes effect right away; settings wait for **Save**);
- **Open extensions folder**: opens the installed folder in Explorer (creating it
  if needed), to drop an extension folder in or edit one in place;
- **Install from folder…**: checks the folder's manifest, asks for
  confirmation, then copies the folder (without `.git` and `node_modules/.cache`)
  to the installed folder, replacing an installed copy with the same id. An
  extension that was on is restarted with the new code;
- **Remove** (installed extensions only): deletes the installed folder. Its saved
  data is kept, so installing it again restores its settings.

## Lifecycle

### Startup

1. The app creates the host before the window opens and reads both folders.
2. For each bundled extension with `enableIfLegacy`, the one-time first-run check
   runs (see [manifest.json](#manifestjson)).
3. Every extension that is on is **activated**, one at a time.
4. The window loads. The first game scan waits until step 3 is done, so the
   first `games-scanned` event and the first game list the page gets already
   include what extensions set up (e.g. suggested genres).
5. `extensions-ui.js` asks for the list of extensions and adds the styles and
   page script of each one that is running.

### Activation (turning on)

When an extension is turned on, at startup or from Settings:

1. Bundled extensions with `legacyStoreKeys` copy those keys into their storage,
   the first time only ([Saved data](#saved-data)).
2. Cached copies of the extension's own modules are dropped, then its `main`
   script is `require`d fresh. Turning an extension off and on again runs new
   code, so you can edit and re-toggle while developing.
3. `activate(ctx)` is called and awaited.
4. If anything throws (or the returned promise rejects), the extension is turned
   off again, cleanup runs, the error shows on its row in Settings, and the
   switch stays off. Fix it and turn it on again.
5. From Settings, the page then adds the extension's stylesheet and script.

### Deactivation (turning off)

When an extension is turned off in Settings, removed, replaced by an install, or
restarted after a library import:

1. `deactivate()` is called (if exported) and awaited, for at most **5 seconds**.
   Errors are logged and ignored.
2. Everything registered through `ctx` is undone, newest first: event listeners
   (`ctx.on`), IPC handlers (`ctx.ipc.handle`), functions it provides to other
   extensions (`ctx.extensions.provide`; calls to them are refused from the
   moment step 1 starts), its [genre and metadata
   suggestions](#suggested-genres-covers-and-descriptions), and every
   `ctx.onDispose` callback.
3. Its modules are dropped from Node's cache. Its `glm-ext://` files stop being
   served.
4. In the window: if the extension's page script or stylesheet was loaded, the
   window **reloads** (page code can't be taken out cleanly) and Settings opens
   again at Extensions. Its page script simply isn't loaded after the reload, so
   everything it registered (Settings sections, sort options, filters, badges,
   toolbar buttons, menu items) is gone.

**Your `deactivate()` must stop everything `ctx` doesn't know about:** child
processes, timers and intervals, sockets and servers, file watchers, pending
network requests (use an `AbortController`), and anything else that would keep
running or call back into `ctx` later. After `deactivate()`, treat `ctx` as dead:
`ctx.ipc.send` and `ctx.notify` are ignored, `ctx.genres` and `ctx.metadata`
calls do nothing, `ctx.library` writes and `ctx.extensions.call` are refused, but storage writes
would still happen. Async work that finishes late should check it is still
current (both bundled extensions keep a module-level `ctx` and set it to `null`
in `deactivate()`).

### Quit

On quit the host emits `app-quit`, then calls every running extension's
`deactivate()` straight away (without changing which are on). Synchronous cleanup
is finished before the app exits; don't rely on async work finishing.

## manifest.json

```json
{
  "id": "folder-size",
  "name": "Folder Size",
  "version": "1.0.0",
  "description": "Shows the game folder's size in the game panel.",
  "apiVersion": 1,
  "main": "main.js",
  "renderer": "renderer.js",
  "styles": "styles.css"
}
```

| Field | Required | Meaning |
| --- | --- | --- |
| `id` | yes | `a-z`, `0-9` and `-`, starting with a letter or digit, at most 64 characters. Must match the folder name. Also names the extension's storage, data folder, IPC namespace and `glm-ext://` host. |
| `name` | yes | Shown in Settings. |
| `version` | yes | Any non-empty string. Shown in Settings and added to the page-file URLs (`?v=<version>`), so changing it makes the window load fresh copies. |
| `description` | no | Shown in Settings. |
| `apiVersion` | yes | Must be `1`. Any other value is an error ("Needs extension API version …"). |
| `main` | yes | Node script for the main process, relative to the folder. |
| `renderer` | no | Page script, loaded after the app's own scripts. |
| `styles` | no | Stylesheet loaded into the app window. |
| `legacyStoreKeys` | no | Bundled extensions only. App store keys copied into the extension's storage the first time it is activated, when a built-in feature becomes an extension. See [Saved data](#saved-data). |
| `enableIfLegacy` | no | Bundled extensions only. An app store key, optionally followed by a path inside it, e.g. `"aiGenreSettings.enabled"`. On startup, if the extension has no storage yet (it has never run) and is off, and that value is exactly `true`, the extension is turned on once, so a built-in feature the user had on doesn't vanish when it becomes an extension. Once the extension has run, it has storage and this check never applies again, so the user's later choice stands. |
| `launchOption` | no | Label for the extension's own kind of launch, listed by the app in `launchOptions` in config.json for use with `--with=` when launching a game. Anything that isn't text or is empty counts as no option; long labels are cut to 60 characters. |

`main`, `renderer` and `styles` must name files inside the extension folder.
An invalid manifest (bad JSON, missing or wrong fields, a missing file) shows in
Settings as an error and the extension can't be turned on.

## Main script and `ctx`

The `main` script is a CommonJS module that exports `activate(ctx)` and,
optionally, `deactivate()`. Both may be `async`. Keep state in module variables;
a fresh copy of the module is loaded on every activation.

```js
let ctx = null;
let timer = null;

function activate(context) {
  ctx = context;
  ctx.ipc.handle('hello', (name) => `Hello ${name}`);
  ctx.on('game-launched', (game) => ctx.log.info('Launched', game.name));
  timer = setInterval(() => ctx.ipc.send('tick', Date.now()), 60000);
}

function deactivate() {
  clearInterval(timer);
  ctx = null;
}

module.exports = { activate, deactivate };
```

### `ctx` reference

`ctx` and its sub-objects are frozen.

**Identity and paths**

| Member | Description |
| --- | --- |
| `ctx.id`, `ctx.version` | The extension's id and version (from the manifest). |
| `ctx.apiVersion` | The host's API version (`1`). |
| `ctx.extensionPath` | The extension's folder. For a bundled extension in an installed build this is inside `app.asar`: Node's `fs` can read it, outside programs can't (see [Packaging](#packaging-bundled-extensions)). Never write here. |
| `ctx.dataPath` | `%APPDATA%\game-library-manager\extension-data\<id>`, a writable folder for this extension (helpers, caches, logs). Not created until you call `ctx.ensureDataPath()`. Kept when the extension is removed. |
| `ctx.ensureDataPath()` | Creates `ctx.dataPath` if needed and returns it. |

**Storage**: small JSON settings and data, saved in the app's store under the
single key `ext:<id>` (see [Saved data](#saved-data)).

| Member | Description |
| --- | --- |
| `ctx.storage.get(key, fallback)` | A copy of the saved value, or `fallback` if the key isn't set. Changing the copy changes nothing until you `set` it. |
| `ctx.storage.set(key, value)` | Save a JSON value (no functions, `undefined`, `Map`s or class instances). Written to disk right away. |
| `ctx.storage.delete(key)` | Remove a key. |
| `ctx.storage.getAll()` | A copy of everything saved, as an object. |

Each call reads or rewrites the whole `ext:<id>` object, so keep it small (a
few MB at most) and put big data in files under `ctx.dataPath`.

**Games**

| Member | Description |
| --- | --- |
| `ctx.games.list(options?)` | Deep-frozen copies of the **installed** games from the last scan (empty before the first scan). *1.3.0:* with `{ includeUninstalled: true }`, also the [games that aren't installed](#games-that-arent-installed) any more. |
| `ctx.games.get(id, options?)` | One installed game, or `null`. A game's `id` is its folder path. *1.3.0:* with `{ includeUninstalled: true }`, also a game that isn't installed. |
| `ctx.games.playing()` | Frozen array of the ids of games started from the app (or a desktop shortcut) that are running right now. Empty when none are. Games started some other way aren't tracked. |
| `ctx.games.programs(gameId)` | *1.5.6.* Frozen array of the exact program paths (full, lower-case) outside the game's folder that count as the game running: for a game launched with its [custom launch command](#launch-commands), the command's program as started and the path Windows really runs it from (an app alias can run another file; learned a few seconds after the launch). Never a folder. Empty while the game isn't being waited for or played, or when it was launched another way. Game Streaming and Phone Streaming use it so an emulator's window, input and sound count as the game's. |
| `ctx.games.launch(gameId, options?)` | *1.5.0.* Start an installed game the way its **Play** button does: the target it was last launched with, every extension's [before-launch handlers](#ctx-reference), play time, `'game-launched'` and, when it's over, the after-exit handlers. The window shows a toast "Launching *name* (started by *your extension's name*)…". *1.5.3:* `options.noElevation: true` starts it as the current user even when it asks for administrator rights (Windows' `RunAsInvoker` compatibility layer, which programs it starts inherit) and never shows Windows' admin prompt: for launches nobody at the PC can approve, such as a stream. A game that asks for admin only out of habit then runs; one that really needs it may fail. Resolves to `{ success: true }` or `{ success: false, error }`; never throws. Refused for games that aren't installed or aren't in the last scan, and after the extension is turned off. *1.5.6:* `options.exe` (one of `game.executables`) starts that program instead, as a one-off: the app's Launch button keeps its own target (for a mod loader, say). *1.5.6:* when the Launch button's target is the game's [custom launch command](#launch-commands) (an emulator, say), a launch without `options.exe` runs that command; `options.exe` still starts the game's own exe. Extensions can't create or change custom commands or launch arguments. Only launch when the user asked for it (a click in your UI, a request from a PC they paired). |
| `ctx.games.image(gameId, kind?)` | *1.5.0.* The image the app shows for a game, as a `data:` URL, or `null` when there's none: `kind` `'cover'` (default, the tile image) or `'hero'` (the panel banner). Same choice as the app: the user's cover, else an extension's suggestion, else the art the scan found. The exe icon isn't included. Works for remembered games that aren't installed too. |

Game fields: `id`, `name` (as scanned), `folderName`, `path`, `source`
(`'steam'` or `'folder'`), `appid` (Steam games, else `null`), `executables`
(full paths, best first), `genres` (Steam's genres, may be empty), `folderSize`
(bytes or `null`), `lastPlayed`, `library` / `libraryLabel` (the library folder
it came from), `launchTarget` (exe path, `'steam'`, *1.5.6:* `'custom'`, or `null`),
*1.5.6:* `launchCommand` (see [Launch commands](#launch-commands)), `playtime`
(`{ totalMs, sessions, lastPlayed, … }`), cover fields (`foundCoverImage`: the art
the scan found, Steam's or an image in the game folder, or `null`; `customCover`:
`true` when the user chose a cover), and the user's own edits:
`customName` (string or `null`) and `customGenres` (array, or `null` when the user
hasn't set genres by hand). Read only the fields you need; others may change.
*1.3.0:* `installed` (`true`, or `false` for a game that isn't installed) and,
for those, `missingReason` and `lastSeen` (see below).

#### Launch commands

*App version 1.5.6 and later.* The user can give a game a **custom launch
command** in its panel (Launch options → Custom command…): any program with
arguments, such as an emulator (`yuzu.exe -f -g "{folder}\game.nsp"`), and make
it the Launch button's target. They can also give the game's own exes and Steam
**launch arguments**. Extensions see a read-only summary, never the command or
the arguments themselves, and can't set either:

`launchCommand`: what the Launch button starts, or `null` when nothing can be
launched (and for games that aren't installed):

- `kind`: `'exe'` (one of the game's own executables), `'steam'`, or `'custom'`
  (a custom command; `launchTarget` is then `'custom'`).
- `program`: full path of the program that is started (the exe, or the custom
  command's program, which is often outside the game's folder), or `null` for
  Steam.
- `custom`: `true` for a custom command.
- `hasArguments`: `true` when arguments are added.
- `fullscreenKey` (*1.5.6*): the game's **full screen shortcut**, the key
  combination that switches it between a window and full screen, such as
  `'F11'` or `'Alt+Enter'`, or `null` for none. The user sets it in the panel
  (Launch options → Full screen shortcut); the default is `'F11'` while the
  Launch button runs a custom command, `null` otherwise. Always one to three of
  `Ctrl`, `Alt`, `Shift` (in that order) plus a key, or an F-key alone; never
  the Windows keys, Alt+Tab, Alt+F4, Alt+Esc, Ctrl+Esc and the like. Read-only:
  Game Streaming and Phone Streaming press it on the host for the stream menu's
  **Toggle full screen** (`_streaming/fullscreen-key.js` checks it again).

What a launch actually started is in the [before-launch](#ctx-reference) and
after-exit payloads and in `'game-launched'` (see below): `launchWith` /
`launchedWith` is the started program's path (also for a custom command) or
`'steam'`, and `launched` is `{ kind, program, args, cwd }`: `args` is the
argument list after placeholders are filled in, and `program` / `cwd` are
`null` for Steam. Play time also counts a custom command's program running
outside the game's folder, so `ctx.games.playing()`, `'playing-changed'` and the
after-exit outcomes work for emulator games too. `ctx.games.programs(gameId)`
lists the exact program paths that count.

Game Streaming and Phone Streaming stream a custom-command game by exact program
path: the program's own process (and the path it really runs from) is the game,
never its folder. They refuse a command whose
program is in the Windows folder, a shell or console (`cmd.exe`, PowerShell,
Windows Terminal...), Explorer, a browser or Steam, since that would show more
than the game.

*1.6.3:* a program that one of the game's programs starts is the game too
(by its exact file), so a launcher that starts the real game from another
folder streams. See **Programs the game starts** under Game Streaming.

#### Games that aren't installed

*App version 1.3.0 and later.* The app remembers every game a scan has found
(store key `knownGames`). When a game's folder is no longer found, the game
stays in the library with `installed: false`, keeping its play time,
favorites, collections, custom name, genres and cover, and your extension's
data for it. The user sees it only after choosing **Not installed** or **Both** under
**Show** in the filter bar, dimmed and labelled. When it's installed again
to the same folder it's simply installed again (same id). The user can remove
it from the library for good (**✕ Remove from Library**, with a
confirmation), which emits [`'game-removed'`](#ctx-reference).

- `missingReason`: `'uninstalled'` when its library folder was scanned and the
  game's folder wasn't there; `'library-offline'` when the library folder
  itself couldn't be reached (an unplugged drive, a scan error). Offline games
  come back as installed once the drive does.
  *1.6.94:* for a game that a [store extension](#stores) lists and no scan ever found,
  `'not-installed'`, or `'not-scanned'` when the store has it installed in a folder that
  isn't one of the user's library folders. These have `source: 'store'`, an id starting
  with `owned:`, no `library`, and an empty `path` (`'not-scanned'`: its folder).
- `lastSeen`: when a scan last found it installed (ms since 1970), or `null`.
- `executables` is empty, `launchTarget` is `null`, `folderSize` is the last
  size known.
- Games of a library folder the user removes in Settings are forgotten, not kept
  as uninstalled.

Everything that touches a game's files refuses games that aren't installed:
launching, **Open folder**, the uninstaller, shortcuts, `ctx.saves` and the
app's save backups. Existing extensions keep seeing installed games only,
because `list()`, `get()` and the page's `glm.getGames()` / `glm.getGame()`, game
panel sections, genre buttons, game menu items and `onGameDetailOpen` leave
them out unless you ask for them with `includeUninstalled: true`. Opt in only
where your feature makes sense for a game that isn't there (notes, ratings,
statistics), and never start or open its files.

#### Stores

*App version 1.6.94 and later.* `ctx.stores.register(store)` adds a game store, so games
the user owns there show in the library even when they aren't installed. It returns an
unregister function, and the store is removed when the extension is turned off.

| Field | Description |
| --- | --- |
| `id`, `label` | `'steam'`, `'Steam'`: a short id, and the name shown on games (at most 24 characters). |
| `games()` | Asked at every scan, for at most 15 seconds. Resolves to `[{ ref, name, genres?, access?, installed?, installDir?, unfinishedDir?, size?, sizeIsEstimate? }]`. `ref` is the store's own id for the game, as text (for `'steam'` it's the app id). `access` is `'own'` (default), `'family'` (borrowed) or `'none'` (installed, but the user has no license any more). Include installed games, with their folder in `installDir`: that's how they're matched with the scan. `unfinishedDir`: the folder of a game that is still downloading, so a scan doesn't take it for an installed one. `size`: what the game takes on disk, in bytes, shown while it isn't installed; `sizeIsEstimate: true` when it's only what the store says it needs (shown with a ~). Throw an error with a plain message when the list can't be read; the user sees it. |
| `installUrl(ref)`, `uninstallUrl?(ref)` | A link that opens the store's own app at installing or uninstalling the game. Web and file links are refused. |
| `updates?()`, `updateUrl?(ref)` | *1.6.95.* `updates()` resolves to the `ref`s of installed games with an update waiting; `updateUrl` is a link that opens the store's own app where the user can start it. Both are needed. `updates()` is asked at every scan, and at most once a minute when the user comes back to the window, so it should be quick. These games are marked, and have `update: true` in `stores`. |
| `image?(ref, kind)` | Resolves to the path of an image file on this PC for `'cover'` or `'hero'`, or `null`. Asked only for games that aren't installed. |
| `progress?(ref, since)` | Asked every second after the user starts an install (or opens an update) from the app at `since` (ms). Resolves to `{ state, done?, total? }`, or `null` when nothing is known yet: `state` is `'asking'` (the store wants an answer, to an agreement say), `'queued'`, `'downloading'`, `'paused'`, `'finishing'`, `'installed'` or `'cancelled'`, the sizes are bytes. Shown on the game; `'installed'` makes the app scan again. |
| `downloading?()` | Resolves to the `ref`s of games being installed or updated in the store's app right now, whoever started it (updates that only wait don't belong here; an update is followed only when `updates()` lists the game too). Asked at every scan, and at most once a minute when the user comes back to the window; the app then follows them with `progress(ref, since, true)`: the third argument says that the download may have begun before `since`. Leave `done` out when it isn't known. |
| `asks?(ref)` | Whether the store may ask something more after its small window, before it installs this game. |
| `window?` | `{ process, title, dialogs?, closes? }`, or a function that resolves to it: the program name (without `.exe`) and exact title of the store's main window. The app places the store's window over its own during an install. `dialogs: true`: the store asks in a small window of its own, and its main window stays behind, comes to the front when the store is `'asking'`, and is closed once the install is accepted or the user stops. `closes: true`: the main window is closed once the download starts. Only say so if closing it leaves the store running; `closes: 'minimize'` minimizes it instead. Windows that were open before are never touched. |
| `app?`, `busy?()` | Lets the app close the store after a download, when the app was what opened it. `app`: `{ program, quitUrl? }`, the store's own program (`'steam.exe'`) and a link that makes it quit; without one, Windows asks it to close, never by force. `busy()` resolves to whether the store is downloading anything, updates and installs started elsewhere included: it stays open until that's `false` and no game from it is being played. Without both, the store is left open. |

`ctx.stores.refresh()` asks the app to read the list again, after a setting changes it, say.

The app puts the lists together with the scan (`src/owned-games.js`): the same app id or
folder is the same game, then the same name without case, accents, spaces, punctuation and
trademark signs. Every game has `stores` (`[{ store, label, ref, access, installed,
installDir, canUninstall, size, sizeIsEstimate, update }]`, usually empty), and one owned in several stores is listed
once. These entries aren't saved. When the user installs an owned game its id changes to
its folder; the app moves its favorite, hidden mark, collections, name, genres and cover
along, and emits `'game-moved'` so your extension can do the same.

**Events**: `ctx.on(event, listener)` subscribes and returns an unsubscribe
function. Listeners are removed automatically on deactivation. A listener that
throws or rejects is logged and doesn't affect others.

| Event | Payload | When |
| --- | --- | --- |
| `'games-scanned'` | Array of games (as `ctx.games.list()`) | After every scan: the first one at startup and every rescan. An extension turned on later should also read `ctx.games.list()` in `activate`. |
| `'game-launched'` | The game, plus `launchedWith` (the exe path or `'steam'`; *1.5.6:* a custom command's program path) and *1.5.6:* `launched` (`{ kind, program, args, cwd }`, see [Launch commands](#launch-commands)) | After a game starts from the app or a desktop shortcut. *1.5.6:* this copy has `customName` / `customGenres` too. |
| `'playing-changed'` | `{ playing }`: the ids now running, as `ctx.games.playing()` | When a tracked game starts running or exits (only when the set of ids changes). An extension turned on later should also read `ctx.games.playing()` in `activate`. |
| `'session-ended'` | The game, plus the [after-exit fields](#after-a-game-closes) (`outcome` is always `'played'`) | After a play session long enough to count (30 seconds or more) was added to the game's play time. `game.playtime` already includes it. |
| `'library-changed'` | `{ favorites, hidden, collections }`, as [`ctx.library`](#ctx-reference) returns them | After favorites, hidden games or collections change: in the app, or through `ctx.library` (yours included). |
| `'game-removed'` | `{ id, name }` | *1.3.0.* The user removed a game that isn't installed from the library for good. The app has deleted its own data for it; delete yours (e.g. your storage entry for that id). |
| `'game-moved'` | `{ from, to }` | *1.6.94.* An [owned game](#stores) was installed: move what you keep under id `from` to id `to`. |
| `'app-quit'` | none | Just before extensions are turned off on quit. |

**IPC with the page script.** Channels are private to the extension: another
extension can't call or receive them.

| Member | Description |
| --- | --- |
| `ctx.ipc.handle(channel, fn)` | Answer `glm.invoke(id, channel, ...args)` from the page. `fn(...args)` may return a value or a promise; the page gets the result (structured-clone: plain data only). If `fn` throws, the page's promise rejects. Registering a channel that already has a handler throws. |
| `ctx.ipc.send(channel, payload)` | Deliver `payload` to `glm.on(id, channel, cb)` listeners in the page. Ignored after the extension is turned off. Not queued: a message sent while the window is loading or reloading is lost, so the page should also ask for current state with `glm.invoke` when its script starts. |

Calling a channel with no handler, or an extension that isn't running, rejects
the page's promise with an error.

**Calls between extensions.** One extension's main script can offer named
functions that other extensions' main scripts call. Nothing else is shared:
`ctx.ipc` channels stay private.

| Member | Description |
| --- | --- |
| `ctx.extensions.provide(name, fn)` | Let other extensions call `fn(...args)`. `name` is lowercase letters, digits, `.` and `-` (starting with a letter or digit), e.g. `overlay.toggle`. Providing a name twice throws. Removed when the extension is turned off. |
| `ctx.extensions.call(extId, name, ...args)` | Call what extension `extId` provides as `name`. Returns a promise of the result. Arguments and the result are copied with `structuredClone`, so pass plain data: functions, class instances with methods, and live objects don't cross. Rejects when `extId` isn't running or doesn't provide `name`, when the arguments or result can't be copied, when `fn` throws (the message names the extension and the call), and after the calling extension is turned off. |
| `ctx.extensions.has(extId, name)` | `true` when `extId` is running and provides `name` right now. |

The user can turn the other extension off, or it can fail to start, at any
time, even between `has()` and `call()`. Always handle a rejected `call()`,
and treat what you got back as a snapshot:

```js
// In nvidia-graphics: ctx.extensions.provide('overlay.state', () => ({ available, visible }));
async function overlayState(ctx) {
  if (!ctx.extensions.has('nvidia-graphics', 'overlay.state')) return null;
  try {
    return await ctx.extensions.call('nvidia-graphics', 'overlay.state');
  } catch (err) {
    ctx.log.warn('Overlay state unavailable:', err.message);
    return null;
  }
}
```

**Per-game settings (`ctx.gameSettings`)** *(1.5.6)*. A declared, typed schema
for settings an extension keeps per game. The app can show them to the user
outside the extension's own page: today the streaming clients' **pre-launch
panel** (Game Streaming on another PC, Phone Streaming on a phone) lists them
before a game starts, so a paired device can change them. A local panel could
render the same groups later.

| Member | Description |
| --- | --- |
| `ctx.gameSettings.register(group)` | Declare a group: `{ id, title, order?, fields, get(gameId), set(gameId, values) }`. `id` is lowercase letters, digits, `.` and `-`; its full key is `"<extensionId>/<id>"`. `order` (default 100) sorts the groups; lower comes first (Stream Settings, part of the streaming extensions, uses 0; the app's own **Game** group 10). `fields` is an array, or a function of the game (a frozen copy) that returns one, for fields that depend on the game (Mod Manager: one per mod). `get` returns the values (`{ key: value }`, may be async); `set` saves a change (may be async; throw to report an error). Returns an unregister function; the group is removed when the extension is turned off, like an `ipc.handle`. Registering the same `id` twice throws. |
| `ctx.gameSettings.list(gameId, options?)` | Every running extension's groups for an installed game, with values: `[{ group, extensionId, extensionName, title, order, fields, values, error? }]`. Hidden games are refused unless `{ includeHidden: true }`. For streaming extensions; others rarely need it. |
| `ctx.gameSettings.set(gameId, groupKey, values, options?)` | Change some of one group's values, checked as below. Resolves to `{ values, error? }`: the group's values read again after `set` (with `error` when `set` threw). Rejects when the change is refused. |

A field is `{ key, label, type, help? }` plus, by type:

| `type` | Also | Allowed values |
| --- | --- | --- |
| `'boolean'` | | `true` / `false` |
| `'enum'` | `options: [{ value, label }]` (1 to 100; a plain string or number is its own label) | exactly one of the option values: strings (at most 200 characters) or finite numbers |
| `'number'` | `min`, `max` (required), `step?`, `unit?` (e.g. `'fps'`) | a finite number in `min`–`max`, and a whole number of `step`s from `min` when `step` is given |

`key` is letters, digits, `_`, `.` and `-` (at most 64); at most 100 fields a group.
A schema that breaks these rules throws in `register` (or, for a `fields`
function, makes that group show an error).

**What `set` receives.** Only what passed the app's checks: the game is installed
(in the last scan; hidden games are refused to streaming clients), your
extension is running, every key is one of the group's fields, and every value is
allowed by its field. Anything else is refused before your code runs, with a
message naming the field. `values` holds only the keys being changed. What
`get` returns is cleaned the same way before anyone sees it: undeclared keys are
dropped, and a value the schema doesn't allow is shown as `null` (none chosen).
Each group's `get` and `set` run on their own, with time limits (5 s and 60 s):
one extension's failure shows as an error on its own group only.

**Security rule: only settings that are safe for a paired device to change.**
A device paired for streaming is trusted to play, not to run programs on this
PC. A field must never be free text that becomes a path, a command, launch
arguments, a URL or a key combination, which is why there is no text type: a
string is only ever one of an enum's fixed options. Never declare anything that
runs a program or touches arbitrary files: custom launch commands and their
"Start in", launch arguments, full screen or overlay shortcuts, save folders,
adding or removing mod files. Choosing between fixed, safe things this PC
already has (the game's own scanned executables, Steam, an existing mod's
on/off) is fine. Streaming extensions also check that the device is paired and
limit how often one device may change settings (`_streaming/game-settings-remote.js`).

```js
ctx.gameSettings.register({
  id: 'game',
  title: 'Performance Mode',
  fields: [{ key: 'on', label: 'Switch to the performance power plan while this game runs', type: 'boolean' }],
  get: gameId => ({ on: isOn(gameId) }),
  set: (gameId, { on }) => setOn(gameId, on), // `on` is a boolean: the app checked it
});
```

**Before a launch**

| Member | Description |
| --- | --- |
| `ctx.onBeforeLaunch(handler)` | Run `handler(game)` just before a game is started from the app or a desktop shortcut, and returns an unsubscribe function. `game` is a frozen copy (with `customName` / `customGenres`) plus `launchWith`: the exe path, or `'steam'` when Steam starts it (*1.5.6:* for a custom command, its program's path), and *1.5.6:* `launched`: `{ kind: 'exe' \| 'steam' \| 'custom', program, args, cwd }`, what is about to be started (see [Launch commands](#launch-commands)). *1.6.84:* `requestedExtension` is the extension id another program named with `--with=<id>` next to `--launch-game=`, else `null`: when it's yours, do your kind of launch. The launch waits for the handler's promise. |

All extensions' handlers run at the same time and the launch waits at most **10
seconds** for all of them together, then starts the game anyway. A handler that
throws or rejects is logged and doesn't stop the launch. Use this for setup that
must be in place when the game's process starts (the NVIDIA extension writes the
game's driver profile here); keep it quick, since the user is waiting. It isn't
called for games started outside the app, and `'game-launched'` still follows
once the game has started.

**After a game closes**

| Member | Description |
| --- | --- |
| `ctx.onAfterExit(handler)` | Run `handler(game)` once a game started from the app (or a desktop shortcut) is over, and returns an unsubscribe function. The pair of `onBeforeLaunch`: use it to undo per-launch setup or to act on what the game left behind. |

`game` is a frozen copy (with `customName` / `customGenres`, and `playtime`
already updated) plus:

- `launchedWith`: the exe path or `'steam'` (*1.5.6:* for a custom command,
  its program's path).
- *1.5.6:* `launched`: `{ kind, program, args, cwd }`, what was started (see
  [Launch commands](#launch-commands)), or `null` for a session saved by an
  older version of the app.
- `outcome`:
  - `'played'`: the game ran and the session counted towards play time
    (`'session-ended'` was emitted too);
  - `'short'`: it ran, but for less than 30 seconds, too short to count. A
    short run is taken for a launcher handing over to the game, so the app
    keeps waiting for the game until 10 minutes after the launch: this outcome
    arrives then, not when the game closes;
  - `'not-started'`: no process from the game's folder appeared within 10
    minutes;
  - `'launch-failed'`: starting it failed after the before-launch handlers ran.
- `session`: `{ start, end, durationMs }` (milliseconds) when the game ran,
  else `null`. `end` is the last time it was seen running, up to 30 seconds
  before it actually closed.
- `appWasClosed`: `true` when the game was last seen in an earlier run of the
  app, i.e. it closed while the app was closed. The handler then runs shortly
  after the app starts again.

All extensions' handlers run at the same time. Nobody waits for them, but if
the window was closed while the game ran (the app sits in the tray), the app
waits for them, at most **2 minutes** together, before it quits. A handler
that throws or rejects is logged. Games found running again after the app
restarts get one handler call when they close; a game launched twice while
it's already running gets one.

**Save backups**: the app's own save backups (a game's **Saves** section),
for extensions. Every method checks the game id against the last scan, and
refuses games that aren't installed.

| Member | Description |
| --- | --- |
| `ctx.saves.folders(gameId)` | Promise of `{ manual, folders: [{ path, source, exists }] }`: the folder the user chose (`manual: true`) or the ones found automatically. `null` for an unknown game. |
| `ctx.saves.backups(gameId)` | Promise of the game's backups, newest first: `[{ name, createdAt, bytes, kind, madeBy }]`. `kind` is `'manual'`, `'before-restore'` or `'auto'` (made by an extension, whose id is `madeBy`). `createdAt` is an ISO date string. |
| `ctx.saves.backUp(gameId)` | Back up the save folders now, marked as made by your extension. Never shows a dialog: saves over 1 GB are refused (`tooLarge: true`). Resolves to `{ success, name, path, bytes }` or `{ success: false, error, busy? }`; `busy` means a backup or restore of that game is already running. The open game panel refreshes by itself. |
| `ctx.saves.deleteBackup(gameId, name)` | Delete a backup **your extension made**; any other backup is refused. Resolves to `{ success, error? }`. |

Backups go to the folder chosen in Settings, as `<game>\<date> auto\`, and the
user can restore them like any other ("made automatically by an extension").

**Library**: the user's favorites, hidden games and collections. Reads return
frozen copies of what is saved. Writes check every game id against the games
the app knows (installed or not, *1.3.0*), save right away, update the window live and emit `'library-changed'`;
each returns `{ success: true, changed }` (`changed: false` when it was already
so) or `{ success: false, error }`. They never throw.

| Member | Description |
| --- | --- |
| `ctx.library.favorites()` | Ids of favorite games. |
| `ctx.library.hidden()` | Ids of hidden games (left out of every view except **Hidden**). |
| `ctx.library.collections()` | `[{ id, name, gameIds }]`. `gameIds` may include games that aren't in the current scan (e.g. on an unplugged drive). |
| `ctx.library.setFavorite(gameId, on)` | Add (`on === true`) or remove a favorite. |
| `ctx.library.setHidden(gameId, on)` | Hide or unhide a game. |
| `ctx.library.addToCollection(collectionId, gameId)` / `removeFromCollection(collectionId, gameId)` | Change a collection's games. |
| `ctx.library.createCollection(name, gameIds?)` | Make a collection (name trimmed, at most 60 characters, not already used, case ignored). Returns `{ success, collection }`. |

There is no way to rename or delete the user's collections, or to change
recently played: those stay the user's. Writes are refused (`"The library has
not been loaded yet"`) on the very first start after an upgrade from a version
that kept favorites in the window, until the window has moved them. If the user
and an extension change the same list at the same moment, the last write wins.

**Toasts**

| Member | Description |
| --- | --- |
| `ctx.notify(message, type?)` | Show a toast in the app window, like `glm.notify`. `type` is `'info'` (default), `'success'` or `'error'`; the message is trimmed to 300 characters. Held until the window has loaded (also across the reload when an extension is turned off); lost if the window is closed to the tray. Ignored after the extension is turned off. |

**Genres, covers and descriptions**: see [Suggested genres, covers and
descriptions](#suggested-genres-covers-and-descriptions).

| Member | Description |
| --- | --- |
| `ctx.genres.suggest(gameId, { genres, source, notAGame? })` | Suggest genres for a game. |
| `ctx.genres.clear(gameId)` | Remove this extension's genre suggestion for a game. |
| `ctx.genres.clearAll()` | Remove all of this extension's genre suggestions. |
| `ctx.genres.steam` | Steam's genre names (frozen array), e.g. to make suggestions match Steam's. |
| `ctx.metadata.suggest(gameId, { source, cover?, hero?, description? })` | Suggest a cover, a banner and/or a short description for a game. |
| `ctx.metadata.clear(gameId)` / `ctx.metadata.clearAll()` | Remove this extension's metadata suggestion for a game / for all games. |

**Cleanup and logging**

| Member | Description |
| --- | --- |
| `ctx.onDispose(fn)` | Run `fn` when the extension is turned off, after `deactivate()`. |
| `ctx.log.info / warn / error(...args)` | Console output prefixed with `[ext:<id>]`. |

### Electron in the main script

The main script runs in Electron's main process, so it can
`require('electron')` and use main-process modules such as `globalShortcut`,
`BrowserWindow` and `screen`. The host knows nothing about what you create this
way, so **`deactivate()` must undo all of it**:

- `globalShortcut`: unregister only the accelerators you registered
  (`globalShortcut.unregister(accelerator)`), never `unregisterAll()`, which
  would remove the app's and other extensions' shortcuts too. `register` returns
  `false` when another program already has the key: tell the user. Prefer
  registering only while it's needed (the NVIDIA extension registers its overlay
  key only while a game from the app is running).
- `BrowserWindow`: `destroy()` every window you made. A hidden window left behind
  keeps the app from quitting. Give it a sandboxed `preload` with
  `contextIsolation: true` and `nodeIntegration: false`, and talk to it over its
  own `win.webContents.ipc` (`handle` / `on`), not the global `ipcMain`, so its
  channels go away with the window and can't clash with the app's.
- Don't touch the app's own windows or the global `ipcMain`, `app` or `session`
  settings.

For a panel inside the app window, use `glm.openOverlay` from the page script
instead. A separate `BrowserWindow` is for things shown outside the app, such as
the NVIDIA extension's always-on-top window over a running game
(`nvidia-graphics/overlay-window.js`).

## Suggested genres, covers and descriptions

### Genres

Genres belong to the app: Steam genres from the scan, and genres the user sets
with **✎ Edit genres** in a game's panel. An extension can add *suggested*
genres for games. The app shows one genre list per game, the first of these that
exists, and uses the same list for the genre filter and "Uncategorized":

1. genres the user set by hand (`customGenres`),
2. else Steam's genres (`genres`, when not empty),
3. else a suggestion from an extension. If several extensions suggest genres for
   the same game, the one whose id sorts first wins.

`ctx.genres.suggest(gameId, suggestion)`:

- `genres`: array of strings. Trimmed, at most 40 characters each, duplicates
  dropped, at most 20. An empty array is allowed: the game shows "No genres", but
  the suggestion still exists, so page code can tell "answered" from "never asked".
- `source`: required, non-empty (at most 100 characters). Shown as
  "(suggested by *source*)" after the genres.
- `notAGame: true` means the program isn't a game (a launcher, a tool). The app
  shows "(*source* thinks this isn't a game)" and a **◌ Hide it** button.
- Throws if `genres` isn't an array or `source` is empty.

Suggestions live **in memory only**, per extension, and exist only while the
extension is on. Turning it off removes them from the app right away. Save them
yourself (e.g. in `ctx.storage`) and suggest them again in `activate()`; this
needs no rescan. They can be set for any game id, also before the first scan, and
are kept across rescans. Changes reach the window in one batch per tick, so
restoring hundreds of saved suggestions in a loop is fine.

In the page, each game has `genreSuggestion`: `{ genres, source, notAGame,
extensionId }` for the suggestion the app uses, or `null`. Use
[`glm.registerGenreAction`](#windowglm-reference) to add a button (like "✦ Ask
AI") to the genres row.

### Covers, banners and descriptions

`ctx.metadata.suggest(gameId, { source, cover?, hero?, description? })` works
like genre suggestions: in memory only, per extension, removed when the
extension turns off, kept across rescans, sent to the window in one batch per
tick, and when several extensions suggest for the same game, the one whose id
sorts first wins (its whole suggestion: fields it leaves out aren't taken from
another extension).

- `source`: required, non-empty (at most 100 characters). Shown as "(from
  *source*)" after the description.
- `cover`: the tile image (portrait, 2:3 like Steam's library art). `hero`: the
  banner at the top of the game panel (wide). Each is either
  - a `data:image/png|jpeg|gif|webp;base64,…` URL, or
  - a full path to a `.png`, `.jpg`, `.gif` or `.webp` file inside
    `ctx.dataPath` (or the extension's own folder). The file is read each time
    the window shows it, so it must stay there.

  At most **2 MB** each. Without a `hero`, the game panel shows the cover, as
  it does for games that have no banner.
- `description`: plain text, whitespace collapsed to single spaces, at most 500
  characters. Shown in the game panel under the buttons.
- At least one of `cover`, `hero` or `description` is required. Throws when the
  suggestion isn't acceptable (bad data URL, file outside the allowed folders,
  missing or too large, unknown image type).

Which image is shown, first that exists: the cover the user picked with **◩
Change cover** (it replaces both the tile and, for folder games, the banner),
else the extension's suggestion, else the art the scan found (Steam library
art, or an image in the game folder), else the exe's icon. The app has no
description of its own, so a suggested one is always shown.

In the page, each game has `metadataSuggestion`: `{ source, description, cover,
hero, rev, extensionId }` (`cover` and `hero` are booleans: the image itself is
only sent when a tile or panel shows it), or `null`.

## Page script and `window.glm`

The `renderer` script is a classic script (not a module) that runs once when the
extension is turned on, or when the window loads with it on. Use only
`window.glm` and `window.api.ext`, not the app's own globals, which may change.
Wrap the script in `(() => { ... })()` to keep its variables private. There is
no "page deactivate": when the extension is turned off the window reloads.

**Checking for features.** `glm.apiVersion` stays `1` while the API only grows.
Members added after the first version are listed below with the app version
that added them; check with `glm.has(name)` before using one, so your extension
still loads (with less) in an older app:

```js
if (glm.has && glm.has('registerTileBadge')) {
  glm.registerTileBadge({ id: 'my-extension:note', render: game => notes[game.id] || '' });
}
```

(`glm.has` itself is new in 1.2.0, hence `glm.has &&`.)

### `window.glm` reference

| Member | Description |
| --- | --- |
| `glm.apiVersion` | `1` |
| `glm.registerSettingsSection({ id, title, render(el), onOpen?(el) })` | Adds your settings to your extension's row on **Settings → Extensions**, folded under a **Settings** toggle the user expands (*1.4.0*; earlier versions listed them loose in Settings). `title` defaults to your extension's name and is only shown when you register more than one section; each then folds under its title (*1.6.91*). `render(el)` fills `el` once, when registered. `onOpen(el)` runs each time Settings opens, and right away if Settings is already open. Returns an unregister function. Ids must be unique per page. |
| `glm.registerGameDetailSection({ id, title?, summary?(game), render(game), onClick?, onChange?, onInput?, includeUninstalled? })` | Adds a collapsible section to the game panel, between **Saves** and **Launch options** (*1.4.0*: collapsible, closed until the user opens it; which sections are open is remembered). `title` (at most 40 characters, default: your extension's name) heads it; `summary(game)` returns a short text (at most 60 characters) shown on the header, so a closed section still says something, e.g. `'On'` or the current status. `render(game)` returns an HTML string (`''` for no section) and runs every time the panel renders. `onClick(event, game)`, `onChange(…)` and `onInput(…)` receive those events from inside the section. Shown for games that [aren't installed](#games-that-arent-installed) only with `includeUninstalled: true` (*1.3.0*). Returns an unregister function. |
| `glm.registerGenreAction({ id, render(game), onClick?, includeUninstalled? })` | Adds a button (or any HTML) to the genres row of the game panel, after **✎ Edit genres**. `render(game)` returns an HTML string (`''` for nothing) and runs every time the row renders. `onClick(event, game)` receives clicks inside it. The row isn't re-rendered while the user is editing genres. `includeUninstalled` as above. Returns an unregister function. |
| `glm.refreshGameDetail()` | Re-render the open game panel's extension sections and genre-row buttons, e.g. after async data arrives or your state changes. |
| `glm.onGameDetailOpen(cb, options?)` | `cb(game)` whenever an installed game's panel opens; any game's with `{ includeUninstalled: true }` (*1.3.0*). Returns an unsubscribe function. |
| `glm.openOverlay({ html, className?, onClose? })` | Opens a modal above everything, Settings included, and returns `{ element, body, close() }`. `html` goes into `body`; `className` is added to the inner `.modal`. Closed by its × button, a click on the backdrop, **Escape** (closes only the top overlay, not Settings or the game panel under it) or `close()`. `onClose` runs once, however it was closed. |
| `glm.notify(message, type?)` | Shows a toast. `type` is `'info'` (default), `'success'` or `'error'`. |
| `glm.escapeHtml(value)` | Escapes text for HTML. Use it for every value you put into `render` output or `innerHTML`. |
| `glm.getGame(id, options?)` / `glm.getGames(options?)` | Frozen (shallow) copies of installed games as the page knows them: the fields listed under [`ctx.games`](#ctx-reference) plus `displayName` and `genreSuggestion`. With `{ includeUninstalled: true }` (*1.3.0*), also games that aren't installed. |
| `glm.currentGameId()` | Id of the game whose panel is open, or `null`. |
| `glm.displayName(game)` | The name the app shows for a game: the user's custom name, else the scanned name. |
| `glm.effectiveGenres(game)` | The genres the app shows for a game (hand-edited, else Steam, else suggested). |
| `glm.invoke(id, channel, ...args)` | Calls `ctx.ipc.handle(channel)` in the main script; returns a promise. Same as `window.api.ext.invoke`. |
| `glm.on(id, channel, cb)` | Listens for `ctx.ipc.send(channel, payload)`; returns an unsubscribe function. Same as `window.api.ext.on`. |
| `glm.has(name)` | *1.2.0.* `true` if this app has `glm[name]`. |
| `glm.registerSortOption({ id, label, compare, defaultDirection? })` | *1.2.0* (*1.5.6:* `defaultDirection`). See [The library view](#the-library-view-sort-filters-badges-toolbar-game-menu). |
| `glm.registerFilter({ id, label, type?, options?, allLabel?, title?, test })` | *1.2.0.* As above. |
| `glm.registerTileBadge({ id, render })` | *1.2.0.* As above. |
| `glm.registerToolbarButton({ id, title, icon, onClick, isActive? })` | *1.2.0.* As above. |
| `glm.registerGameMenuItem({ id, label, when?, onClick })` | *1.2.0.* As above. |
| `glm.onGamesChanged(cb)` | *1.2.0.* `cb()` after the games change: a scan, a name or genres edited, genre or metadata suggestions, play time, favorites, hidden games or collections (by the user or through `ctx.library`). Called once per batch of changes, a moment after them. Returns an unsubscribe function. |
| `glm.refreshLibrary()` | *1.2.0.* Re-render the library (tiles and their badges, filter options, toolbar buttons) on the next frame. Call it after your data changes; many calls in a row cost one render. |
| `glm.registerLaunchAction({ id, label, title?, when?(game), onClick(game) })` | *1.5.6.* A button under the game panel's **Launch** button, for another way to start the game (the Mod Manager's **Play modded**). Installed games only. `label` is a string or `(game) => string`, shown after "▶ " (at most 40 characters, text only); `title` (string or function) is its tooltip; the button is left out while `when(game)` is falsy. The app's own Launch button and its target are untouched. Pair it with `ctx.games.launch(gameId, { exe })`. Re-rendered with `glm.refreshGameDetail()`. Returns an unregister function. |
| `glm.getCollections()` | *1.2.0.* The user's collections, frozen: `[{ id, name, gameIds }]`. To change them, use `ctx.library` in the main script. |

The `game` passed to `render` and event callbacks is one of these frozen views.
Since 1.2.0 views also have `favorite` and `hidden` (booleans) and
`metadataSuggestion` (see [Covers, banners and
descriptions](#covers-banners-and-descriptions)). Errors thrown by your
callbacks are logged to the window's console, prefixed `[ext:<id>]`, and the
rest of the page keeps working; see [When your callbacks
fail](#when-your-callbacks-fail).

**Settings are kept when the user presses Save** *(1.6.91)*. Save a control in its
`change` event, as before: while Settings is open the app holds that event back
and delivers it on **Save**, or puts the old value back on **Discard**. You need
no code for it, but:

- `input` events aren't held. Use them for what should follow a change at once: a
  preview, or showing the fields that belong to an option. Don't save in them.
- A button's click isn't held, so it suits actions (connect, open a folder). If it
  changes a setting shown in a box, set the box's value and dispatch `change` on it.
- Put `data-save-now` on a box that isn't a setting by itself (a button reads it,
  or it only picks what's shown), or on an element around such boxes. Password
  boxes are never held.
- Give controls an `id`, so an unsaved value finds its control again if you draw
  that part of the section again.

Fold a long section with `<details class="setting-fold"><summary>Title</summary>…</details>`.

Inline handlers (`onclick="…"`) don't work (see below); attach listeners in
`render(el)` for Settings sections, or use the `onClick` / `onChange` / `onInput`
callbacks for game panel sections and genre actions. Give elements ids or data
attributes prefixed with your extension id, so they don't clash with the app's.

Useful app CSS classes: `setting-hint` (small grey text; add `error` or `ok` for
red or green), `toggle-row` (checkbox with a label), `secondary-btn`, `primary-btn`,
`link-btn`, `action-btn secondary small`, `backup-row` (a row of buttons),
`secondary-btn field-btn` (small button beside a field). Colors are CSS variables
such as `--accent`, `--text-primary`, `--text-secondary`, `--text-muted`,
`--bg-primary`, `--bg-tertiary`, `--border-color`. Settings sections get the
classes `setting-group ext-settings-section`; text inputs and selects inside are
styled like the app's own.

### The library view: sort, filters, badges, toolbar, game menu

*App version 1.2.0 and later.* These add to the main library view. The app's
own sort options, its Genre and Folder filters and its own game menu items are
registered the same way (in `renderer.js`, owner `app`), so extensions' entries
sit beside them and behave the same.

**Ids.** Every id here is `"<your extension id>:<name>"`, e.g.
`"my-extension:rating"` (the name: letters, digits, `_`, `.` and `-`, at most 64
characters). Registering throws if the id has another form, names an
extension that isn't running, or is already used. Each `register…` returns an
unregister function.

**Games.** Callbacks get frozen game views, as `glm.getGame` returns (with
`displayName`, `favorite`, `hidden`, `genreSuggestion`, `metadataSuggestion`).
Within one render the same view is reused for a game, so sort, filter and badge
callbacks don't pay for a copy each call.

| Method | What it adds |
| --- | --- |
| `registerSortOption({ id, label, compare(a, b), defaultDirection? })` | A sort field in the sort menu (the **⇅** button) and **Settings → General → Default Sort**, after the app's own (Name, Size, Play time, Last played, Date added). `compare` returns a number like `Array.prototype.sort`'s; ties are sorted by name A→Z. `label` at most 40 characters. *1.5.6:* the user can sort either way: `compare`'s own order is the field's natural one, and the reversed order negates `compare` (ties still go A→Z). Where games without a value go (an empty status, say) is up to your `compare`, and they move with the order when it's reversed; put them last in both directions yourself if you want that. `defaultDirection` (`'asc'`, the default, or `'desc'`) says which way your `compare` runs, for the ↑/↓ arrow shown next to the label: `'desc'` if it puts the largest or newest first. It doesn't change the order. The choice (field and direction) is saved; if your extension is off (or its option isn't registered yet while the page loads), games sort by name until it is. The **Recently Played** view always sorts by recency. |
| `registerFilter({ id, label, type: 'select', options, allLabel?, title?, test(game, value) })` | A drop-down in the filter bar, after Genre and Folder. `options` is an array of `{ value, label }` (or plain strings), or a function `(games) => array` that runs each time the filter bar refreshes, with the games that aren't hidden (for counts like "Action (12)"). At most 200 options; values are non-empty strings and `'all'` is reserved for the first option, labelled `allLabel` (default "All"). `test(game, value)` runs for the chosen value and returns `true` to keep the game. A value that's no longer offered goes back to "All". |
| `registerFilter({ id, label, type: 'toggle', title?, test(game, true) })` | An on/off button in the filter bar. While it's on, `test(game, true)` must return `true` to keep a game. |
| `registerTileBadge({ id, render(game) })` | A small label on grid tiles (over the top-left of the cover) and list rows (after the name). `render` returns text, `{ text, title?, tone? }`, or nothing (`''`, `null`, `undefined`, `false`) for no badge. **Text only**: it's escaped, and cut to 24 characters. `tone` is `'accent'` (default), `'info'`, `'success'`, `'warning'`, `'danger'` or `'muted'`; `title` is the tooltip. A tile shows at most 4 badges, in registration order. |
| `registerToolbarButton({ id, title, icon, onClick(event), isActive?() })` | A button in the header, before the grid/list buttons. `icon` is short text (a symbol or emoji; the first 4 characters are shown), `title` its tooltip. If `isActive` is given, the button shows pressed while it returns `true`; it's checked after each click and on `glm.refreshLibrary()`. |
| `registerGameMenuItem({ id, label, when?(game), onClick(game), includeUninstalled?, cover? })` | An item in the menu that opens when a tile or list row is right-clicked, after the app's items (Launch, Show details, Add to / Remove from favorites, Open folder, Hide / Unhide; for games that aren't installed, Install via Steam and Remove from library) and a separator. `label` is a string or `(game) => string` (at most 60 characters shown); the item is left out when `when(game)` returns something falsy, and for games that [aren't installed](#games-that-arent-installed) unless `includeUninstalled: true` (*1.3.0*). With `cover: true` (app 1.6.83) the item is also in the game panel's More menu, beside the app's own cover choice. |

Filters are combined: a game is shown only if it passes every filter that's on,
the search and the current view. **✕ Clear filters** turns all of them off,
extensions' included.

*1.3.0:* games that [aren't installed](#games-that-arent-installed) are in the
library only while the app's **Show** filter includes them. Then your sort,
filter and badge callbacks get them too (check `game.installed` if it
matters); filter `options(games)` gets them as well. The app's own
"Uninstalled" / "Offline" badge comes before extensions' badges.

```js
(() => {
  const glm = window.glm;
  const ratings = new Map(); // game id -> 1..5, loaded from your main script

  glm.registerTileBadge({
    id: 'my-ratings:stars',
    render: game => (ratings.has(game.id) ? { text: '★'.repeat(ratings.get(game.id)), tone: 'warning' } : ''),
  });
  glm.registerSortOption({
    id: 'my-ratings:best',
    label: 'Best Rated',
    compare: (a, b) => (ratings.get(b.id) || 0) - (ratings.get(a.id) || 0),
  });
  glm.registerFilter({
    id: 'my-ratings:min',
    label: 'Rating',
    allLabel: 'Any rating',
    options: [{ value: '4', label: '4★ and up' }, { value: '5', label: '5★ only' }],
    test: (game, value) => (ratings.get(game.id) || 0) >= Number(value),
  });
  glm.registerGameMenuItem({
    id: 'my-ratings:rate',
    label: game => (ratings.has(game.id) ? 'Change rating…' : 'Rate…'),
    onClick: game => openRatingOverlay(game), // e.g. with glm.openOverlay
  });

  glm.invoke('my-ratings', 'get-all').then((saved) => {
    for (const [id, stars] of Object.entries(saved)) ratings.set(id, stars);
    glm.refreshLibrary(); // badges, sort and filter now see the data
  });
})();
```

**Performance.** `render`, `compare` and `test` run for every game on every
render of the library: when it opens, after a scan, on every search keystroke,
filter or sort change. Keep them to a lookup in data you already have (a `Map`
by game id); never call `glm.invoke`, read the DOM or format dates there. Load
data up front or in `onGamesChanged`, then call `glm.refreshLibrary()`. Measured
with 500 games, three badges, an extension sort and three extension filters, a
full re-render took about 55 ms against about 42 ms for the app alone.

### When your callbacks fail

Every callback you give the app runs through a guard (`callContribution` in
`contributions.js`), so a bug in an extension costs its own contribution, not
the library:

- An exception, or a return value of the wrong kind (a `compare` that doesn't
  return a finite number, a `test` that doesn't return `true` / `false`, a
  `render` that returns a number or an array, options that aren't an array, a
  label function that returns an empty string), is logged to the window's
  console as `[ext:<id>] <kind> "<id>" <callback> failed: …` and that
  contribution is skipped: the badge isn't drawn, the filter keeps every game,
  the menu item is left out. A sort whose `compare` fails falls back to sorting
  by name for that render.
- It's logged once per render, not once per game.
- A sort option, filter, badge, toolbar `isActive` or menu item `when` /
  `label` that fails in **3 separate renders** (or menu openings) is switched
  off until the window reloads, and the console says so (`… turned off until
  the window reloads`). A switched-off sort or filter disappears from its menu
  and stops applying.
- `onClick` callbacks (toolbar buttons, menu items) are logged when they throw
  or their promise rejects, but stay on: each click is the user asking again.
- Mistakes at registration time (a bad id, a missing function, `options` that
  isn't an array) throw from `register…` right away, so you see them while
  developing.

## How extension files reach the page

- The main process serves the files of **running** extensions under a private URL
  scheme: `glm-ext://<id>/<path inside the folder>`. Paths outside the folder,
  and extensions that aren't running, get a 404. Content types come from the
  file extension (`.js`, `.css`, `.json`, images, `.woff2`).
- `extensions-ui.js` adds `<link rel="stylesheet">` for `styles` and
  `<script>` for `renderer`, with `?v=<version>` added, so a new version isn't
  served from cache. While developing, a window reload (turning the extension off
  reloads the window) also picks up changes.
- The page's Content Security Policy is
  `default-src 'self'; script-src 'self' glm-ext:; style-src 'self' 'unsafe-inline' glm-ext:; img-src 'self' data:`.
  So: scripts only from the app and `glm-ext://` (no inline `<script>`, no
  `eval`, no inline event attributes); styles from the app, `glm-ext://`, and
  inline `style="…"` attributes; images only from the app or `data:` URLs (to
  show an image from your folder, read it in the main script and send a `data:`
  URL). The page can't fetch the network; do that in the main script.
- Extension stylesheets load after `styles.css`, so equal-specificity rules in
  them win. Prefix your class names (e.g. `ai-…`, `pad-…`) to avoid touching the
  app's own elements.

## Saved data

| What | Where |
| --- | --- |
| Genre and metadata suggestions | Memory only: suggest them again in `activate()` |
| Which extensions are on | App store key `extensions` (`{ "<id>": true }`) |
| `ctx.storage` | App store key `ext:<id>` (an object of your keys) |
| Files | `ctx.dataPath` = `%APPDATA%\game-library-manager\extension-data\<id>\` |

The app store is `%APPDATA%\game-library-manager\config.json` (electron-store).
Storage and the data folder are kept when an extension is turned off or removed.

**Migrating from built-in features (`legacyStoreKeys`).** When a built-in feature
becomes a bundled extension, list the old store keys in `legacyStoreKeys`. The
first time the extension is activated (when `ext:<id>` doesn't exist yet), each
listed key that exists is copied into its storage under the same name, e.g. the
old `aiGenreCache` key becomes `ctx.storage.get('aiGenreCache')`. The old keys
are left in place so an older app version still finds them, and are never read
again. Combine with `enableIfLegacy` if the feature had an on/off setting.

**Library export and import** (Settings → Library & Data):

- Export includes what the app remembers of every game (`knownGames`, so
  uninstalled games survive an import; a backup made before 1.3.0 leaves the
  current ones alone), and the storage (`ext:<id>`) of every extension found in either
  folder, on or not, under `extensionData`. Not included: which extensions are
  on, files in `ctx.dataPath`, and storage left behind by extensions that are no
  longer in either folder.
- Import replaces the storage of each extension the backup has data for and
  leaves other extensions' storage alone. Running extensions whose data was
  replaced are restarted (deactivated and activated) so they use it.
- Backups from before AI genre detection became an extension have top-level
  `aiGenreSettings` / `aiGenreCache`; import puts them into the `ai-genres`
  extension's storage (`src/library-backup.js`).
- Imported data may come from an older version of your extension, or be edited
  by hand. Check what you read from storage and fall back to defaults.

## Packaging (bundled extensions)

- `package.json` `build.files` includes `extensions/**/*` (except this README),
  so `npm run build` packs every bundled extension into `app.asar`. Nothing else
  is needed for plain JS, CSS and JSON files.
- Inside an installed build, `ctx.extensionPath` is inside `app.asar`. Electron
  lets Node's `fs` and `require` read from it, but **other programs can't**:
  `child_process` can't run an `.exe` from there, and a compiler can't read a
  source file there. Either copy the file to `ctx.dataPath` first (the controller
  does this with `pad-helper.cs` before compiling it), or add it to
  `build.asarUnpack` in `package.json` so it's unpacked to
  `app.asar.unpacked/extensions/<id>/…` (then replace `app.asar` with
  `app.asar.unpacked` in the path). No bundled extension uses `asarUnpack` today:
  the controller and NVIDIA extensions both read their `.cs` source with `fs`
  and write it to `ctx.dataPath` before compiling.
- Never write into `ctx.extensionPath`; it's read-only in installed builds.
- Installed extensions (in `%APPDATA%`) are plain folders and have none of these
  limits.
- After a build, check that the files are there:
  `npx asar list "dist/win-unpacked/resources/app.asar" | findstr extensions`.

## Walkthrough: a small extension

An extension that shows a game folder's size in the game panel.

`folder-size/manifest.json`:

```json
{
  "id": "folder-size",
  "name": "Folder Size",
  "version": "1.0.0",
  "description": "Shows the game folder's size in the game panel.",
  "apiVersion": 1,
  "main": "main.js",
  "renderer": "renderer.js"
}
```

`folder-size/main.js`, which measures the folder in the main process:

```js
const fs = require('fs');
const path = require('path');

let ctx = null;

async function folderSize(dir) {
  let total = 0;
  for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await folderSize(full);
    else if (entry.isFile()) total += (await fs.promises.stat(full)).size;
  }
  return total;
}

function activate(context) {
  ctx = context;
  ctx.ipc.handle('size', async (gameId) => {
    const game = ctx.games.get(gameId); // only act on games the app scanned
    if (!game) return null;
    const bytes = await folderSize(game.path);
    return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  });
}

function deactivate() {
  ctx = null;
}

module.exports = { activate, deactivate };
```

`folder-size/renderer.js`, which shows it as a collapsible "Folder size" section in the game panel:

```js
(() => {
  const glm = window.glm;
  const sizes = new Map();

  glm.registerGameDetailSection({
    id: 'folder-size',
    title: 'Folder size',
    summary: (game) => sizes.get(game.id) || '',
    render: (game) => sizes.has(game.id)
      ? `<p class="setting-hint">Folder: ${glm.escapeHtml(sizes.get(game.id))}</p>`
      : '',
  });

  glm.onGameDetailOpen(async (game) => {
    if (sizes.has(game.id)) return;
    sizes.set(game.id, await glm.invoke('folder-size', 'size', game.id));
    if (glm.currentGameId() === game.id) glm.refreshGameDetail();
  });
})();
```

Things to notice: the main script checks the game id against `ctx.games`
instead of trusting a path from the page; the page escapes what it renders; the
page asks for data when a panel opens and re-renders when it arrives.

## Installing, testing and debugging

**Run from source.** `npm install`, then `npm start` (or `npm run dev`, which
also opens DevTools). Run it from a terminal: main-process output, including
`ctx.log` (`[ext:<id>] …`) and the host's own lines (`Extension <id> 1.0.0
activated (bundled)`, activation errors with stack traces), is printed there.

**Start from the template.** `extensions/_template/` in the repo is a small
working extension: a Settings section, a tile badge showing a note, and a
right-click menu item that edits the note in an overlay, saved by the main
script in `ctx.storage`. Copy the folder, name the copy after your id (e.g.
`my-ratings`), and change `"id"` and `"name"` in its `manifest.json` (and the
`EXT` constant in `renderer.js`). Folders starting with `_` are never loaded,
so the template itself doesn't show up in Settings.

**Install your extension.** Either:

- put the folder in `%APPDATA%\game-library-manager\extensions\<id>\` (**Open
  extensions folder** in Settings → Extensions opens it) and open Settings →
  Extensions; or
- use **Install from folder…** in Settings, which copies the folder. Install
  again after each change, or work directly in the installed folder.

Then turn it on with its switch. Bundled extensions are developed in
`extensions/<id>/` in the repo and work the same way.

**Reload code.** Turn the extension off and on: the main script is loaded fresh
and the window reloads. Changing `version` also forces fresh page files. Changes
to the app itself need an app restart.

**Debug the page side.** Open DevTools (`npm run dev`, or **View → Toggle Developer
Tools** / Ctrl+Shift+I). Errors from your callbacks are logged as `[ext:<id>]`; a
page script that fails to load logs `could not load glm-ext://…`. You can call
`glm.invoke('<id>', '<channel>', …)` from the console to test handlers.

**Check the off state.** Turn the extension off and make sure nothing of it is
left: no UI after the reload, no processes or timers (check Task Manager for
helper programs), no more log output.

**Your data during testing.** Running from source uses the same data folder as
the installed app (`%APPDATA%\game-library-manager`). Back up `config.json` if
you're testing migrations or imports.

## The bundled extensions

Read these as complete examples.

### `controller/`: Controller as Keyboard & Mouse

Play keyboard-and-mouse games with a PS4 (DualShock 4) or XInput controller.

- `main.js`: settings and per-game choices in storage (`controller`,
  `controllerGames`, taken over from the app's old keys with `legacyStoreKeys`);
  starts the helper only while a ticked game exists or the layout editor is
  open; pushes status to the page with `ctx.ipc.send`; follows `games-scanned`.
- `mapper.js`: copies `pad-helper.cs` out of the app into `ctx.dataPath`,
  compiles it with the .NET Framework's `csc.exe`, runs it as a child process
  and stops it in `deactivate()`.
- `renderer.js`: a Settings section, a per-game checkbox in the game panel
  (`registerGameDetailSection`), and a layout editor in `glm.openOverlay`.
- Shows: child processes and cleanup, files that must leave `app.asar`, overlays.

### `ai-genres/`: AI Genre Detection

Suggests genres for games without Steam or hand-edited genres, using a local
Ollama model. Requests only go to this PC or a private-network address.

- `main.js`: settings (`aiGenreSettings`) and saved answers (`aiGenreCache`) in
  storage, taken over with `legacyStoreKeys`; turned on once by `enableIfLegacy`
  for users who had the built-in detection on. In `activate()` it suggests every
  saved answer with `ctx.genres.suggest` (no model calls); after each scan it
  asks the model about games with no Steam, hand-edited or saved genres, one at a
  time; aborts requests in `deactivate()`.
- `ollama.js`: endpoint handling, the local-network check, model list, and the
  classification request (answers limited to `ctx.genres.steam`).
- `renderer.js`: the Settings section (on/off, Ollama address, model list with
  "↻ Check", status), and the "✦ Ask AI" button
  via `glm.registerGenreAction`.
- Shows: the suggested-genres API, legacy migration, network work in the main
  script, cancelling async work on deactivate.

### `nvidia-graphics/`: NVIDIA Frame Generation & Upscaling

Per-game NVIDIA driver settings (DLSS frame generation and Super Resolution
overrides, a frame rate limit) and an in-game overlay to change them, opened
with a global shortcut (default Alt+Shift+G). Needs an NVIDIA GPU; the DLSS
overrides only work in games that have DLSS built in.

- `nv-helper.cs`: a C# helper that talks to the driver's settings database
  through NVAPI (`nvapi64.dll`, `nvapi_QueryInterface`). It only touches the
  profile the driver uses for the game's exe (making a "GLM - <game>" profile
  when there is none), never the global profile. Also hands keyboard focus back
  to the game when the overlay closes.
- `drs.js`: the settings it offers, with their IDs and where they come from
  (NVIDIA's `NvApiDriverSettings.h`), what's left out and why (Smooth Motion,
  Image Scaling, Low Latency), and the client that compiles and runs the helper.
- `main.js`: saves each game's original values before the first change and puts
  them back exactly when the game is unticked, all its choices go back to "Game
  decides", or another exe is picked. Turning the extension off does that for
  every game in `deactivate()` (within the host's 5 seconds); the choices stay
  saved, and on the next activation (after the first `games-scanned` at app
  start) every ticked game whose profile doesn't match is written again. On
  quit (`app-quit`) the profiles are left as they are. Applies the choices in
  `ctx.onBeforeLaunch`; registers the overlay shortcut only while
  `ctx.games.playing()` has a game (`playing-changed`).
- `overlay-window.js` and `overlay/`: the always-on-top `BrowserWindow`, its
  sandboxed preload and page. Changes are written to the driver profile right
  away and take effect the next time the game starts. It shows over windowed
  and borderless games; games in exclusive full screen, and games that minimize
  when they lose focus, minimize while it's open and come back when it closes.
- `renderer.js`: the Settings section (shortcut, overlay on/off, GPU and driver)
  and the per-game section in the game panel.
- Shows: `ctx.onBeforeLaunch`, `playing-changed`, `globalShortcut` and a
  `BrowserWindow` from the main script, a native helper compiled from
  `ctx.dataPath`.

### `save-backup-on-exit/`: Back Up Saves After Playing

When a game started from the app closes, backs up its saves if a file changed
since the newest backup, and keeps the newest few automatic backups per game.

- `main.js`: settings (`settings`: how many to keep, only folders the user
  chose, toasts), games turned off (`skipped`) and the last result per game
  (`last`) in storage. Uses `ctx.onAfterExit` (outcomes `'played'` and
  `'short'` only), compares the newest file time in the save folders with the
  newest backup's `createdAt`, backs up with `ctx.saves.backUp` and deletes its
  own older backups with `ctx.saves.deleteBackup`. A generation counter stops
  work still running when the extension is turned off.
- `renderer.js`: the Settings section and, in the game panel, a "Back up saves
  after playing" checkbox with what happened last time. The same switch is in
  the right-click menu on a game's tile (`glm.registerGameMenuItem`, only when
  `glm.has` says the app has it). Toasts come from `main.js` through
  `ctx.notify`.
- Shows: `ctx.onAfterExit`, `ctx.saves`, `ctx.notify`, a game menu item behind
  a feature check, why the tray quit waits for after-exit work.

### `discord-presence/`: Discord Rich Presence

Shows the game you're playing as your Discord activity, for every game started
from the app (Steam or not), through the Discord desktop app on the same PC.
Discord needs an application ID for every activity, so the user makes a free
application in the Discord Developer Portal and pastes its ID in Settings; the
application's name is what Discord shows as the activity, the game's name is
the line under it (and, on Discord builds that support `status_display_type`,
the name in the member list).

- `discord-ipc.js`: a small client for Discord's local pipe
  (`\?\pipe\discord-ipc-0` … `-9`): the handshake, `SET_ACTIVITY` and ping/pong.
  No dependencies, no network and no Discord login. The activity is tied to the
  app's pid, and Discord drops it when the pipe closes.
- `main.js`: settings (`settings`), games kept off Discord (`hidden`) and
  per-game names to show instead of the app's (`names`) in storage. An optional
  global message (two lines) is shown the whole time the app is open, timed
  from app start; while a game runs it either stays (timed from the game's
  start) or gives way to the game, as the user chooses. Follows `playing-changed` and shows the most recently started game
  that isn't hidden, with its start time from `game.playtime.playingSince`,
  Steam header art for Steam games and optionally the total playtime. Connects
  only while there's something to show, tries again every 15 seconds if Discord
  isn't running, and closes the pipe when nothing is playing and in
  `deactivate()`, which clears the activity. If Discord rejects
  `status_display_type` it tries once without it.
- `renderer.js`: the Settings section (application ID with setup steps, display
  options, connection status, "↻ Connect", the global message) and, in the game panel, a "Show on
  Discord" checkbox with a field for the name Discord shows for that game.
- Shows: `playing-changed` with no launch hooks, a long-lived connection to
  another local program that is opened and closed on demand.

### `backlog-status/`: Backlog Status

Mark games as Backlog, Playing, Beaten or Dropped (or nothing), including games
that aren't installed any more.

- `main.js`: the statuses in storage (`statuses`: game id → `{ status, at }`)
  and one setting (`settings.autoPlaying`: launching a Backlog game marks it
  Playing, on by default, from `'game-launched'`). Checks ids with
  `ctx.games.get(id, { includeUninstalled: true })`; drops a game's status on
  `'game-removed'`; tells the page about changes it made itself with
  `ctx.ipc.send('changed')`.
- `renderer.js`: status buttons in the game panel, a "Set status…" item in the
  right-click menu that opens a small picker (`glm.openOverlay`), a tile badge,
  a Status filter with counts (including "No status"), a Status sort (Playing,
  Backlog, Beaten, Dropped, then none) and a Settings section with the setting
  and counts. All of them opt in to games that aren't installed.
- Shows: every library registry together behind `glm.has` checks,
  `includeUninstalled`, `'game-removed'`, keeping page data in a `Map` so badge,
  filter and sort callbacks are plain lookups.

### `game-notes/`: Game Notes

A notes box in every game's panel (installed or not), saved as you type.

- `main.js`: each game's notes are a text file in `ctx.dataPath\notes\`, named
  by a hash of the game id (ids are folder paths), written to a temporary file
  and renamed so a crash can't leave half a note. Storage keeps only a small
  index (`index`: game id → `{ file, updatedAt, chars, preview }`) and
  `settings.badge`. Saves of one game are queued so an older text can't land
  last; `deactivate()` waits for saves in progress. At most 200,000 characters
  per game. Deletes a game's notes on `'game-removed'`. Notes files aren't part
  of the library export (only the index is, in the extension's storage).
- `renderer.js`: the textarea (`registerGameDetailSection` with
  `includeUninstalled`), saved 0.7 seconds after the last keystroke, when it
  loses focus, when another game's panel opens and when the window unloads.
  When the panel is re-rendered under the user (by the app or another
  extension's `glm.refreshGameDetail()`), the new textarea gets the focus and
  caret back. A "✎ Notes" tile badge with the start of the notes as its
  tooltip, a "Has notes" toggle filter, and a Settings section.
- Shows: data files in `ctx.dataPath` with an index in storage, debounced saves
  through `glm.invoke`, keeping an input usable across panel re-renders.

### `playtime-stats/`: Play Time Stats

A stats page: total play time, the last 7 and 30 days, a bar chart of hours
per week for the last 26 weeks (with a table view), and the 10 most played
games of all time or of the last 4 weeks. Uninstalled games are included.

- `main.js`: appends every counted session (`'session-ended'`) to
  `ctx.dataPath\sessions.jsonl`, one short JSON line per session
  (`{ g, s, d }`: game id, start, duration). Lines cut short by a crash are
  skipped. The log is the history for the chart; play time from before the
  extension was on (or while it was off) is only in `game.playtime.totalMs`,
  so each game's total is the larger of the two and the difference is shown as
  "counted in the totals only". `'stats'` adds the log up by local day and by
  game, over `ctx.games.list({ includeUninstalled: true })`. A game's sessions
  are taken out of the log on `'game-removed'`. The log isn't part of the
  library export.
- `renderer.js`: the page in `glm.openOverlay`, opened from a ◔ toolbar button
  (`glm.registerToolbarButton`) and a Settings section; built from plain HTML and
  CSS (bar heights are inline `style` attributes, which the page CSP allows).
  Weeks run Monday to Sunday; weeks before the log started are marked. Each
  bar's tooltip gives the week and its hours. Refreshes while open when play
  time changes (`glm.onGamesChanged`).
- Shows: an append-only data file, combining it with the app's own totals, a
  chart without scripts or libraries, a toolbar button that opens an overlay.

### `disk-cleanup/`: Disk Cleanup Helper

Lists big installed games that haven't been played for a while, so the user
can decide what to uninstall. It never deletes, moves or uninstalls anything:
each row only has **Open folder**.

- `main.js`: settings (`settings`: `months`, one of 1, 3, 6, 12, 24; `minGB`,
  one of 1, 5, 10, 20, 50) in storage. The last time a game was played is the
  later of Steam's last-played time and the app's play time; a game never
  played is dated by its folder's creation time (about when it was installed).
  Games are ranked by size in GB × days since then. Installed games only
  (`ctx.games.list()`), games being played are left out, and games whose
  size is still being measured are counted but not listed. **Open folder**
  checks the id with `ctx.games.get` before `shell.openPath`.
- `renderer.js`: a Settings section with a one-line summary and a button that
  opens the list (`glm.openOverlay`) with the two settings at the top.
- Shows: read-only use of the game list, opening a game's folder safely from
  an extension, controls in an overlay styled like the app's
  (`action-btn secondary small`).

### `performance-mode/`: Performance Mode

Switches Windows to a high-performance power plan while a game started from
the app runs, and back once the last such game is over. Can also ask programs
the user listed to close before a game starts. On for every game unless turned
off in the game's panel.

- `powercfg.js`: runs `powercfg /list`, `/getactivescheme` and `/setactive`
  and `taskkill /IM <name>` (no `/F`: the program is asked to close, like
  clicking its ✕). It only switches between plans Windows already has; it never
  creates, changes or deletes one. Calls go through the `child_process` module
  object (`cp.execFile`), so tests can replace it and never touch the real plan.
- `main.js`:
  - The target is the plan picked in Settings, or by default Ultimate
    Performance if the PC shows it, else High Performance. If there is neither
    (many laptops only offer Balanced), nothing is switched.
  - `ctx.onBeforeLaunch`: reads the active plan, saves `state` (`previous`,
    `switchedTo`, and the games it is held for) in storage **before**
    switching, then switches. A second game while switched is only added to
    `state`. Nothing is saved if the target is already active.
  - `ctx.onAfterExit`, for every outcome (`played`, `short`, `not-started`,
    `launch-failed`): the game is dropped from `state`; when none is left, the
    saved plan is put back, but only if the active plan is still the one it
    switched to (if the user picked another plan meanwhile, theirs stays).
    Launches and exits run one at a time, so two games starting together
    switch once.
  - At start, games in a saved `state` that aren't running any more (the app
    was closed or crashed mid-game) are dropped and the plan is put back once
    none is left. A game the tracker never reports on (it left the library
    while running) is let go 20 minutes after it was last seen running.
  - `deactivate()` puts the plan back with `execFileSync`, so turning the
    extension off or quitting the app never leaves the PC switched.
  - If switching back fails, `state` is kept (when the old plan still exists)
    for the next start or **Switch back now**, and the user gets an error toast.
  - Programs: names are checked (`name.exe` only, at most 30) and Windows
    processes, Steam and this app are refused. Only the saved list is closed,
    only for games with performance mode on, never the game's own exe, and the
    launch waits at most 5 seconds for it.
- `renderer.js`: a checkbox in the game panel, off for every game until the
  user ticks it (stored as `enabled` game ids; 1.1 stored the opposite,
  `skipped`, and turned it on for every game),
  and a Settings section with the current plan, **Switch back now** while
  switched, the plan picker, how to add Ultimate Performance when the PC
  doesn't show it, and the program list, which is saved only after a
  confirmation that lists what will be closed and what was left out and why.
- Shows: `onBeforeLaunch` / `onAfterExit` as a pair with state that survives a
  restart, undoing system changes in `deactivate()`, running Windows commands
  safely, confirming a risky setting before saving it.

### `overlay/`: Overlay

Things over or around a running game: a resource monitor, a crosshair, who's in
the user's Discord voice channel, and frame mode (the game slightly smaller than
the screen, with strips beside it). Replaced 1.6.84's `frame-mode/`, whose
settings it takes over with `legacyStoreKeys` and `enableIfLegacy`.

- `overlay-helper.cs`: one program per running game. It finds the game's window,
  draws every part as a separate window that never takes focus, follows the
  game, and ends when it closes. Nothing is put into the game, so exclusive
  fullscreen games can't show it. The overlays are click-through and show only
  while the game is the window in use. In frame mode, most borderless games are
  cropped rather than scaled, so `prepare` switches the game's own setting to
  windowed where it knows how: games made with Unreal Engine or Unity, and
  Insomniac's. What to put back is kept in `restore-*.txt` until the game is
  closed. The fading border stretches the game's picture from 4 pixels inside
  its edge (the outermost ones flicker in some games) with live DWM thumbnails,
  so the picture is never read. Its blur averages copies moved along the edge
  (`FadeStrip`), and one see-through window over them darkens it (`Shade`). The input display looks only at the keys it draws and keeps nothing.
- Launchers: `Family` follows everything run from the game's folder and what
  those programs start, also elsewhere (not browsers and stores). `GameFinder`
  tells the game's window from a launcher's by it filling the screen, the
  engine it's made with, the program's name, whether it draws all the time, and
  how busy it keeps the graphics card (Windows' `GPU Engine` counters, read only until the game is
  found). After a launcher closes it waits up to 3 minutes for the game. Turning
  the frame on during a game takes the largest window whatever it looks like.
- `SettingsPanel`, opened by the gear in the strip, is drawn by the helper and
  never takes the focus. It writes `set key=value;...` (or `item name=0|1`, for just
  that game) to stdout, and `main.js` checks and keeps it like any other change.
- `ClosePanel` asks before `EndGame` ends the game's process and what it started
  (not its launcher). A frozen game's window is never moved or restyled: those
  calls wait for the game, and would freeze the helper too (`IsHungAppWindow`).
- `Controls` is behind the strip's buttons, on its own thread: the volume of the
  game's audio sessions and the microphone's mute (Core Audio), and the current
  player of Windows' media controls (WinRT by reflection, so nothing extra is
  needed to build the helper). Those have no volume, so `FindPlayer` finds the
  player's processes by its app id and sets their audio sessions. A microphone muted there is turned on again when
  the frame or the game closes.
- `Figure` lists what the strip and the resource monitor can show. FPS
  (`FrameCounter`) is the count of frames Windows' graphics kernel keeps for
  each program (`D3DKMTQueryStatistics`, as system tools read it): no hook in
  the game, no administrator rights, any graphics API.
- `helper.js`: builds the helper with `csc.exe` (C# 5, with WPF) and runs it.
- `main.js`: `OPTIONS` lists every setting with its allowed values. The helper
  gets them as one line, again after each change, so everything switches while a
  game runs. A framed launch comes from the page or from `--with=overlay`
  (`requestedExtension`). Shortcuts are held only while a game runs.
- `voice.js`: Discord's local pipe (with `discord-presence/discord-ipc.js`),
  through the user's own application; Discord shares voice channels only with an
  application's testers. The secret and token are in the data folder, encrypted
  by Windows, never in `ctx.storage`.
- `renderer.js`: controls named by setting (`data-ov`), filled and saved in one
  place.
- Shows: one helper with live settings over stdin, another program asking for
  your kind of launch, undoing a change to a game's settings even after a crash,
  replacing an extension with another.

### `cover-art/`: Cover Art (SteamGridDB)

Finds covers on [SteamGridDB](https://www.steamgriddb.com) for games that have
none (no Steam library art, no image in the game folder, no cover the user
chose), with the user's own free API key. When SteamGridDB has none for a
game, it uses the game's own cover from Steam's store (1.2.0). The user can
pick another cover, or remove it, from the game's panel or its right-click menu.

- `sgdb.js`: the SteamGridDB client. API calls run one at a time, at least 1.1
  seconds apart (30 seconds after a "slow down" answer), each with a 20-second
  timeout. `cancelAll()` aborts every request in flight and every call still
  waiting its turn. Images are downloaded only from `steamgriddb.com` hosts over
  https, at most 2 MB (the limit for suggested images), and must really be
  PNG, JPEG or WebP. The key is sent to the API only, never to the image CDN.
- `names.js`: folder names turned into names worth searching for, tried in
  order: the name as it is; CamelCase split ("FalloutNewVegas"); a few series
  abbreviations as the first word expanded ("MGS V", "TLoZ"); " - " as ": ";
  "GOTY" as "Game of the Year"; edition words dropped; then the subtitle and
  the title alone. `bestMatch()` takes the same name, else (8+ letters) the
  shortest result containing it; a title or subtitle on its own only matches
  a longer name, never a game of just that name. Demos, soundtracks, DLC and
  the like are skipped unless the name asks for them.
- `steam.js`: Steam's store, no key: `storesearch` for names, then
  `IStoreBrowseService/GetItems` with assets for the games among the results
  (store item type 0) and their library cover (`library_capsule_2x`, 600×900).
  Calls run one at a time, 0.4 seconds apart (a minute after a "slow down").
  Images come only from `*.steamstatic.com` over https, at most 2 MB, JPEG or
  PNG.
- `main.js`:
  - The key is kept in `ctx.dataPath\api-key`, encrypted with Electron's
    `safeStorage` when Windows offers it, and never in `ctx.storage`, so it
    isn't in library exports. **Save key** checks it with one API call first.
  - Lookups: by Steam app id first (`/games/steam/<appid>`), else by name
    (`/search/autocomplete` for each of `names.js`'s names until one matches).
    Then the best of the portrait covers (600×900 and similar) that downloads
    cleanly is saved to `ctx.dataPath\covers` and suggested with
    `ctx.metadata.suggest`. When no SteamGridDB game matches, or it has no
    portrait covers, Steam's store cover is used (by app id, else by the same
    names); failing that, SteamGridDB's first answer for the name as it is.
  - Remembered in storage: `covers` (file, and SteamGridDB game and cover ids
    or `source: 'Steam'` and the app id), `misses` (no match; tried again after
    a week, on **Look again**, or once when `lookupVersion` goes up) and
    `off` (covers the user removed; never looked up again). At start, saved
    covers are suggested from disk without any network call. Failed lookups
    are retried after an hour. A key SteamGridDB stops accepting stops the
    lookups and tells the user.
  - Runs after each scan (`'games-scanned'`), installed games only. Covers of
    a game removed from the library are deleted (`'game-removed'`).
  - `deactivate()` cancels everything in flight; the app removes the
    suggestions.
- `renderer.js`: a Settings section with setup steps (the **Preferences → API**
  link opens SteamGridDB's key page in the browser), the key field, on/off,
  progress and **Open covers folder**; a line in the game panel (**Pick
  another…**, **Remove**, or **Find one on SteamGridDB…**); a right-click menu
  item; and the picker, an overlay with a name search, the matching games and
  their covers as thumbnails. Thumbnails are downloaded by `main.js` (a few at
  a time) and sent to the page as `data:` URLs: the page never contacts
  SteamGridDB.
- Shows: network calls from the main script only, rate-limited and
  cancellable; keeping a secret out of exported storage; images in
  `ctx.dataPath` suggested through `ctx.metadata`.

### `game-streaming/`: Game Streaming

Pairs two PCs that both run the app, so one (the client) can browse the
other's (the host's) library, start a game there and watch it with its sound.
*Version 0.5.0 has all four planned steps: pairing and browsing, launching
and streaming, the client's keyboard, mouse and controllers, and quality that
adapts to the connection. Tested on one PC (both ends); not yet between two.
In 0.5.1 everything but the game-specific parts moved to `extensions/_streaming/`,
shared with [Remote Desktop](#remote-desktop-remote-desktop); pairings saved
by 0.5.0 still work. 0.6.0 adds the stream window's menu, a frame rate cap
(30, 60 or 120 fps), a choice of what Automatic quality aims for, Stop the
game from the client, faster steps down on severe trouble, and less work in
the stream window (see the Streaming notes below). 0.7.0 wakes a sleeping host
(see **Waking a sleeping host** below).*

- Files: `main.js` (the library, covers, which game may be streamed, closing
  unwatched games), `renderer.js`, `styles.css`. The rest is in
  `extensions/_streaming/`: `link.js` (hosting, discovery, pairing,
  connecting, one stream each way: what both extensions share in the main
  process, made per extension with `createLink()`), `secure-channel.js`,
  `network.js`, `streams.js`, `input.js`, `input-helper.cs`, `adapt.js`,
  `wake.js`, `capture.*`, `player.*`, `window-preload.js`.

- Uses `ctx.games.launch` and `ctx.games.image` (added for it in 1.5.0).

- **Settings before a launch** *(0.8.0)*. Choosing **Stream** or **Resume**
  opens a pre-launch panel in the browser (never in the stream window): the
  game's settings on the host, from one `'game-settings'` request, with
  **Stream Settings** first and then the other groups by `order`, each
  collapsible with its extension's name, and a big **Play** / **Resume**
  button. A change is saved at once (`'game-settings-set'` for one group; the
  host checks it as `ctx.gameSettings.set` does, the device's pairing is the
  link itself, and one device may make 20 changes in 10 seconds), with
  "Saved" or the error inline. A host without this version: the panel says so
  and Play works as before. Stream Settings' own choices for how this PC shows
  the stream (quality, frame rate cap, what Automatic aims for, opening the
  window in full screen) are kept here, per host and game (`streamPrefs`), and
  are always shown and used; the host's part comes from its Game Streaming
  (a 1.6.x host needed the separate Stream Settings extension). **⚙ Settings** next to Stream / Resume (and
  in "Playing on <host>") opens the same panel without starting anything.
- `secure-channel.js`: the connection between the two PCs, with no extra
  packages. Length-prefixed frames over TCP: two plain hello frames with
  X25519 keys made for this connection only, then AES-256-GCM in both
  directions. The keys come from HKDF over the X25519 result and either the
  256-bit pairing secret or, while pairing, `scrypt(PIN)`. Each side proves it
  has the same secret or PIN by decrypting the other's first message.
  Requests and answers, pushes from the host, a ping every 15 s, and the
  connection closes after 45 s of silence or on any message that fails its
  integrity check. The hello names the service (`game-streaming` or
  `remote-desktop`, missing = `game-streaming` for 0.5.0 clients) and the
  HKDF info includes it (`glm-<service> v1`); a host refuses another
  service's client with "This address is for *X*, not *Y*".
- `network.js`: the "private network" check (loopback, 10/8, 172.16/12,
  192.168/16, 169.254/16, IPv6 fc00::/7 and fe80::/10; *1.6.5:* also
  Tailscale's 100.64/10 while this PC is on Tailscale, meaning an adapter named
  Tailscale or a /32 address in that range, since the same range is otherwise a
  carrier's shared CGNAT space), and discovery. A
  client broadcasts `GLMSTREAM?` on UDP port 47701 to each network it's on
  (and 127.0.0.1); hosts answer private addresses with their name, id and port.
- `link.js` (with `main.js` adding the library):
  - **Hosting** is off until the user turns it on. Then it listens on TCP
    47700 (it can be changed) and answers discovery. Connections from outside
    the private ranges are dropped unless **Accept connections from outside my
    network** is on (off by default, with a confirmation). The app never opens
    ports on the router.
  - **Pairing**: **Pair a device…** shows a 6-digit PIN that works once, for
    2 minutes, and is cancelled after 3 wrong tries. The host then sends the
    client a new random 256-bit secret over the encrypted connection, and both
    sides save it.
  - **Later connections** prove the secret both ways. An address that fails 5
    times is refused for 10 minutes. If a paired host isn't found
    at its saved address, the client looks for it on the network and saves the
    new address.
  - The host sends the client its installed games that aren't hidden: name,
    genres, play time, last played, size, whether it's a favorite. Covers come
    one at a time, as the client asks for them.
  - Saved in storage: `identity` (this PC's random id), `settings`, `clients`
    (PCs that can connect to this one) and `hosts` (PCs this one connects to).
    The pairing secrets are in `ctx.dataPath\pairing-secrets.json`, sealed
    with `safeStorage` when Windows offers it, so they're never in a library
    export. A pairing restored from a backup without its secret shows as
    "pair again".
  - **Remove** on the host and **Forget** on the client drop the pairing on
    that side. Forget also asks the host to drop it.
  - `deactivate()` closes the server, the discovery socket and every
    connection.
- **Streaming** (`streams.js`, `capture.*`, `player.*`, `window-preload.js`):
  - The client asks for a game with `'stream-start'`; the host refuses
    anything else (there is no desktop streaming: see **Games only**). The
    host launches it with `ctx.games.launch(id, { noElevation: true })` (no
    admin prompt nobody could answer) unless it's already running, then
    opens a hidden window (`capture.html`) that captures the main display
    with `getUserMedia` and a `desktopCapturer` source, adds the game's own
    sound (see **Games only**), and sends them over WebRTC. The client shows them
    in its own window (`player.html`). One stream per host and per client.
  - WebRTC signaling (offer, answer, ICE candidates) and the host's encoder
    stats travel over the paired, encrypted connection; the media goes
    directly between the two PCs (no STUN or TURN servers: same network). The
    host accepts only an answer and candidates from the client that started
    the session.
  - At most 1080p (scaled down with `scaleResolutionDownBy`), 60 fps,
    20 Mbit/s, H.264 first (on the graphics card where Windows offers it,
    Media Foundation), else VP8; the track is marked `contentHint = 'motion'`
    and keeps its frame rate before its resolution. The answer gets
    `x-google-start-bitrate` hints so the picture is sharp within a second or
    two instead of ramping up over many.
  - **Quality** (`adapt.js`, in the capture window, also loadable
    in Node for tests): a ladder of 9 steps from 360p 30 fps 1 Mbit/s to
    1080p 60 fps 20 Mbit/s, lowering resolution before frame rate. Once a
    second it reads the host's stats (round trip and losses from the
    client's receiver reports, the bandwidth estimate, what limits the
    encoder) and the client's own (frames shown, buffer, freezes; sent back
    on a `feedback` data channel), and applies a step with `setParameters`.
    Trouble two seconds running steps down one; severe trouble (over 10 %
    lost, a round trip far past its usual value, or buffering three times
    the limit) steps down two at once, after one second, and again at most
    every 2 s; a round trip that's already falling (a queue draining after a
    drop) doesn't count. An encoder held back by
    bandwidth while using most of the estimate jumps to a step that fits.
    It steps up after 10 s without trouble; trouble within 15 s of a step up
    doubles that wait (up to 2 minutes). Simulated drop from plenty to
    4 Mbit/s: settled in 14 s instead of 31 s, with about a third of the
    excess delay. **Automatic aims for** sets the limits: *Fast* (buffering
    over 40 ms, a round trip 25 ms and 30 % past its usual value, 15 s
    before stepping up, steps use at most 75 % of the estimate), *Balanced*
    (80 ms, 40 ms and 50 %, 10 s, 90 %; the old behaviour) or *Sharp*
    (150 ms, 80 ms and 100 %, 8 s, 95 %). Not judged as trouble: the client's
    buffer and freezes for 6 s after a change and in the first seconds, or
    while a still screen sends few frames (Chromium counts those as
    freezes); a low estimate while little is sent. On one PC with a moving
    test picture it settled at 720p 60 fps with 10-50 ms of buffering and
    tried 900p at growing intervals.
  - **Modes**: Settings → Client → **Stream quality**: Automatic (default),
    High (1080p), Medium (720p), Low (540p); **Frame rate**: up to 30, 60
    (default) or 120 fps; **Automatic aims for**: Fast, Balanced (default),
    Sharp. All three go with `'stream-start'` (`{ quality, fps, priority }`)
    and change during a stream with `'stream-quality'` (`sessionId, mode,
    { fps, priority }`; an older host reads only the mode). 120 fps lifts the
    60 fps steps to 120 when the host's display refreshes at 100 Hz or more
    (`display.displayFrequency`); the capture grabs the screen at the cap but
    never faster than the display, and a new cap is applied to the running
    capture (`applyConstraints`). Encoder changes are queued, one
    `setParameters` at a time (two quick changes used to fail and end the
    stream). The video encoding asks for high network priority. The stats
    overlay shows the step, why, and the bandwidth estimate.
  - **Sound**: Opus in stereo at up to 128 kbit/s with in-band error
    correction (`stereo`, `sprop-stereo`, `maxaveragebitrate`, `useinbandfec`
    in both offer and answer); WebRTC's default is mono, tuned for speech.
    A game's sound arrives as raw samples (no echo cancellation, gain control
    or noise suppression to begin with); Remote Desktop's Windows loopback
    capture comes without them too (checked and logged). The overlay shows the codec,
    channels, bitrate and buffer.
  - Latency: the client asks for no playout delay (`playoutDelayHint = 0`),
    the host offers the `playout-delay` RTP header extension (measured on one
    PC: about 45 ms of buffering with it, about 100 ms without), and the sound
    travels in its own stream so the picture isn't held back to stay in sync
    with it.
  - Both windows are sandboxed, with their own in-memory sessions
    (`gs-capture`, `gs-player`) and their own `webContents.ipc`, so the app's
    session and IPC are untouched; both are destroyed when the stream ends or
    the extension turns off.
  - The stream window: double-click or F11 for full screen,
    Ctrl+Alt+Shift+S for stats (resolution, frame rate, bitrate, codec,
    buffer, decode time, round trip, losses, sound, the quality step, and
    the host's encoder and what limits it), Ctrl+Alt+Shift+Q for the quality
    mode, Ctrl+Alt+Shift+M to mute. Closing it stops the stream on the
    host. The host shows a toast and a "Streaming *X* to *Y* · Stop" line in
    Settings.
  - **The menu** (Ctrl+Alt+Shift+O, the ☰ button that shows while the
    pointer is near the top of the window and not playing, or Back + Start
    held for a second on a controller): a panel on the right with
    *Picture* (quality, frame rate, what Automatic aims for, what the host
    sends now, **Save as my defaults**), *Sound* (volume, mute), *Controls*
    (locked or free mouse on a shared desktop, the controllers found and whether the host can use
    them), *View* (stats overlay, **Full screen window** (this window, F11),
    and for a game **Full screen on *host* (F11)**, or **Send F11 to the
    game** when it has no full screen shortcut (also Ctrl+Alt+Shift+F), and
    **Fill the screen** / **Restore window** (shown when the game has no
    shortcut, or its window was filled): `'stream-fill'` (sessionId,
    `{ mode }`), mode `'key'` or `'fill'`, nothing else -> `{ filled, text, key }`;
    an older client sends no mode and gets the shortcut when the game has one,
    else fill. For `'key'` the host presses the game's full screen shortcut
    (`launchCommand.fullscreenKey`, read on the host, never sent by the
    client), or F11 when none is set, through the helper
    (`fskey`, input-helper.cs `FullscreenKey`), only while the game is in
    front on the streamed display, with the picture black until the game's
    window has changed and settled, so the game changes its own window as
    pressing the key at the host would. For `'fill'` the host makes the
    game's own main window in front borderless and the size of the streamed
    display, or puts it back, and puts it back when the stream ends (see
    `HostSession.toggleFill` and input-helper.cs `Fill`); a window already in
    full screen (no title bar, not maximized, covering the monitor as drawn)
    is left alone. The host pushes `{ type: 'fill', on, key }` as the stream
    connects and after each change, so the menu shows the right item)
    and **Disconnect** (the game
    keeps running) or **Stop the game** (press twice; Game Streaming only:
    `'stream-stop'` with `{ closeGame: true }`, the host ends the stream
    and closes every program from the game's folder as for an unwatched
    game; an older host only stops the stream). Opening it lets go of the
    mouse and keyboard; Esc, the controller's B or a click on the picture
    closes it, and a click on the picture then plays again. Arrow keys, the
    d-pad or the left stick move between rows (up and down) and change a
    row's choice (left and right), Enter or A presses. While it's open the
    host gets a resting controller, and buttons still held when it closes
    stay out of the game until let go. Picture choices are for that stream
    until saved; volume, mute and the stats overlay are remembered as they
    change (`settings.volume`, `muted`, `showStats`, saved through the
    window's bridge).
  - An older host answers `'stream-start'` with "Unknown request"; the client
    says the host needs updating (or restarting) instead.
  - Not yet: choosing the display, controller rumble, muting the host's own
    speakers during a stream.
- **Keyboard and mouse** (`input.js`, `input-helper.cs`):
  - *Added for Phone Streaming (not used by this extension):* the event
    `{ t: 'front' }` (helper command `front`) brings a game that's behind
    something back to the front without clicking, and `HostSession`'s
    `inputKinds: 'pad'` keeps only controller events (and taps) from a
    client. *0.6.4:* the event `{ t: 'tap', x, y }` (0-65535 across the
    streamed display; helper command `t`) is a left click there, only inside
    the game's window in front and only on one of the game's own windows
    (anything else is ignored), and `HostSession`'s `hidePointer` (helper
    command `p 0`, before `f`) keeps every Windows pointer blank for the whole
    stream, restored when it ends; the capture waits until they're blank.
    Changing the helper's source rebuilds it once on the next stream.
  - Clicking the picture takes control: the mouse is locked to the window
    (`requestPointerLock` with `unadjustedMovement`, so the host's own mouse
    settings apply once; moves are read from `pointerrawupdate`, as the mouse
    reports them, rather than once per drawn frame) and keys go to the host; in full screen
    `navigator.keyboard.lock()` also catches keys such as Alt+Tab and the
    Windows key. Ctrl+Alt+Shift+Z gives control back in every state (a hint
    at the top says so each time control starts, and again each time Esc goes
    to the game); so do Alt+Tab, the Windows key and Ctrl+Esc, which the
    page catches in a full-screen window and the host would drop anyway, so
    there's always a way out (pressing them again then reaches Windows); the
    Ctrl+Alt+Shift that completes a window
    shortcut is held back, so the shortcut never reaches the host. Esc goes to
    the host: Chromium drops a pointer lock on any Escape key event (before the
    page or `before-input-event` sees it) unless the page is in full screen
    with `navigator.keyboard.lock()` covering Escape. So the stream window is
    not `fullscreenable` and `StreamWindow` puts the page in full screen inside
    it (filling just the window), and the page keeps Escape locked; F11 is the
    window's own `setFullScreen`, from main. Holding Esc for about two seconds
    still makes Chromium leave full screen and let go. A game stream always
    uses the locked mouse; only Remote Desktop has a free mouse
    (Ctrl+Alt+Shift+X, the host's pointer goes where this one is on the
    picture), and the host refuses free-mouse moves for a game. Leaving the window, losing the
    pointer lock or the stream ending lets go of every key and button.
  - The client's own pointer is hidden over a game only while the game has
    control (the mouse is locked then): `cursor: none` on the page, and
    because some PCs keep showing it anyway, `CursorHider` (`input.js`) also
    runs the helper's `cursor` mode, which swaps Windows' standard pointers
    for blank ones. Giving control back (Ctrl+Alt+Shift+Z, the menu,
    Alt+Tab), the window losing focus, the stream ending or the window
    closing puts the user's pointers back at once, also over the picture (the
    helper also does on exit, and on its next start if it was killed).
    Hiding it over the picture after control was given back left only the
    host's pointer in the picture, standing still inside the game's window,
    which looked like a mouse that was stuck.
  - No stand-in arrow from the host: when a game hides the pointer, the
    screen capture (WebRTC's cursor monitor) draws Windows' standard arrow
    in its place, pictured at the moment the pointer hides, so the client saw
    an arrow the host's screen didn't (on top of the game's own pointer, or
    in a game with none). During a game stream the host helper keeps the
    standard arrow blank whenever it isn't the pointer actually shown, and
    puts it back as soon as something shows it (a WinEvent hook on the
    pointer, plus a check every 50 ms); the stream ending puts it back too,
    as does the next game stream if the helper was killed.
  - While the client has control, the host's pointer is kept on the streamed
    display (`ClipCursor`, renewed before each mouse command since Windows
    drops it when the foreground window changes), so it can't slide onto
    another monitor the viewer can't see. For a game it's kept inside the
    game's window, and a click only goes through when the window under the
    pointer belongs to the game, so the taskbar, desktop and other programs
    can't be reached. A game's own tighter clip is left alone. The helper's
    own clip follows the game's window as it is now, at once when it changes
    (the game entering or leaving full screen), not only at the next mouse
    move, and is let go as soon as the game isn't in front or is on another
    monitor. Letting go of control (Ctrl+Alt+Shift+Z, leaving the window, a
    lost connection) or the stream ending frees the pointer.
  - The host opens two WebRTC data channels: `input` (unordered, no
    retransmits) for mouse moves, `input-keys` (reliable, ordered) for keys,
    buttons and the wheel. Events are small JSON objects (`{ t: 'k', c:
    'KeyW', d: 1 }` and so on); the hidden capture window passes them to
    `main.js`, which checks each one and maps `KeyboardEvent.code` to a scan
    code, so the host's keyboard layout applies, as with a real keyboard.
  - `input-helper.cs` is built on first use with the C# compiler that ships
    with Windows (like the Controller extension's helper) into
    `ctx.dataPath`, and runs only during a stream. It reads one command per
    line and calls `SendInput`; when its input ends it releases everything
    still held.
  - **Controllers**: the stream window reads each controller with the
    standard layout (`navigator.getGamepads()`, every 8 ms while one is
    connected, only while the window is in front) and sends its whole state on the `input` channel when
    it changes and every 100 ms, numbered so the host drops states that
    arrive late. On the host each one becomes an Xbox 360 controller through
    the [ViGEmBus](https://github.com/nefarius/ViGEmBus) driver, which the
    user installs on the host (it needs administrator rights; the project is
    retired but its last release still works). The helper speaks to the
    driver directly with `DeviceIoControl`, following its `BusShared.h` and
    `Common.h` (MIT), so no extra DLL is shipped. Without the driver, the
    stream window says so once and keyboard and mouse still work. Unplugging
    a controller on the client unplugs it on the host; the driver unplugs the
    rest when the helper exits. The helper can also make a DualShock 4
    (`g4`, ViGEm's DualShock4Wired target and DS4_REPORT); a state with
    `k: 'ds4'` becomes one when the host's `padAs` allows (Phone Streaming
    uses this; Game Streaming's player doesn't send `k` yet). A pad slot is
    one kind at a time: the other kind unplugs it and plugs the new one in.
    The PS button is never sent, like Guide; the touchpad click is.
  - **Let the other PC use this PC's keyboard and mouse** (on by default,
    controllers included) turns this off; the stream is then view-only.
  - Limits: Windows doesn't let a program that isn't running as administrator
    send input to one that is, so a game run as administrator (or a UAC
    prompt) won't react; some anti-cheat software ignores sent input; the
    host's own Ctrl+Alt+Del can't be sent.
- **Games only**: a stream shows and controls the game, never the rest of
  the host. The helper is given the game's folder (`f <folder>`) and runs
  for every stream, input allowed or not; a thread watches the front window
  and the game's programs.
  - **Programs the game starts** *(1.6.3)*: every 300 ms the helper looks for
    programs started by one of the game's programs (a launcher that starts
    the real game, or a runner, from another folder) and makes each one the
    game too, by its exact file (`follow <path>`; the stream also gives it
    to the game's sound and remembers it, so resuming and closing the game
    work after the launcher has quit). Only a program started after its
    parent (process ids are reused); a launcher that has just quit still
    counts as the parent for 15 s. Never followed (`follow-refused <path>`,
    logged): Windows' own programs, shells, Explorer, browsers and Steam (as
    for custom commands), store apps (EA, Ubisoft Connect, Battle.net, Epic,
    GOG Galaxy, the Xbox app...), embedded browsers (WebView2, CEF), and
    chat, mail, office and editor programs. A launcher that quits within
    300 ms of starting the game may not be seen.
    *1.6.4:* a command prompt or script host the game starts (`cmd.exe`,
    PowerShell, `wscript`/`cscript`: a launcher that runs a `.cmd` or `.ps1`
    to start the real game or a runner) is looked through
    (`follow-through <path>`, logged): it is never the game (no picture, input
    or sound), but the programs it starts are followed as if the game had
    started them, under the same rules.
  - Input reaches the host only while a window of a program from the game's
    folder is in front. Releases always get through, so nothing stays held.
    Keys that would leave the game are never sent: the Windows keys,
    Alt+Tab, Alt+Esc, Ctrl+Esc, Ctrl+Shift+Esc, and the controller's Guide
    button (it opens the Xbox Game Bar).
  - Only the game is ever in the picture. The input helper reports, every
    100 ms, which parts of the display the game's own windows cover with
    nothing else on top (`rects full`, `rects 0` or pixel boxes; click-through
    overlays don't count as on top). `capture.js` passes the picture through
    when the game fills the display and otherwise redraws each frame
    (`MediaStreamTrackProcessor` → `OffscreenCanvas` →
    `MediaStreamTrackGenerator`) with everything else black, so a windowed
    launcher doesn't show the desktop around it. Until the first report the
    picture is black; without those APIs the game isn't streamed at all.
  - If Windows' admin prompt (`consent.exe`) comes up, the stream stops with
    a message saying it can only be answered at the host PC: it's on a
    secure screen the stream can't show or click.
  - While the game isn't in front (minimized, or another window took its
    place) the capture sends black frames and silence
    (`track.enabled = false`), and the client says why; clicking that
    message asks the host to bring the game back (a tap of Alt, then
    `SetForegroundWindow`, at most once a second). A game that starts behind
    another window is brought forward once. The picture starts hidden, until
    the game is first in front.
  - When every program from the game's folder has closed for 8 s, the
    stream ends ("*Game* was closed"). A game that doesn't start within 3
    minutes ends it too. A game whose folder is too broad to tell apart
    (the same check as for closing) can't be streamed.
  - *0.6.4:* only the game's own sound. The helper's `audio <folder>` mode
    (`GameAudio` in `input.js`) records with Windows' process loopback
    (`ActivateAudioInterfaceAsync` on `VAD\Process_Loopback`, Windows 10 2004
    and later) each program from the game's folder that no other program from
    it started (a launcher, or a game Steam started), together with the
    programs it starts; they're mixed into 48 kHz 16-bit stereo, 10 ms at a
    time with silence in between, and passed to the capture window, which
    turns them into a track (`MediaStreamTrackGenerator` with `AudioData`).
    Programs are looked for every second. If Windows can't record a program,
    its sound is left out and the client is told; the PC's sound is never
    sent instead. Silenced with the picture while the game isn't in front.
- **Waking a sleeping host** (`wake.js`, 0.7.0; Remote Desktop 0.3.0 too):
  - The host tells each client that connects (`'wake-info'`) the MAC address,
    IPv4 address and netmask of the network card the client reached it on
    (none for a VPN tunnel), and whether it's locked; the client keeps it with
    the paired host (`hosts[].wake`).
  - When the host can't be reached, the client's browser (Remote Desktop: its
    connect window) offers **Wake *PC***: a magic packet (6 × `FF`, then the
    MAC 16 times) to UDP ports 9 and 7 at the host network's broadcast
    address, each of the client's own networks' broadcast addresses and
    255.255.255.255, again after 10, 30 and 60 s. It tries to connect every
    4 s for up to 2 minutes. Only from the same home network: broadcasts
    don't cross routers.
  - The host keeps itself awake (`powerSaveBlocker` 'prevent-app-suspension')
    while a paired PC is connected, so Windows doesn't put a PC that a magic
    packet woke back to sleep after 2 minutes.
  - **Locked**: nothing can capture or click Windows' sign-in screen, so while
    the host is locked (`powerMonitor.getSystemIdleState` says `locked`)
    `'stream-start'` is refused with how to fix it (sign in, or Settings →
    Accounts → Sign-in options → "If you've been away…" → Never), and a wake
    that finds it locked says so. Nothing tries to unlock it.
  - The host's Settings section checks whether it can be woken
    (`checkHost()`: its connected physical cards from `Get-NetAdapter`,
    against `powercfg /devicequery wake_armed` and `wake_programmable`, and
    `CONSOLELOCK` from `powercfg /qh`) and says what's missing: Wi-Fi, a
    driver without Wake on Magic Packet, Device Manager's "Allow this device
    to wake the computer", the BIOS setting, sign-in on wake.
  - Phones can't wake the PC: Phone Streaming's page comes from the PC
    itself, and browsers can't send a magic packet.
- **Closing a game no one watches**: when a game's stream ends because the
  client stopped watching or the connection was lost (not when it's stopped
  on the host), the host waits 10 minutes. If the game isn't streamed again
  and no one used the host's own keyboard or mouse in that time
  (`GetLastInputInfo`), every program running from the game's folder is asked
  to close (`CloseMainWindow`), then ended after 20 s. Folders that are too
  broad (a drive, a top-level folder, Windows, Program Files, the user
  folder, the app's own folder) are never used. Settings shows the game and
  when it will close, with **Keep it running**; **Close a streamed game when
  no one has watched it for 10 minutes** (on by default) turns it off.
- `renderer.js`: the Settings section (hosting, PC name, port, outside
  connections, input, closing unwatched games, stream quality, frame rate,
  what Automatic aims for, the PIN with a countdown, the lists of paired PCs) and a
  toolbar button (**📡**) that opens the browser. The browser is an overlay
  with paired PCs, PCs found on the network, pairing by PIN or by address,
  and the host's library as a grid of covers (loaded a few at a time, as they
  scroll into view) with search and a detail pane with **▶ Stream**.
- **Resume**: the host's `'library'` answer marks each game `playing` when it
  was launched from the app there and is running now (`ctx.games.playing()`,
  which knows only games the app started, so nothing else is ever listed or
  attached to). The browser shows them first under **Playing on *host***
  with **▶ Resume**, a *Playing* badge on the tile and **▶ Resume** in the
  detail pane; the host pushes `'library-changed'` on `playing-changed`.
  Streaming a running game attaches to it without starting it again
  (`HostSession.start`). Phone Streaming's library has the same flag (the
  sheet's **Resume**, running games first).
- **Streaming again after a disconnect**: before **▶ Stream** / **Resume** and
  the library reuse an open link, the client sends `'ping'` and waits up to
  3 s (any answer counts, so an older host's "Unknown request" does too); a
  link that died without closing (Wi-Fi dropped, a PC slept) is closed and a
  new one opened, instead of waiting 30 s on a request and failing. A stream
  window whose picture's connection failed ends (the host is told), and
  **▶ Stream** for the same game while it's ended, failed or interrupted
  starts a new stream instead of only bringing that window forward. On the
  host, a new stream from the same PC on a new link replaces its old stream
  (and closes the old link) instead of answering "already streaming to" that
  PC; another PC's stream is replaced only once its connection is lost (WebRTC
  `disconnected`, before the 10 s grace ends it). A
  stream of a game also replaces a dead one of the same game from the other
  service (`streams.js` keeps the running game streams of both).
- Shows: a TCP server and UDP sockets in an extension, closed in
  `deactivate()`; extension windows with their own preload, session and IPC;
  secrets kept out of exported storage; images from another PC sent to the
  page as `data:` URLs.

### `remote-desktop/`: Remote Desktop

See and use another PC's whole desktop, or share this PC's, between two PCs
that both run the app. Game Streaming stays games-only on purpose; this is the
separate, deliberate way to reach the rest of a PC. *Version 0.1.0, tested on
one PC (both ends). 0.2.0 has the shared engine's stream-window menu, frame
rate cap and quality priority (see Game Streaming); its menu has no Stop the
game, and Disconnect ends the sharing. 0.3.0 wakes a sleeping host, as Game
Streaming 0.7.0 does.*

- Built on `extensions/_streaming/` (see Game Streaming for the connection,
  pairing, video, sound, quality and input): `main.js` only adds the displays
  and the "shared" bar, `renderer.js` the Settings section and the connect
  window.
- **Separate from Game Streaming**: its own switch in Settings → Extensions
  (off, like every extension), its own **Allow remote desktop to this PC**
  (off, with a confirmation that says what a paired PC can do), its own
  pairings (a PC paired for Game Streaming can't connect here, and the other
  way round), its own ports (TCP 47710, discovery on UDP 47711) and its own
  service name in the handshake.
- The client asks the host for its displays (`'displays'`: id, name,
  resolution) and picks one; `'stream-start'` takes a display id (`null` for
  the main one). One display per stream, at most 1080p like a game stream.
- Input: keyboard and mouse with nothing held back (no game check, the
  Windows key and Alt+Tab included); the pointer is kept on the shared
  display. The stream window starts in free-mouse mode (the host's pointer
  follows this one); Ctrl+Alt+Shift+X switches to a locked mouse.
  **Let the other PC use this PC's keyboard and mouse** off makes it
  view-only. Controllers work too, as in Game Streaming.
- While a display is shared, the host shows a red always-on-top bar at the top
  of that display, "*PC* can see and use *Display*", with **Stop**. It is
  part of the picture, so the other side sees it too. It's a sandboxed
  window without scripts; Stop is a link the main process catches in
  `will-navigate`. Settings also shows "*PC* is using *Display* · Stop", and a
  toast says when sharing starts and stops.
- Limits as for Game Streaming's input: programs running as administrator and
  UAC prompts don't react, and Ctrl+Alt+Del can't be sent. No clipboard or
  file transfer, no choosing a display during a stream.

### `phone-streaming/`: Phone Streaming

Play games from this PC in a phone's web browser, with a controller paired to
the phone. Nothing to install on the phone: the PC serves a small web app over
HTTPS on the home network. *Version 0.1.0: the server, pairing and the library.
0.2.0: streaming and the controller. 0.3.0: the phone polish (full screen,
landscape, screen kept on, the stream menu, the controller in the library).*

- **Off by default.** Settings → Extensions → Phone Streaming: **Let phones on
  my home network play games from this PC**, the name phones see, the port
  (TCP 47730 by default), the address with a QR code (`qr.js`, a small
  encoder with no packages), **Pair a phone…** and the paired phones with
  **Remove**.
- **HTTPS with its own certificate** (`cert.js`): browsers only give the
  Gamepad API and Screen Wake Lock to secure pages. An EC P-256 key and a
  self-signed X.509 certificate written out with Node's `crypto`. It names this
  PC's private IPv4 addresses, `<hostname>.local` and `localhost`, is valid for
  800 days (Apple refuses more than 825), and is made again 30 days before it
  runs out or when the PC has a new address (checked every minute; the server
  switches with `setSecureContext`). It's kept in `ctx.dataPath\tls.json`, with
  the private key sealed with DPAPI. The phone warns once per certificate; the
  Settings section shows the SHA-256 fingerprint to compare.
- **Home network only**: connections from addresses that aren't private
  (`_streaming/network.js`'s `isPrivateAddress`) are dropped before TLS.
  Nothing is opened on the router. *1.6.5:* the user's own Tailscale network
  counts as home while this PC is on Tailscale: open
  `https://<this PC's 100.x address>:<port>/` on the phone (the certificate
  names it too, and the address is listed after the home network's).
- **Pairing**: a 6-digit PIN shown in Settings, single use, 2 minutes, 3 tries;
  5 wrong PINs from one address block it for 10 minutes. The phone then gets a
  256-bit token in a cookie (`HttpOnly; Secure; SameSite=Strict`, 10 years);
  the PC keeps only its SHA-256 in storage (`devices`). Everything except the
  page's files, `GET /api/me` and `POST /api/pair` needs a paired phone.
  Removing a phone in Settings tells its open page, which goes back to pairing.
- **Requests from other sites**: every API write needs the header
  `X-GLM-Phone: 1` (which needs a CORS preflight the server never allows) and,
  when the browser sends one, a matching `Origin`. Pages get a strict CSP
  (`'self'` only), `nosniff`, `no-referrer` and `frame-ancestors 'none'`.
- **Settings before Play** *(0.4.0)*: **⚙ Settings** next to Play in the
  game's sheet lists its settings on the PC (`GET /api/game-settings?id=` → `{ groups }`, one request; see
  `ctx.gameSettings`), Stream Settings first, each collapsible, saved at once
  (`POST /api/game-settings { gameId, group, values }` → `{ values, error? }`,
  checked on the PC as `ctx.gameSettings.set` does, only for the paired phone,
  20 changes in 10 seconds at most per phone). Stream Settings' picture choices
  (quality, frame rate cap, what Automatic aims for) are the phone's own, kept
  in its browser per game, always shown and used (the PC's part comes from
  Phone Streaming there). Its
  controller type for the game replaces **Controller appears on the PC as** for
  that game's streams.
- **API** (`main.js` routes, `server.js` serving): `GET /api/me`,
  `POST /api/pair { pin, name }`, `POST /api/unpair`, `GET /api/library`
  (installed games that aren't hidden: id, name, favorite, playing,
  lastPlayed, playtimeMs, launchable), `GET /api/cover?id=&kind=cover|hero`
  (from `ctx.games.image`), and events: `POST /api/connect` → `{ cid }`, then
  `GET /api/events?cid=&after=<seq>`, a long poll answered within 25 seconds,
  with numbered events so a lost answer is sent again. A page that hasn't
  polled for 20 seconds counts as gone. Events: `library-changed` (scans,
  favorites, hidden games, a game starting or closing) and `revoked`.
  Long polling instead of a WebSocket because Safari has refused WebSockets
  to a self-signed certificate even after its warning was accepted.
- **The phone page** (`web/`): pairing (the name is guessed from the browser),
  then the library as cover tiles with search and sort (recent, A–Z, most
  played) and a sheet per game.
- **Streaming** (`stream.js`): the shared engine's `HostSession`, as Game
  Streaming uses it (launch, capture, H.264 preferred, adapt.js, games-only
  input), with a small channel object in place of the paired PC link: its
  messages go to the page's event queue, and the page answers with
  `POST /api/stream/start { cid, gameId, quality, fps, priority }` →
  `{ sessionId, title, overlayKey }`, `POST /api/stream/signal { sessionId, msgs }` (ICE
  candidates batched), `POST /api/stream/quality` and
  `POST /api/stream/stop { sessionId, closeGame }`. Events: `signal`,
  `stream-ended`. One stream at a time (another phone is refused); the page
  going away (no poll for 20 s) ends it. The host's own `<uuid>.local` (mDNS)
  ICE names are replaced with the address the phone reached the PC on, since
  phones can't always look those up. Game Streaming and Phone Streaming each
  have their own `HostSession`, so a PC could stream to both at once.
- **Controller and taps only**: `HostSession` gets `inputKinds: 'pad'`, which
  drops keyboard and mouse events from the phone on the host (only `g`, `gx`,
  `r`, `front` and `tap` pass). *0.3.2:* a short tap on the picture (under
  12 px of movement, under half a second) sends `{ t: 'tap', x, y }`, a click
  there on the PC for what a controller can't press, such as a launcher's
  Play button; the PC clicks only on the game's own window in front.
- **No pointer in the picture** (0.3.2): `HostSession` gets `hidePointer:
  true`, so every Windows pointer on the PC stays blank while a phone
  streams (back when it ends), and the capture never pictures one, not even
  the stand-in arrow it draws when a game hides the pointer. Someone at the
  PC meanwhile has no visible pointer either. The input helper's games-only rules apply as in Game
  Streaming: input only while the game is in front, the Guide (PS) button
  never sent, the picture hidden while something else is in front. Tapping
  "the game isn't in front" sends `{ t: 'front' }`, which brings the game
  back without a click.
- **The phone player** (`web/player.js`): muted `<video>` plus a separate
  `<audio>` (a "Tap for sound" button if the browser wants another tap),
  receiver `jitterBufferTarget` 0 where supported, the same feedback to
  adapt.js and the same `{ t: 'g' }` controller states as Game Streaming's
  player (standard mapping; Cross/Circle/Square/Triangle → A/B/X/Y,
  Share/Options → Back/Start), polled every 8 ms. A controller is only
  plugged in on the PC once a button is pressed.
- **PS4 controllers**: a DualShock 4 (`Gamepad.id` with Sony 054c
  and product 05c4, 09cc or 0ba0, or just "Wireless Controller" as Android
  may name it) adds `k: 'ds4'` and its touchpad click (button 17, `tp`)
  to its state. **Controller appears on the PC as** (settings, `padAs`):
  *Match my controller* (default: a DualShock 4 for a DualShock 4, an Xbox
  360 controller for anything else), *Always Xbox 360* (for XInput-only
  games), *Always DualShock 4*. It applies at once, mid-stream too, and the
  phone is told when the PC overrides its pad. input.js turns the XUSB
  state into the DS4 report (sticks 0-255 centred at 128, d-pad as a hat,
  L2/R2 digital bits past 8/255); PS never goes, the touchpad click does.
  Gyro, touchpad touches, light bar and rumble aren't passed on.
- **The stream menu** (0.3.0): ☰, or Share + Options held for a second.
  Quality (automatic, high, medium, low), frame rate cap (30, 60, 120),
  what automatic aims for, **Save as my defaults** (kept in the phone's
  browser), volume (not on iPhones, where only the phone's buttons change
  it), sound on/off, stats, full screen (where the browser has it),
  **Disconnect** and **Stop the game** (press twice). Rows are tapped, or
  chosen with the d-pad / left stick, changed with left/right, pressed with
  Cross and closed with Circle or Options (`web/padnav.js`). The PC gets a
  resting controller while it's open, and buttons still held when it closes
  stay out of the game until let go.
- **Full screen on the PC / Fill the screen**: the stream menu's **Full
  screen on the PC (F11)** (the game's full screen shortcut, see
  [Launch commands](#launch-commands)), or **Send F11 to the game** when it
  has none, sends `POST /api/stream/fill { sessionId, mode: 'key' }`;
  **Fill the screen** / **Restore window** (when the game has no shortcut,
  or its window was filled) sends `mode: 'fill'`; -> `{ filled, text, key }`,
  gated as the overlay shortcut below (the connected phone's stream, the
  game in front on the streamed display). The PC picks the key or the
  window: the game's own shortcut and main window only (Game Streaming's
  `HostSession.toggleFill`); the phone never names either.
- **Playing again after a disconnect**: a stream whose connection failed ends
  (the PC is told) and shows Back; Play opens a new one. If the page's event
  connection ended meanwhile (`POST /api/stream/start` answers 410), the page
  opens a new one and asks again. Another phone's stream is replaced once its
  connection is lost.
- **PC stats overlay** (0.3.3): a **Stats overlay shortcut** setting
  (Settings, default Alt+K, empty for none; `overlay-key.js`) for the user's
  own stats overlay on the PC (the NVIDIA App's, RivaTuner's, …). The stream
  menu then has **PC stats overlay (Alt+K)**, which sends
  `POST /api/stream/overlay-key { sessionId }`: the PC presses that
  combination through the stream's input helper, so only while the game is
  in front on the streamed display, and only for the phone whose stream is
  connected. The phone never names keys: its keyboard events stay dropped,
  and the combination comes from the PC's setting (Ctrl, Alt and/or Shift
  plus one key from `_streaming/input.js` KEYS; Alt+Tab, Alt+F4, Alt+Esc,
  Ctrl+Esc and the Windows keys are refused). The overlay shows in the
  stream when it's drawn into the game's own picture, or in a click-through
  window over it, since the games-only mask hides the game only under
  windows that take clicks. An overlay in an ordinary window stays blacked
  out, and one that takes focus pauses the picture, as any other window would.
- **Full screen, landscape, screen kept on** (0.3.0): the Play tap asks for
  full screen and then locks landscape (Android Chrome); the Screen Wake Lock
  is held while a stream is open and taken again when the page comes back.
  iPhone Safari can't make a page full screen or turn it, so a "Turn your
  phone sideways" note shows in portrait; Add to Home Screen
  (`manifest.webmanifest`, `display: fullscreen`) may give more room there.
  Starting a stream with the controller instead of a tap gets neither full
  screen nor sound, since browsers don't count controller presses as a tap:
  the menu's Full screen row and "Tap for sound" fix that.
- **The controller in the library** (0.3.0): the d-pad chooses a game, Cross
  opens it and then plays it, Circle goes back; when a stream has ended,
  Cross or Circle goes back to the library. The press that leaves a stream
  doesn't count in the library.
- If starting takes over 15 seconds, the phone says the PC may be showing a
  message that needs an answer there (for example the app's own "could not
  launch" box).
- **Closing unwatched games**, as Game Streaming: a stream that ends without
  Stop the game (Disconnect, a lost connection) closes the game after 10
  minutes unless it's streamed again or the PC was used; Settings shows it
  with **Keep it running**, and the setting can be turned off. Settings also
  shows the running stream with **Stop**.
- Tested in 0.1.0 with an isolated copy of the app and a phone-sized Electron
  window that trusts only the test certificate: pairing, wrong PINs, the
  lockout, other-site requests refused, forged cookies, covers, live library
  updates, removing a phone, port changes, turning it off, and a non-private
  address being dropped. 0.2.0, same setup: a stream of a test game to the
  phone-sized window (paused while the game wasn't in front, the tap bringing
  it back, quality climbing from 720p to 1080p at 16 Mbit/s), a faked
  controller read back on the PC through XInput (A, triggers and sticks
  exact, the PS button blocked), Stop the game closing it, and the
  controller-only filter. 0.3.0, same setup with a faked controller:
  moving around the library and the sheet, opening the menu with the chord,
  changing the quality from it (the host follows), a resting controller sent
  while it's open, Save as my defaults, stats, Stop the game with two
  presses, and the rotate note in portrait. Not yet tested on a real phone,
  with a real controller, on a second network device, or full screen,
  landscape and the wake lock (they need a real tap).

### Stream Settings (part of Game Streaming and Phone Streaming)

Per-game choices for streams of this PC's games, shown first (`order` 0) in
the streaming clients' pre-launch panel and in the game's settings on the
host. Not an extension of its own: `_streaming/stream-settings.js` is shared
by both streaming extensions, and the first one on registers the section (the
other takes it over when that one is turned off). The host's values are saved
in both extensions' storage (`hostStreamSettings`, newest copy wins), so they
stay the same whichever is on.

- **On the host**, because the host itself applies them and a client can't
  get around them: **Input** (keyboard, mouse and controller, or controller
  only: `HostSession` drops the client's keyboard and mouse), **Controller
  type on the host** (default, match, Xbox 360 or DualShock 4: the virtual
  controller is made on the host; default leaves Phone Streaming's setting in
  charge), and **Press the game's full screen shortcut when it starts** (once
  the game a stream started is first in front, the host presses the shortcut
  set in the game's launch options, or F11, as the stream menu's Full screen
  on host does; never a key from the client; not when resuming a running game).
- **On the client**, per host and game, because they depend on the screen and
  connection the stream is watched on: quality, frame rate cap, what
  Automatic aims for and (on a PC) opening the stream window in full screen.
  Game Streaming keeps them in its storage, Phone Streaming in the phone's
  browser. Shown in the same section, under "On this PC" / "On this phone".
- The streaming extensions read the host choices with `streamPrefsFor(gameId)`
  from `_streaming/stream-settings.js`. Clients find the host's section under
  `game-streaming/stream` or `phone-streaming/stream` (and
  `stream-settings/stream` from 1.6.x hosts).

**Other bundled extensions in the pre-launch panel** (`ctx.gameSettings`):
NVIDIA (use the settings, the four driver choices, write again before launch),
Performance Mode (on/off), Controller (mapping on/off, default or the game's own
layout), Mod Manager (each existing mod on/off; the folder sync's checks still
apply and their errors are shown), Back Up Saves After Playing (on/off),
Backlog Status (status) and the app's own **Game** group (which of the game's
own executables or Steam the Launch button starts, and favorite). Not offered:
NVIDIA's profile exe and overlay shortcut, the controller layouts themselves,
adding, removing, renaming or retargeting mods, Play modded's exe, save folders,
hiding a game (a hidden game disappears from the client, which couldn't undo
it), custom launch commands, launch arguments and full screen shortcuts.

### `steam-library/` and `epic-library/`: Steam Library, Epic Library

The games owned in each store that aren't installed (examples of
[`ctx.stores`](#stores)). Off by default. No sign-in, and nothing is written to the
stores' folders; the only network use is downloading covers, kept in `ctx.dataPath\images\`.
Both share `extensions/_stores/` (images, telling test servers from games, and following a
download: the store's log says when it runs, and what its program has written to disk how far
it is, an estimate).

- **Steam** (`steam-files.js`): the license list in
  `userdata\<account>\config\licensecache` says who owns each license, the account or a
  Steam family member; `appcache\packageinfo.vdf` and `appinfo\` turn licenses into
  games. The license list is scrambled with the account's number. It is the only one of
  these files to trust for ownership: the others also keep games of people who have left
  the family. The family's games are left out unless the user asks for them.
- **Epic** (`epic-files.js`): the rewritten Epic Games Launcher (late 2026) keeps its
  library, catalog and installations in `%LOCALAPPDATA%\com.epicgames.eglv2`. The older
  launcher's files aren't read. The launcher's sign-in files are never opened.
- **Updates**: Steam's manifest of a game says when it needs one (`StateFlags` has 2 and 4);
  Epic's launcher only logs what its checks find, so Epic updates show after the launcher has
  run and checked, and only those its last three logs tell of. Neither store has a link that
  starts an update, so the app opens the game's page in the store, where the user presses
  Update, and follows the download from there. An Epic `apps/` link without an action starts
  the game.
- Neither format is documented. What doesn't fit gives an error in the extension's
  settings, never a guessed list. The settings also say what was left out and why.

### `ea-library/` and `battlenet-library/`: EA Library, Battle.net Library

Stores like the two above, for listing and installing. Both apps keep their own list of games
encrypted; that is left alone, and so are their sign-in files.

- **EA**: the EA app's log (`EADesktopVerbose.log`) names the account's games at each start
  (`baseSlug`, and an offer id per game). EA's public catalog, asked with those short names
  only, gives names, genres and artwork; answers are kept in `ctx.storage`. Installed games
  come from the registry. The log also follows an install, with sizes; when the log
  goes quiet, what `EABackgroundService.exe` writes is counted.
- **Battle.net**: its log has the account's license numbers, and its cache the game catalog
  with the rules for which license gives which game. The extension applies those rules
  (`grantedProducts`); a condition it doesn't know never counts as met. License numbers are
  not saved, shown or sent. Names and artwork are from the same cache, so nothing is
  downloaded. `product.db` tells what is installed and where. The log gives a
  download's size once; from there, what `Agent.exe` writes is counted. Its window is closed
  when a download starts only if Battle.net is set to stay in the tray, and minimized otherwise;
  the EA app's is always minimized.
- Installing: `origin2://store/open?contextType=OFFER&id=<offer id>` and `battlenet://<id>`
  open the game's page, where the user presses Download or Install. There's no link for uninstalling in either.
- The last list is kept, for when a log has been cleared.

### `itch-library/`: itch.io Library

A store like the ones above, for listing and installing. Off by default. No sign-in: the
list is read from the itch app's own database (`%APPDATA%\itch\db\butler.db`, SQLite in
WAL mode), read-only with Node's built-in `node:sqlite` and never written to. The
profiles' key column is never selected, and the only network use is downloading covers
from itch's image server (`img.itch.zone`), kept in `ctx.dataPath\images\`.

- **Which games** (`itch-files.js`): the games of the most recently connected profile (a
  `download_keys` row per game; several keys are one game), plus every game installed
  or being installed: free games on itch have no key. Only
  `classification` 'game'; games that aren't installed only when they're for Windows.
  One entry per game; the newest finished install counts, and a game that's still
  downloading shows its unfinished folder, so a scan doesn't take it for installed.
- **Installing**: `itch://install?game_id=<id>` opens the itch app at the game's install
  page. There's no link for uninstalling, and the app is left open. The `downloads` table
  says that an install is waiting, going or done, but not how far it is. A first install
  is only in that table until it's finished.
- The format isn't documented and isn't stable: a database that can't be read (a table
  or column moved, or the file damaged) gives an error in the extension's settings, and
  the real error goes to the log. The last list is kept, for when the database can't be
  read.
- Games that are only in a bundle and haven't been claimed have no key, so they don't show.

### `gog-library/`: GOG Library

A store like the ones above, for listing and installing. Off by default. No sign-in: the
list is read from GOG Galaxy's own database (`%ProgramData%\GOG.com\Galaxy\storage\galaxy-2.0.db`,
SQLite in WAL mode), read-only with Node's built-in `node:sqlite` and never written to.
The table that holds Galaxy's client secrets is never read, and the only network use is
downloading covers and backgrounds from GOG's image server (`images.gog.com`), kept in
`ctx.dataPath\images\`.

- **Which games** (`gog-files.js`): the games you own (a license marked owned, with a
  release key of `gog_` and digits only; several rows for one game — several users —
  are one entry), plus every game installed that isn't owned, which shows as installed
  without a license. Out: DLC, and games that aren't installed and are hidden in
  Galaxy's library. A release without properties, or with them unknown, counts as a
  visible game. The name comes from the title piece, else the original title; neither:
  the game is skipped. Games that aren't installed are listed only when
  `osCompatibility` names systems and Windows is one of them, or when it's missing.
  A piece that isn't valid JSON counts as missing and never breaks the whole list.
- **Installing**: `goggalaxy://installationscreen/<id>` opens Galaxy's install window,
  where you choose the folder and options (gog.com uses the same link). There's no link for uninstalling, and the app is left open.
  The `BaseModificationTargets` table says which games Galaxy is working on, but not how
  far it is; a game is in `InstalledBaseProducts` only once it's finished.
- The format isn't documented and isn't stable: a database that can't be read (a table
  or column moved, or the file damaged) gives an error in the extension's settings, and
  the real error goes to the log. The last list is kept, for when the database can't be
  read.

### `game-store/`: Store

One page of popular games on Steam and Epic (`glm.openOverlay`, from a toolbar button), with
covers, prices and discounts. Off by default. Nothing is bought in the app: a game opens its
page in the store. No key or sign-in, and nothing about the library is sent.

- **Sources** (`sources.js`): Steam's web API for last week's top sellers and for game
  details; [CheapShark](https://apidocs.cheapshark.com) for Epic's prices, because Epic's own
  store refuses programs; Epic's free games list. CheapShark has no sales ranks, so Epic's
  part is its most reviewed games, and its prices are for the US. Its terms ask that links
  to a deal go through its redirect page. Only CheapShark's API is documented; an answer
  that doesn't fit is an error, never a guess.
- **Putting it together** (`catalog.js`): the same Steam app id is the same game (CheapShark
  knows it for Epic's games), and the same name when one side has no id. Epic's bundles and
  editions that aren't a game on Steam are left out. Owned games are marked from
  `ctx.games.list({ includeUninstalled: true })`.
- **Asking rarely**: at most five requests, only when the page is opened or refreshed, and
  not again for 3 hours. Each source fails alone: its last answer is shown for up to 48 hours,
  with a line that says so. After a failure it's left alone for 10 minutes, or as long as
  the server asks.
- Another store needs a parser that gives the same entries, a call in `_refresh`, a line in
  `mergeGames` and an address in `storePage`.

### `mod-manager/`: Mod Manager

Mods for each installed game, managed from the **Mods** section of its panel
(or **Manage mods…** in its right-click menu, which opens the same list in an
overlay). Off by default, like every bundled extension.

- **Adding** a mod copies it into the mod store, from a folder, from loose
  files or from a `.zip` (unpacked with Windows' own `tar.exe`, which refuses
  entries with `..` or absolute paths). The files the user picked are never
  changed, and the game folder doesn't change until the mod is turned on. Each
  mod has a name and a target subfolder of the game folder (for example
  `BepInEx\plugins`; empty means the game folder itself). The row shows what
  is at the top of the mod. When that is a single folder that the game doesn't
  have there (a `.zip` that wraps everything in `ModName\`), **Unwrap** moves
  its contents up a level.
- **Turning on and off.** The list is in order, and when two mods that are on
  have the same file, the lower one wins. Every change (on, off, order, target)
  brings the game folder in line with the list. A game file that a mod
  replaces is copied to the backups first and copied back when no mod that's
  on has it any more. Files a mod adds are deleted again, and so are folders it
  made once they're empty. A modded file that changed since it was copied in
  (a game update, the user) is left as it is and the user is told; its backup,
  if any, is set aside in `backups\<game>\_kept\<date>\`, never deleted.
  Changes that touch the game folder are refused while the game is running
  (as far as the app knows: games started from it), and only one change per
  game runs at a time.
- **Play modded**: a second button under the panel's **Launch** button (and "Play modded" in the right-click menu) that starts the game's mod loader, such as `StardewModdingAPI.exe` (SMAPI). The Launch button keeps starting the game as before, so playing with or without mods is one click either way. **Play modded with** in the Mods section chooses the program: *Found* (a loader recognised by its name: SMAPI, `*ModLoader*`, `*ModLauncher*`, the SKSE/F4SE/SFSE/NVSE/FOSE/OBSE loaders; no button when none is found), any of the game's executables, or no button. The launch goes through `ctx.games.launch(gameId, { exe })`, so play time and the other extensions' launch handlers work as usual. This works with mods installed by another tool too (Vortex deploys Stardew's mods, SMAPI loads them). Don't let the Mod Manager and another manager change the same files: Vortex links its files into the game folder, and overwriting one could change Vortex's own copy.
- **Remove** (clicked twice) turns the mod off first and then deletes its copy.
  If some of its files can't be taken out (in use, read-only), it stays in
  the list, turned off.
- **Settings**: the number of mods, the size of the mod store and of the
  backups, **Turn off all mods** (every installed game that isn't running) and
  **Open mod store**. Turning the extension off leaves mods that are on in
  the game folders. To put the originals back, turn the mods off first.
- `main.js`: the list of each game's mods is in storage (`games`: game id →
  `{ mods: [{ id, name, target, enabled, addedAt, bytes, files, source }] }`).
  The files are under `ctx.dataPath`, by a hash of the game id:
  `mods\<game>\<mod id>\` (the mod), `backups\<game>\` (the game's originals,
  at their paths in the game folder) and `state\<game>.json` (each file a mod
  put in the game folder: which mod, its size and modified time, whether
  there is a backup, plus the folders it made). `sync()` works out which mod
  should own each file, takes out what shouldn't be there, then copies in
  what's missing. The state file is written every 50 file changes and at the
  end. Every path is checked to stay inside the game folder. Links in a mod
  are skipped. A game removed from the library (`'game-removed'`) loses its
  mods, backups and state. The native file pickers are Electron's
  `dialog.showOpenDialog` in the main script.
- `renderer.js`: the list (`registerGameDetailSection`, whose summary is
  "2 mods, 1 on"), the same list in `glm.openOverlay` from
  `registerGameMenuItem`, and a Settings section. Names and targets are saved
  when the box loses focus or on Enter. While a change runs, the controls are
  disabled and a line says what's happening. Problems and kept files are shown
  under the buttons.
- The play choice is in storage too (`play`: game id → exe path, or `''` for no button; no entry means the loader found). `counts` (per installed game: mods, mods on and the Play modded program) is what the button, menu item and section summary read, refreshed after every change and each rescan.
- Not in this version: downloads (Nexus and others), load-order files such as
  `plugins.txt`, `.7z` / `.rar`, links instead of copies, and profiles.
- Tested with an isolated copy of the app driven over CDP, with the file
  pickers stubbed: adding from a folder, files and a `.zip`, unwrapping,
  targets (one leaving the game folder refused), on/off with backups and
  restore, order deciding which mod's file wins, made folders removed, a file
  changed after modding kept and reported, rename, remove while on, the
  overlay from the game menu and **Turn off all mods**. Play modded: the loader found by name, the button starting it while **Launch** still starts the game's own exe and keeps its target, choosing another exe or none, and the menu item. The "game is running"
  refusal wasn't exercised.
