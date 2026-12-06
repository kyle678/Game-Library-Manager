// ===================================
// Phone Streaming: the phone's web app. Pairs with the PC (PIN), browses its
// library, and listens for changes over a long poll (/api/events).
// Served by the PC (main.js / server.js) over HTTPS on the home network.
// ===================================
(() => {
  const $ = id => document.getElementById(id);
  const views = ['loading', 'pairView', 'libraryView', 'streamView'];
  let library = [];
  let hostName = '';
  let current = null; // the game in the sheet
  let conn = null;    // { cid, after, stopped }
  let reloadTimer = null;

  // ---------- API ----------

  class ApiError extends Error {
    constructor(status, message) {
      super(message);
      this.status = status;
    }
  }

  async function api(method, url, body, { signal } = {}) {
    let res;
    try {
      res = await fetch(url, {
        method,
        credentials: 'same-origin',
        cache: 'no-store',
        signal,
        headers: method === 'GET' ? {} : { 'Content-Type': 'application/json', 'X-GLM-Phone': '1' },
        body: method === 'GET' ? undefined : JSON.stringify(body || {}),
      });
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      throw new ApiError(0, "Can't reach the PC. Is it on, with the app open and Phone Streaming on?");
    }
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    if (!res.ok) {
      if (res.status === 401) showPairing();
      throw new ApiError(res.status, (data && data.error) || `The PC answered ${res.status}`);
    }
    return data;
  }

  // ---------- views ----------

  function show(id) {
    for (const v of views) $(v).hidden = v !== id;
  }

  let toastTimer = null;
  function toast(text, ms = 3500) {
    const el = $('toast');
    el.textContent = text;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, ms);
  }

  function guessDeviceName() {
    const ua = navigator.userAgent;
    if (/iPhone/.test(ua)) return 'iPhone';
    if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad';
    const m = /Android [\d.]+; ([^;)]+?)(?: Build|\))/.exec(ua);
    if (m && m[1] && !/^K$/.test(m[1])) return m[1].trim().slice(0, 40);
    if (/Android/.test(ua)) return 'Android phone';
    return 'Phone';
  }

  function showPairing() {
    stopEvents();
    closeSheets();
    show('pairView');
    if (!$('deviceName').value) $('deviceName').value = localStorage.getItem('glm-phone-name') || guessDeviceName();
    $('pin').focus();
  }

  async function pairSubmit(e) {
    e.preventDefault();
    const btn = $('pairBtn');
    const err = $('pairError');
    err.hidden = true;
    btn.disabled = true;
    try {
      const name = $('deviceName').value.trim();
      localStorage.setItem('glm-phone-name', name);
      const result = await api('POST', '/api/pair', { pin: $('pin').value, name });
      $('pin').value = '';
      toast(`Paired with ${result.hostName}`);
      await start();
    } catch (ex) {
      err.textContent = ex.message;
      err.hidden = false;
    } finally {
      btn.disabled = false;
    }
  }

  // ---------- library ----------

  async function loadLibrary() {
    const data = await api('GET', '/api/library');
    library = Array.isArray(data.games) ? data.games : [];
    hostName = data.hostName || 'PC';
    $('hostName').textContent = hostName;
    document.title = `${hostName} · Games`;
    renderGrid();
  }

  function sorted(list) {
    const by = $('sort').value;
    const name = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
    const copy = list.slice();
    // Games running on the PC now come first, whatever the order (Resume).
    const first = (a, b) => (b.playing === true) - (a.playing === true);
    if (by === 'name') return copy.sort((a, b) => first(a, b) || name(a, b));
    if (by === 'playtime') return copy.sort((a, b) => first(a, b) || (b.playtimeMs - a.playtimeMs) || name(a, b));
    const t = g => (g.lastPlayed ? new Date(g.lastPlayed).getTime() || 0 : 0);
    return copy.sort((a, b) => first(a, b) || (t(b) - t(a)) || name(a, b));
  }

  function coverUrl(game, kind = 'cover') {
    return `/api/cover?id=${encodeURIComponent(game.id)}&kind=${kind}`;
  }

  function renderGrid() {
    const q = $('search').value.trim().toLowerCase();
    const list = sorted(library.filter(g => !q || g.name.toLowerCase().includes(q)));
    const grid = $('grid');
    grid.textContent = '';
    const keep = padFocus;
    const note = $('libraryNote');
    note.hidden = list.length > 0;
    note.textContent = library.length ? 'No games match your search.' : `No games on ${hostName} yet. Add a library folder in the app on the PC.`;
    for (const game of list) {
      const tile = document.createElement('button');
      tile.className = 'tile';
      tile.setAttribute('role', 'listitem');
      tile.dataset.id = game.id;
      const img = document.createElement('img');
      img.loading = 'lazy';
      img.decoding = 'async';
      img.alt = '';
      img.src = coverUrl(game);
      img.addEventListener('error', () => { img.remove(); tile.classList.add('no-cover'); });
      const label = document.createElement('span');
      label.className = 'tile-name';
      const text = document.createElement('span');
      text.textContent = game.name;
      label.append(text);
      tile.append(img, label);
      if (game.playing) {
        const badge = document.createElement('span');
        badge.className = 'badge';
        badge.textContent = 'Playing';
        tile.append(badge);
      }
      tile.addEventListener('click', () => openGame(game.id));
      grid.append(tile);
    }
    if (keep >= 0 && grid.children.length) {
      padFocus = Math.min(keep, grid.children.length - 1);
      grid.children[padFocus].classList.add('pad-focus');
    }
  }

  function formatPlaytime(ms) {
    const h = Math.floor(ms / 3600000);
    const m = Math.round((ms % 3600000) / 60000);
    if (!ms) return 'Not played yet';
    return h ? `${h} h ${m} min played` : `${m} min played`;
  }

  function openGame(id) {
    const game = library.find(g => g.id === id);
    if (!game) return;
    current = game;
    $('sheetTitle').textContent = game.name;
    const meta = [formatPlaytime(game.playtimeMs)];
    if (game.playing) meta.unshift(`Running on ${hostName} now: Resume streams it without starting it again`);
    $('sheetMeta').textContent = meta.join(' · ');
    const hero = $('sheetHero');
    hero.textContent = '';
    const img = document.createElement('img');
    img.alt = '';
    img.src = coverUrl(game, 'hero');
    img.addEventListener('error', () => { img.src = coverUrl(game); }, { once: true });
    hero.append(img);
    const note = $('sheetNote');
    note.hidden = game.launchable || game.playing;
    note.textContent = game.launchable ? '' : 'The app on the PC doesn\'t know how to start this game yet.';
    $('playBtn').disabled = !game.launchable && !game.playing;
    $('playBtn').textContent = game.playing ? 'Resume' : 'Play';
    $('settingsBtn').hidden = false;
    pre = null;
    renderSettings();
    $('sheet').hidden = false;
  }

  /** ⚙ Settings in the game's sheet: its settings, without starting it (Play stays below). */
  function openSettings() {
    if (!current) return;
    $('settingsBtn').hidden = true;
    loadSettings(current);
  }

  // ---------- settings before Play ----------
  //
  // The game's settings on the PC (the groups its extensions declared, one
  // request), Stream Settings first, each collapsible; every change is saved at
  // once. The picture choices of Stream Settings are this phone's own, kept in
  // its browser per game. Shown here, never in the stream.

  const STREAM_GROUP = 'stream-settings/stream'; // this panel's section key
  // The PC's Stream Settings group: part of Phone Streaming or Game Streaming there (older PCs: its own extension).
  const HOST_STREAM_GROUPS = ['phone-streaming/stream', 'game-streaming/stream', 'stream-settings/stream'];
  const PHONE_GROUP = '@this-phone';
  const PHONE_FIELDS = [
    { key: 'quality', label: 'Quality', type: 'enum', options: [
      { value: 'default', label: 'My default' }, { value: 'auto', label: 'Auto' }, { value: 'high', label: 'High' },
      { value: 'medium', label: 'Medium' }, { value: 'low', label: 'Low' }] },
    { key: 'fps', label: 'Frame rate cap', type: 'enum', options: [
      { value: 'default', label: 'My default' }, { value: 30, label: '30 fps' }, { value: 60, label: '60 fps' }, { value: 120, label: '120 fps' }] },
    { key: 'priority', label: 'Auto aims for', type: 'enum', options: [
      { value: 'default', label: 'My default' }, { value: 'latency', label: 'Fast response' },
      { value: 'balanced', label: 'Balanced' }, { value: 'quality', label: 'Sharp picture' }] },
  ];
  const openSections = new Set([STREAM_GROUP]);
  let pre = null; // { gameId, groups, error }

  function phoneGamePrefs(gameId) {
    let all = {};
    try { all = JSON.parse(localStorage.getItem('glm-phone-games') || '{}') || {}; } catch { all = {}; }
    const saved = all[gameId] || {};
    const out = {};
    for (const f of PHONE_FIELDS) out[f.key] = f.options.some(o => o.value === saved[f.key]) ? saved[f.key] : 'default';
    return out;
  }

  function setPhoneGamePrefs(gameId, patch) {
    let all = {};
    try { all = JSON.parse(localStorage.getItem('glm-phone-games') || '{}') || {}; } catch { all = {}; }
    const next = { ...phoneGamePrefs(gameId), ...patch };
    delete all[gameId];
    if (PHONE_FIELDS.some(f => next[f.key] !== 'default')) all[gameId] = next;
    const keys = Object.keys(all);
    for (const k of keys.slice(0, Math.max(0, keys.length - 300))) delete all[k];
    localStorage.setItem('glm-phone-games', JSON.stringify(all));
    return next;
  }

  async function loadSettings(game) {
    pre = { gameId: game.id, groups: null, error: null, status: new Map() };
    renderSettings();
    const at = pre;
    try {
      const data = await api('GET', `/api/game-settings?id=${encodeURIComponent(game.id)}`);
      at.groups = data && Array.isArray(data.groups) ? data.groups : [];
    } catch (err) {
      at.groups = [];
      if (err.status === 404 && /Not found/.test(err.message)) at.older = true;
      else at.error = err.message;
    }
    if (pre !== at) return;
    renderSettings();
  }

  function sections() {
    const groups = pre.groups || [];
    const stream = groups.find(g => HOST_STREAM_GROUPS.includes(g.group));
    // Stream Settings always first: this phone's own choices need nothing from the PC; the PC's
    // part (controller type, full screen key) comes from its streaming extensions.
    const pcPart = stream ? { ...stream, label: 'On the PC' } : {
      group: null,
      label: 'On the PC',
      fields: [],
      hint: pre.older ? `${hostName} has an older version of Game Library Manager, so its controller options can't be set from here. Update the app there.`
        : pre.error ? `Couldn't load ${hostName}'s options.`
          : `Update Game Library Manager on ${hostName} for controller options.`,
    };
    const out = [{ key: STREAM_GROUP, title: 'Stream Settings', sub: '', error: stream ? stream.error : null, parts: [
      pcPart,
      { group: PHONE_GROUP, label: 'On this phone', fields: PHONE_FIELDS, values: phoneGamePrefs(pre.gameId) },
    ] }];
    for (const g of groups) {
      if (g !== stream) out.push({ key: g.group, title: g.title, sub: g.extensionName !== g.title ? g.extensionName : '', error: g.error, parts: [g] });
    }
    return out;
  }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function fieldRow(part, f) {
    const row = el('div', 'pre-row');
    const value = part.values ? part.values[f.key] : null;
    const st = pre.status.get(`${part.group}|${f.key}`);
    let control;
    if (f.type === 'boolean') {
      control = el('input');
      control.type = 'checkbox';
      control.checked = value === true;
      control.addEventListener('change', () => saveField(part.group, f, control.checked));
    } else if (f.type === 'enum') {
      control = el('select');
      if (value === null || value === undefined) {
        const none = el('option', '', '—');
        none.value = '';
        none.disabled = true;
        none.selected = true;
        control.append(none);
      }
      f.options.forEach((o, i) => {
        const opt = el('option', '', o.label);
        opt.value = String(i);
        opt.selected = o.value === value;
        control.append(opt);
      });
      control.addEventListener('change', () => saveField(part.group, f, f.options[Number(control.value)].value));
    } else {
      control = el('input');
      control.type = 'number';
      control.inputMode = 'decimal';
      control.min = String(f.min);
      control.max = String(f.max);
      control.step = f.step === undefined ? 'any' : String(f.step);
      control.value = typeof value === 'number' ? String(value) : '';
      control.addEventListener('change', () => saveField(part.group, f, control.value.trim() === '' ? NaN : Number(control.value)));
    }
    control.disabled = Boolean(st && st.saving);
    const label = el('label', f.type === 'boolean' ? 'pre-bool' : 'pre-field');
    const name = el('span', 'pre-label', f.label + (f.unit ? ` (${f.unit})` : ''));
    if (f.type === 'boolean') label.append(control, name);
    else label.append(name, control);
    row.append(label);
    if (st) row.append(el('div', `pre-status${st.error ? ' error' : ''}`, st.text));
    if (f.help) row.append(el('div', 'pre-help', f.help));
    return row;
  }

  function renderSettings() {
    const box = $('sheetSettings');
    box.textContent = '';
    if (!pre) return;
    if (pre.groups === null) {
      box.append(el('p', 'muted', 'Loading its settings…'));
      return;
    }
    if (pre.error) box.append(el('p', 'error', `Couldn't load the game's settings: ${pre.error}`));
    for (const s of sections()) {
      const details = el('details', 'pre-section');
      details.open = openSections.has(s.key);
      details.addEventListener('toggle', () => { if (details.open) openSections.add(s.key); else openSections.delete(s.key); });
      const summary = el('summary');
      summary.append(el('span', 'pre-title', s.title));
      if (s.sub) summary.append(el('span', 'pre-sub', s.sub));
      details.append(summary);
      const body = el('div', 'pre-body');
      if (s.error) body.append(el('p', 'error', s.error));
      for (const part of s.parts) {
        if (part.label) body.append(el('div', 'pre-part', part.label));
        if (part.hint) body.append(el('p', 'muted pre-hint', part.hint));
        for (const f of part.fields || []) body.append(fieldRow(part, f));
      }
      details.append(body);
      box.append(details);
    }
  }

  async function saveField(groupKey, field, value) {
    if (!pre) return;
    const at = pre;
    const key = `${groupKey}|${field.key}`;
    if (field.type === 'number' && !Number.isFinite(value)) {
      at.status.set(key, { error: true, text: 'Enter a number' });
      renderSettings();
      return;
    }
    at.status.set(key, { saving: true, text: 'Saving…' });
    renderSettings();
    let next;
    try {
      if (groupKey === PHONE_GROUP) {
        setPhoneGamePrefs(at.gameId, { [field.key]: value });
        next = { text: 'Saved' };
      } else {
        const result = await api('POST', '/api/game-settings', { gameId: at.gameId, group: groupKey, values: { [field.key]: value } });
        const group = at.groups.find(g => g.group === groupKey);
        if (group && result && result.values) group.values = result.values;
        next = result && result.error ? { error: true, text: result.error } : { text: 'Saved' };
      }
    } catch (err) {
      next = { error: true, text: err.message };
    }
    at.status.set(key, next);
    if (pre !== at) return;
    renderSettings();
    if (!next.error) {
      setTimeout(() => {
        if (at.status.get(key) !== next) return;
        at.status.delete(key);
        if (pre === at) renderSettings();
      }, 2000);
    }
  }

  function play() {
    if (!current) return;
    const game = current;
    closeSheets();
    show('streamView');
    player.start(game);
  }

  /** The open page's connection id, once the event loop has one. */
  async function connectionId() {
    for (let i = 0; i < 100; i++) {
      if (conn && conn.cid) return conn.cid;
      await new Promise(r => setTimeout(r, 100));
    }
    throw new Error("Can't reach the PC");
  }

  /** The picture a stream of `game` starts with: this phone's defaults, or Stream Settings' choices for it. */
  function streamPrefs(game) {
    let p = {};
    try { p = JSON.parse(localStorage.getItem('glm-phone-picture') || '{}') || {}; } catch { p = {}; }
    const out = { quality: p.quality || 'auto', fps: p.fps || 60, priority: p.priority || 'balanced' };
    if (game) { // this phone's Stream Settings for the game, with or without the PC's part
      const g = phoneGamePrefs(game.id);
      for (const k of ['quality', 'fps', 'priority']) if (g[k] !== 'default') out[k] = g[k];
    }
    return out;
  }

  const player = window.PhonePlayer({
    api,
    cid: connectionId,
    // A new connection to the PC (the old one ended): its id comes from the event loop.
    reconnect: async () => { startEvents(); return connectionId(); },
    prefs: streamPrefs,
    savePicture: (p) => localStorage.setItem('glm-phone-picture', JSON.stringify({ quality: p.quality, fps: p.fps, priority: p.priority })),
    onExit: () => {
      show('libraryView');
      loadLibrary().catch(() => {});
    },
  });

  function closeSheets() {
    $('sheet').hidden = true;
    $('menu').hidden = true;
    current = null;
    pre = null;
  }

  function openMenu() {
    $('menuInfo').textContent = `Paired with ${hostName}.`;
    $('menu').hidden = false;
  }

  async function unpair() {
    if (!confirm(`Unpair this phone from ${hostName}? You'll need a new PIN to pair it again.`)) return;
    try {
      await api('POST', '/api/unpair');
    } catch (err) {
      toast(err.message);
      return;
    }
    showPairing();
  }

  // ---------- events (long poll) ----------

  function setConnected(ok) {
    const dot = $('connState');
    dot.classList.toggle('off', !ok);
    dot.title = ok ? 'Connected' : 'Reconnecting…';
  }

  function stopEvents() {
    if (conn) {
      conn.stopped = true;
      if (conn.abort) conn.abort.abort();
    }
    conn = null;
  }

  async function startEvents() {
    stopEvents();
    const me = { cid: null, after: 0, stopped: false, abort: null };
    conn = me;
    let delay = 1000;
    while (!me.stopped) {
      try {
        if (!me.cid) {
          me.cid = (await api('POST', '/api/connect')).cid;
          me.after = 0;
          setConnected(true);
        }
        me.abort = new AbortController();
        const data = await api('GET', `/api/events?cid=${encodeURIComponent(me.cid)}&after=${me.after}`, null, { signal: me.abort.signal });
        delay = 1000;
        setConnected(true);
        for (const ev of data.events || []) {
          me.after = Math.max(me.after, ev.seq);
          onEvent(ev.type, ev.payload);
        }
        if (data.closed) {
          me.cid = null;
          player.lost('Lost the connection to the PC');
        }
      } catch (err) {
        if (me.stopped) return;
        if (err.status === 401) return;
        if (err.status === 410) { me.cid = null; continue; }
        if (err.name === 'AbortError') continue; // restarted on purpose
        setConnected(false);
        await new Promise(r => setTimeout(r, delay));
        delay = Math.min(delay * 2, 10000);
      }
    }
  }

  function onEvent(type, payload) {
    if (type === 'signal' || type === 'stream-ended') {
      player.onEvent(type, payload);
    } else if (type === 'library-changed') {
      clearTimeout(reloadTimer);
      reloadTimer = setTimeout(() => loadLibrary().catch(() => {}), 300);
    } else if (type === 'revoked') {
      toast('This phone was removed on the PC.');
      player.lost('This phone was removed on the PC');
      showPairing();
    }
  }

  // The browser pauses a page in the background: reconnect when it's back.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && conn) {
      if (conn.abort) conn.abort.abort(); // a poll the browser froze: start over right away
      loadLibrary().catch(() => {});
    }
  });

  // ---------- moving around with a controller ----------
  //
  // The d-pad (or left stick) moves between games, Cross opens one and then
  // plays it, Circle goes back. During a stream the player has the controller.

  const nav = window.PadNav();
  let navTimer = null;
  let padFocus = -1;
  let navHinted = false;
  let navStreaming = false; // the stream had the controller at the last poll

  function tiles() {
    return [...document.querySelectorAll('#grid .tile')];
  }

  function focusTile(i) {
    const list = tiles();
    if (!list.length) return;
    padFocus = Math.max(0, Math.min(list.length - 1, i));
    for (const t of list) t.classList.remove('pad-focus');
    const t = list[padFocus];
    t.classList.add('pad-focus');
    t.focus({ preventScroll: true });
    t.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  function columns(list) {
    if (list.length < 2) return 1;
    const top = list[0].offsetTop;
    const i = list.findIndex(t => t.offsetTop !== top);
    return i === -1 ? list.length : i;
  }

  function navPoll() {
    const gp = window.firstPad();
    if (!gp) {
      clearInterval(navTimer);
      navTimer = null;
      return;
    }
    if (document.visibilityState !== 'visible') return;
    if (player.isActive()) {
      navStreaming = true;
      const p = nav.poll(gp);
      if (player.isEnded() && (p.a || p.b)) player.back();
      if (!player.isEnded()) nav.reset(gp); // the stream has the controller
      return;
    }
    if (navStreaming) {
      // Back from a stream: the press that left it (Disconnect, Stop the game) isn't a press here.
      navStreaming = false;
      nav.reset(gp);
      return;
    }
    const p = nav.poll(gp);
    if ($('libraryView').hidden) return;
    if (!$('sheet').hidden) {
      if (p.a && !$('playBtn').disabled) play();
      else if (p.b) closeSheets();
      return;
    }
    if (!$('menu').hidden) {
      if (p.b) closeSheets();
      return;
    }
    const list = tiles();
    if (!list.length) return;
    const moved = p.up || p.down || p.left || p.right;
    if (moved || p.a) {
      if (!navHinted) {
        navHinted = true;
        toast('Controller: the d-pad chooses a game, ✕ opens it, ○ goes back');
      }
      if (padFocus < 0 || padFocus >= list.length) {
        focusTile(0);
        return;
      }
    }
    const cols = columns(list);
    if (p.left) focusTile(padFocus - 1);
    else if (p.right) focusTile(padFocus + 1);
    else if (p.up && padFocus - cols >= 0) focusTile(padFocus - cols);
    else if (p.down) focusTile(Math.min(list.length - 1, padFocus + cols));
    else if (p.a) list[padFocus].click();
  }

  function startNav() {
    if (!navTimer) navTimer = setInterval(navPoll, 16);
  }
  window.addEventListener('gamepadconnected', startNav);
  // Browsers only report a controller after a button press on it while the page is open.
  if (window.firstPad()) startNav();

  // ---------- start ----------

  async function start() {
    show('loading');
    let me;
    try {
      me = await api('GET', '/api/me');
    } catch (err) {
      show('pairView');
      $('pairError').textContent = err.message;
      $('pairError').hidden = false;
      return;
    }
    if (!me.paired) {
      showPairing();
      return;
    }
    show('libraryView');
    $('hostName').textContent = me.hostName;
    try {
      await loadLibrary();
    } catch (err) {
      if (err.status !== 401) toast(err.message, 6000);
      return;
    }
    startEvents();
  }

  $('pairForm').addEventListener('submit', pairSubmit);
  $('search').addEventListener('input', renderGrid);
  $('sort').addEventListener('change', () => {
    localStorage.setItem('glm-phone-sort', $('sort').value);
    renderGrid();
  });
  $('sort').value = localStorage.getItem('glm-phone-sort') || 'recent';
  $('menuBtn').addEventListener('click', openMenu);
  $('playBtn').addEventListener('click', play);
  $('settingsBtn').addEventListener('click', openSettings);
  $('refreshBtn').addEventListener('click', () => { closeSheets(); loadLibrary().catch(err => toast(err.message)); });
  $('unpairBtn').addEventListener('click', unpair);
  for (const el of document.querySelectorAll('[data-close]')) el.addEventListener('click', closeSheets);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSheets(); });

  start();
})();
