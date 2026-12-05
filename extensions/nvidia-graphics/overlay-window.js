/**
 * The in-game overlay: a small always-on-top window shown over the running game
 * with a global keyboard shortcut.
 *
 * - The shortcut is registered with Electron's globalShortcut only while it's
 *   wanted (main.js: a launched game is running and the overlay is on), and is
 *   unregistered in destroy(). Only this accelerator is ever unregistered, so
 *   other shortcuts of the app are left alone.
 * - The window is created on first use and hidden (not destroyed) when closed;
 *   main.js destroys it with closeWindow() once no game is running, so a hidden
 *   window never keeps the app open.
 * - Focus: the window that had focus when the shortcut was pressed (the game) is
 *   remembered, and activated again (restored if it minimized) when the overlay
 *   closes. main.js does both through the helper (fgget / fgset in nv-helper.cs).
 * - Its page (overlay/) talks to this file over its own webContents' IPC, so
 *   nothing is added to the app's global ipcMain and it all goes away with the
 *   window.
 * - Windows only lets a normal window draw over games in windowed or borderless
 *   (windowed) fullscreen mode. Over exclusive fullscreen the game is minimized
 *   or the overlay isn't visible: the overlay page says so. Some games also
 *   minimize whenever they lose focus, even in borderless mode (Unity games
 *   do by default); they come back when the overlay closes.
 */
const path = require('path');
const { BrowserWindow, globalShortcut, screen } = require('electron');

const WIDTH = 420;
const HEIGHT = 600;
const MARGIN = 24;

class OverlayWindow {
  /**
   * @param {object} opts
   * @param {string} opts.dir the extension folder
   * @param {() => Promise<object>} opts.getState what the overlay shows
   * @param {(patch: object) => Promise<object>} opts.update change the current game's setting
   * @param {() => void} opts.onShortcutChanged called when the shortcut is (un)registered
   * @param {() => Promise<{hwnd: string, rect: object|null}|null>} opts.rememberFocus the window that has
   *   focus before the overlay opens (the game), or null when it's one of this app's own windows
   * @param {(hwnd: string) => Promise<boolean>} opts.activate bring a window to the front (restoring it
   *   if minimized); false if Windows refused
   */
  constructor({ dir, log, getState, update, onShortcutChanged, rememberFocus, activate }) {
    this.dir = dir;
    this.rememberFocus = rememberFocus;
    this.activate = activate;
    this.returnTo = null;
    this.log = log;
    this.getState = getState;
    this.update = update;
    this.onShortcutChanged = onShortcutChanged;
    this.win = null;
    this.accelerator = null;     // registered accelerator, or null
    this.shortcutError = null;
    this.destroyed = false;
    this.toggle = () => { this.toggleVisible().catch(err => this.log.error('Overlay:', err)); };
  }

  get shortcutActive() {
    return Boolean(this.accelerator);
  }

  static isValidAccelerator(accelerator) {
    // Electron accepts "Mod+Mod+Key"; require at least one modifier so a plain key isn't taken from games.
    const parts = String(accelerator).split('+').map(p => p.trim()).filter(Boolean);
    if (parts.length < 2) return false;
    const mods = ['Alt', 'Shift', 'Ctrl', 'Control', 'CommandOrControl', 'CmdOrCtrl', 'Super', 'Meta'];
    return parts.slice(0, -1).every(p => mods.includes(p)) && !mods.includes(parts[parts.length - 1]);
  }

  /** Register `accelerator` (or nothing, with null). */
  setShortcut(accelerator) {
    if (this.destroyed || accelerator === this.accelerator) return;
    this._unregister();
    this.shortcutError = null;
    if (accelerator) {
      let ok = false;
      try {
        ok = globalShortcut.register(accelerator, this.toggle);
      } catch (err) {
        this.shortcutError = `Invalid shortcut: ${err.message}`;
      }
      if (ok) this.accelerator = accelerator;
      else if (!this.shortcutError) this.shortcutError = `${accelerator} is already used by another program`;
      if (this.shortcutError) this.log.warn(this.shortcutError);
    }
    this.onShortcutChanged();
  }

  _unregister() {
    if (!this.accelerator) return;
    try { globalShortcut.unregister(this.accelerator); } catch { /* already gone */ }
    this.accelerator = null;
  }

  _create() {
    const win = new BrowserWindow({
      width: WIDTH,
      height: HEIGHT,
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      movable: true,
      minimizable: true, // hide() minimizes it to hand focus back; there's no frame or button
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      focusable: true,
      hasShadow: false,
      title: 'NVIDIA settings',
      webPreferences: {
        preload: path.join(this.dir, 'overlay', 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    });
    // Above full-screen windows (borderless games), not just normal ones.
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setVisibleOnAllWorkspaces(true);
    win.removeMenu();
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event) => event.preventDefault());

    const ipc = win.webContents.ipc;
    ipc.handle('nvg-overlay:state', () => this.getState());
    ipc.handle('nvg-overlay:update', (event, patch) => this.update(patch));
    ipc.on('nvg-overlay:close', () => { this.hide().catch(err => this.log.error('Overlay:', err)); });
    win.on('blur', () => { /* stays open: the user may click the game and come back with the shortcut */ });
    win.on('closed', () => { if (this.win === win) this.win = null; });

    win.loadFile(path.join(this.dir, 'overlay', 'overlay.html'));
    this.win = win;
    return win;
  }

  async show() {
    if (this.destroyed) return;
    if (!this.win || this.win.isDestroyed() || !this.win.isVisible()) {
      try {
        this.returnTo = await this.rememberFocus();
      } catch (err) {
        this.returnTo = null;
        this.log.warn('Could not tell which window had focus:', err.message);
      }
      if (this.destroyed) return;
    }
    const win = this.win || this._create();
    if (win.isMinimized()) win.restore(); // hide() minimizes it first
    // Top-right corner of the game's display (the mouse's display if the game's isn't known).
    const area = this._display().workArea;
    win.setBounds({
      x: Math.round(area.x + area.width - WIDTH - MARGIN),
      y: Math.round(area.y + MARGIN),
      width: WIDTH,
      height: Math.min(HEIGHT, area.height - 2 * MARGIN),
    });
    const reveal = () => {
      if (this.destroyed || win.isDestroyed()) return;
      win.show();
      win.focus();
      win.webContents.send('nvg-overlay:shown');
      this._keepFocus(win);
    };
    if (win.webContents.isLoading()) win.webContents.once('did-finish-load', reveal);
    else reveal();
  }

  _display() {
    const rect = this.returnTo && this.returnTo.rect;
    if (rect && rect.width > 0 && rect.height > 0) {
      try {
        // The helper gives physical pixels; Electron's displays are in DIPs.
        const dip = process.platform === 'win32' ? screen.screenToDipRect(null, rect) : rect;
        return screen.getDisplayMatching(dip);
      } catch { /* fall back to the mouse's display */ }
    }
    return screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  }

  /**
   * Some games (Unity ones in borderless full screen, for example) minimize when
   * they lose focus, and Windows then activates the app's main window instead of
   * the overlay, a moment after it opened. Take focus back while that settles.
   */
  _keepFocus(win) {
    const handle = win.getNativeWindowHandle();
    const hwnd = String(handle.length >= 8 ? handle.readBigUInt64LE(0) : handle.readUInt32LE(0));
    for (const delay of [250, 600, 1000, 1600, 2500]) {
      setTimeout(() => {
        if (this.destroyed || win.isDestroyed() || !win.isVisible() || win.isFocused()) return;
        this.activate(hwnd).catch(() => {});
      }, delay);
    }
  }

  async hide() {
    if (!this.win || this.win.isDestroyed() || !this.win.isVisible()) return;
    // Windows doesn't reliably activate the game when a window hides (it often
    // picks the desktop), so activate the window that had focus first, while
    // this app is still the foreground process and so is allowed to.
    const target = this.returnTo;
    this.returnTo = null;
    let returned = false;
    if (target) {
      try {
        returned = await this.activate(target.hwnd);
        if (!returned) this.log.warn('Windows did not let the game take focus back');
      } catch (err) {
        this.log.warn('Could not give focus back to the game:', err.message);
      }
    }
    if (!this.win || this.win.isDestroyed()) return;
    // Fallback: minimizing the focused overlay makes Windows activate the next
    // window down (the game) rather than whatever it picks for a hidden window.
    if (!returned && this.win.isFocused()) this.win.minimize();
    this.win.hide();
  }

  async toggleVisible() {
    if (this.win && !this.win.isDestroyed() && this.win.isVisible()) return this.hide();
    return this.show();
  }

  /** Close the window for good (it's made again on the next show), e.g. when no game is running. */
  closeWindow() {
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
    this.win = null;
  }

  destroy() {
    this.destroyed = true;
    this._unregister();
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
    this.win = null;
  }
}

module.exports = { OverlayWindow };
