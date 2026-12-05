/**
 * Remote Desktop, main process: share a whole display of this PC with a
 * paired PC, or use another PC's desktop from this one.
 *
 * It uses the same engine as Game Streaming (../_streaming, see link.js) but
 * is a separate service: its own pairings, its own ports (47710, 47711) and
 * its own on/off switch, and the handshake names the service, so a PC paired
 * for Game Streaming can't reach the desktop.
 *
 * While a display is shared, this PC shows a small always-on-top bar saying
 * who is connected, with a Stop button (it is in the picture too, so the
 * other side sees it is being shown).
 */
const { BrowserWindow, screen } = require('electron');
const { createLink } = require('../_streaming/link');
const { listDisplays } = require('../_streaming/streams');

const DEFAULT_PORT = 47710;
const DISCOVERY_PORT = 47711;
const STOP_URL = 'glm-remote-desktop://stop';

let ctx = null;
let link = null;
let banner = null; // the "shared with" bar while a display is shared

/** A paired client asked for a display: its id, or null for the main one. */
function streamTarget(channel, displayId) {
  const displays = listDisplays();
  const display = displayId == null ? displays.find(d => d.primary) : displays.find(d => d.id === String(displayId));
  if (!display) throw new Error('That display is no longer connected');
  return { kind: 'desktop', displayId: display.id, name: display.name };
}

// -----------------------------------------------------------------
// The "shared with" bar
// -----------------------------------------------------------------

function bannerHtml(text) {
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
  html, body { margin: 0; height: 100%; overflow: hidden; }
  body { display: flex; align-items: center; gap: 10px; padding: 0 6px 0 12px; box-sizing: border-box;
    font: 13px 'Segoe UI', sans-serif; color: #fff; background: #b3261e; -webkit-app-region: drag; user-select: none; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: #fff; flex: none; }
  .text { flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  a { -webkit-app-region: no-drag; color: #b3261e; background: #fff; text-decoration: none; font-weight: 600;
    padding: 3px 12px; border-radius: 3px; }
</style></head><body>
  <span class="dot"></span><span class="text">${esc(text)}</span><a href="${STOP_URL}">Stop</a>
</body></html>`;
}

function showBanner(session) {
  closeBanner();
  const displays = screen.getAllDisplays();
  const display = displays.find(d => String(d.id) === session.target.displayId) || screen.getPrimaryDisplay();
  const width = 440;
  const height = 34;
  const win = new BrowserWindow({
    width,
    height,
    x: Math.round(display.workArea.x + (display.workArea.width - width) / 2),
    y: display.workArea.y,
    frame: false,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    focusable: false,
    show: false,
    backgroundColor: '#b3261e',
    webPreferences: { partition: 'rd-banner', sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  const stop = (event, url) => {
    event.preventDefault();
    if (url === STOP_URL && link && link.hostSession === session) session.end(`Stopped on ${link.deviceName()}`, { local: true });
  };
  win.webContents.on('will-navigate', stop);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.on('closed', () => { if (banner === win) banner = null; });
  win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(bannerHtml(`${session.channel.peer.name} can see ${session.allowInput ? 'and use ' : ''}${session.title}`))}`);
  win.once('ready-to-show', () => { if (!win.isDestroyed()) win.showInactive(); });
  banner = win;
}

function closeBanner() {
  if (banner && !banner.isDestroyed()) banner.destroy();
  banner = null;
}

// -----------------------------------------------------------------
// Activation
// -----------------------------------------------------------------

function activate(context) {
  ctx = context;
  link = createLink({
    ctx,
    service: 'remote-desktop',
    title: 'Remote Desktop',
    defaultPort: DEFAULT_PORT,
    discoveryPort: DISCOVERY_PORT,
    serve(channel) {
      channel.handle('displays', () => ({ hostName: link.deviceName(), displays: listDisplays() }));
    },
    stream: {
      kind: 'desktop',
      target: streamTarget,
      onStarted: session => showBanner(session),
      onEnded: () => closeBanner(),
      async title(hostId, displayId, channel) {
        const { displays } = await channel.request('displays');
        const display = (displays || []).find(d => d.id === displayId);
        if (!display) throw new Error('That display is no longer connected on the other PC');
        return display.name;
      },
    },
    onStopHosting: () => closeBanner(),
  });

  ctx.ipc.handle('displays', async hostId => (await link.remote(String(hostId))).request('displays'));
  ctx.ipc.handle('watch', (hostId, displayId) => link.watch(String(hostId), String(displayId)));

  link.activate();
}

function deactivate() {
  if (!ctx) return;
  link.deactivate();
  closeBanner();
  link = null;
  ctx = null;
}

module.exports = { activate, deactivate };
