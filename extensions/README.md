# Extensions

Extensions add optional features to Game Library Manager. Each extension is a
folder with a `manifest.json`, a Node script that runs in the main process, and
optionally a script and stylesheet for the app window.

> **Extensions are trusted local code.** There is no sandbox and no permission
> system: the main script runs with full Node.js access, and the page script runs
> inside the app window. Only install extensions you wrote or fully trust.
> There is no extension store and no auto-update.

## Where extensions live

| Kind | Folder | Default |
| --- | --- | --- |
| Bundled | `extensions/<id>/` in this repo (packed into the app) | off |
| Installed | `%APPDATA%\game-library-manager\extensions\<id>\` | off |

The folder name must equal the extension's `id`. If the same id exists in both
places, the installed copy is used. Turn extensions on and off in
**Settings → Extensions**; that list also has **Install from folder…** (copies a
folder with a valid manifest into the installed folder) and **Remove** (installed
extensions only; their saved data is kept).

Which extensions are on is saved in the app's store under `extensions`
(`{ "<id>": true }`).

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
| `id` | yes | `a-z`, `0-9` and `-`. Must match the folder name. |
| `name` | yes | Shown in Settings. |
| `version` | yes | Any string; shown in Settings and used to bust the page's cache. |
| `description` | no | Shown in Settings. |
| `apiVersion` | yes | Must be `1`. |
| `main` | yes | Node script for the main process (relative path inside the folder). |
| `renderer` | no | Script loaded into the app window after the app's own scripts. |
| `styles` | no | CSS loaded into the app window. |
| `legacyStoreKeys` | no | Bundled extensions only: app store keys copied into the extension's storage the first time it runs (used when a built-in feature becomes an extension). |

## Main script

The `main` script exports `activate(ctx)` and, optionally, `deactivate()`. Both
may be `async`. `deactivate()` must stop everything the extension started that
`ctx` doesn't track: child processes, timers, sockets, file watchers.
Listeners and IPC handlers registered through `ctx` are removed automatically.
Extensions are turned on and off while the app runs, so `activate` can be called
again later in the same process (the module is loaded fresh each time).

```js
let timer = null;

function activate(ctx) {
  ctx.ipc.handle('hello', (name) => `Hello ${name}`);
  ctx.on('game-launched', (game) => ctx.log.info('Launched', game.name));
  timer = setInterval(() => ctx.ipc.send('tick', Date.now()), 60000);
}

function deactivate() {
  clearInterval(timer);
}

module.exports = { activate, deactivate };
```

### `ctx`

| Member | Description |
| --- | --- |
| `ctx.id`, `ctx.version`, `ctx.apiVersion` | The extension's id and version, and the host's API version. |
| `ctx.extensionPath` | The extension's folder. For a bundled extension in an installed build this is inside `app.asar`: `fs` can read it, but outside programs can't. |
| `ctx.dataPath` | `%APPDATA%\game-library-manager\extension-data\<id>`, a writable folder for this extension. Not created until you call `ctx.ensureDataPath()` (which returns it). |
| `ctx.storage.get(key, fallback)` / `.set(key, value)` / `.delete(key)` / `.getAll()` | JSON values saved in the app's store under the single key `ext:<id>`. Kept when the extension is removed. |
| `ctx.games.list()` / `ctx.games.get(id)` | Read-only (frozen) copies of the games from the last scan. A game's `id` is its folder path. |
| `ctx.on(event, listener)` | Returns an unsubscribe function. Events: `'games-scanned'` (array of games), `'game-launched'` (the game, plus `launchedWith`: the exe path or `'steam'`), `'app-quit'`. |
| `ctx.ipc.handle(channel, fn)` | Answers `window.api.ext.invoke(id, channel, ...args)` from the page. `fn(...args)` may return a value or a promise. |
| `ctx.ipc.send(channel, payload)` | Delivers to `window.api.ext.on(id, channel, cb)` in the page. |
| `ctx.onDispose(fn)` | Run `fn` when the extension is turned off, after `deactivate()`. |
| `ctx.log.info / warn / error` | Console output prefixed with `[ext:<id>]`. |

Channels are private to the extension: another extension can't call or receive them.

## Page script (`window.glm`)

The `renderer` script is a classic script that runs once when the extension is
turned on (or when the app starts with it on). Use only `window.glm` and
`window.api.ext`, not the app's own globals, which may change. Wrapping the
script in `(() => { ... })()` keeps its variables private.

The page's Content Security Policy only allows scripts and styles from the app
and from `glm-ext://`, which serves files from the extension folders of
extensions that are on. Inline `<script>` and `eval` don't work; inline
`style="..."` attributes do.

When an extension is turned off, the app reloads the window to take its UI out.

| Member | Description |
| --- | --- |
| `glm.apiVersion` | `1` |
| `glm.registerSettingsSection({ id, title, render(el), onOpen?(el) })` | Adds a group to Settings (above Accent Color). `render` fills `el` once; `onOpen` runs each time Settings opens. Returns an unregister function. |
| `glm.registerGameDetailSection({ id, render(game), onClick?, onChange?, onInput? })` | Adds a section to the game panel, under the Launch button. `render(game)` returns an HTML string (`''` for nothing) and runs every time the panel renders. `onClick(event, game)` etc. receive events from inside the section. Returns an unregister function. |
| `glm.refreshGameDetail()` | Re-render the extension sections of the open game panel, e.g. after async data arrives. |
| `glm.onGameDetailOpen(cb)` | `cb(game)` whenever a game's panel opens. Returns an unsubscribe function. |
| `glm.openOverlay({ html, className?, onClose? })` | Opens a modal over everything (Settings included) and returns `{ element, body, close() }`. `html` goes into `body`. Escape closes the top overlay only; so do its × button and a click on the backdrop. `onClose` runs however it was closed. |
| `glm.notify(message, type?)` | Toast. `type` is `'info'`, `'success'` or `'error'`. |
| `glm.escapeHtml(value)` | Escape text for HTML. Use it for anything you put into `render` output. |
| `glm.getGame(id)` / `glm.getGames()` | Read-only copies of games as the page knows them, with a `displayName` field. |
| `glm.currentGameId()` | Id of the game whose panel is open, or `null`. |
| `glm.displayName(game)` | The name the app shows for a game. |
| `glm.invoke(id, channel, ...args)` / `glm.on(id, channel, cb)` | Same as `window.api.ext.invoke` / `.on`. |

Useful app CSS classes: `setting-hint`, `toggle-row`, `secondary-btn`,
`primary-btn`, `link-btn`, `action-btn secondary small`, `backup-row`. Colors are
CSS variables such as `--accent`, `--text-primary`, `--text-secondary`,
`--bg-primary`, `--border-color`.

## Example

`renderer.js` for an extension that shows the folder size from its main script:

```js
(() => {
  const sizes = new Map();
  window.glm.registerGameDetailSection({
    id: 'folder-size',
    render: (game) => sizes.has(game.id)
      ? `<p class="setting-hint">Folder: ${window.glm.escapeHtml(sizes.get(game.id))}</p>`
      : '',
  });
  window.glm.onGameDetailOpen(async (game) => {
    sizes.set(game.id, await window.glm.invoke('folder-size', 'size', game.id));
    if (window.glm.currentGameId() === game.id) window.glm.refreshGameDetail();
  });
})();
```

## Bundled extensions

- `controller/`: play keyboard-and-mouse games with a PS4 or XInput controller.
  Its C# helper (`pad-helper.cs`) is copied out of the app and compiled with the
  .NET Framework's `csc.exe` into its data folder on first use.
