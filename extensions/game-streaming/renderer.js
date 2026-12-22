// ===================================
// Game Streaming, page side: the Settings section (hosting, pairing, paired
// PCs) and the "Stream from another PC" browser opened from the toolbar.
// ===================================
(() => {
  const EXT = 'game-streaming';
  const glm = window.glm;
  const { escapeHtml } = glm;
  const call = (channel, ...args) => glm.invoke(EXT, channel, ...args);

  let current = null; // state from main.js
  let settingsEl = null;
  let countdown = null;
  const errorText = err => String((err && err.message) || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

  function apply(next) {
    current = next;
    fillSettings();
    if (browser) browser.stateChanged();
  }

  async function load() {
    try {
      apply(await call('state'));
    } catch (err) {
      console.error(`[ext:${EXT}] Could not load:`, err);
    }
  }

  /** Resolves true if the user clicks okLabel, false if they close the box. */
  function confirmBox(title, text, okLabel) {
    return new Promise((resolve) => {
      let answer = false;
      const box = glm.openOverlay({
        className: 'gs-confirm',
        html: `
          <h2>${escapeHtml(title)}</h2>
          <p class="setting-hint">${escapeHtml(text)}</p>
          <div class="backup-row">
            <button type="button" class="primary-btn" data-ok>${escapeHtml(okLabel)}</button>
            <button type="button" class="action-btn secondary small" data-cancel>Cancel</button>
          </div>`,
        onClose: () => resolve(answer),
      });
      box.body.querySelector('[data-ok]').addEventListener('click', () => { answer = true; box.close(); });
      box.body.querySelector('[data-cancel]').addEventListener('click', () => box.close());
      box.body.querySelector('[data-cancel]').focus();
    });
  }

  function ago(ms) {
    if (!ms) return 'never';
    const s = Math.round((Date.now() - ms) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    return new Date(ms).toLocaleDateString();
  }

  // ===================================
  // Settings
  // ===================================

  function renderSettings(el) {
    settingsEl = el;
    el.innerHTML = `
      <details class="setting-fold" open>
        <summary>Host: let paired PCs play games from this PC</summary>
        <label class="toggle-row">
          <input type="checkbox" id="gsHosting">
          <span>Allow streaming from this PC</span>
        </label>
        <p class="setting-hint" id="gsHostStatus"></p>
        <div id="gsStreaming"></div>
        <div id="gsClosing"></div>
        <div id="gsPairing" class="gs-pairing"></div>
        <div id="gsClients"></div>
      </details>
      <details class="setting-fold">
        <summary>Host options</summary>
        <div class="gs-fields">
          <label class="gs-field">
            <span>PC name</span>
            <input type="text" id="gsName" maxlength="64" spellcheck="false">
          </label>
          <label class="gs-field gs-field-port">
            <span>Port</span>
            <input type="number" id="gsPort" min="1024" max="65535">
          </label>
        </div>
        <label class="toggle-row">
          <input type="checkbox" id="gsOutside">
          <span>Accept connections from outside my network</span>
        </label>
        <p class="setting-hint" id="gsOutsideHint"></p>
        <label class="toggle-row">
          <input type="checkbox" id="gsInput">
          <span>Let the other PC use this PC's keyboard, mouse and controllers</span>
        </label>
        <label class="toggle-row">
          <input type="checkbox" id="gsCloseUnwatched">
          <span>Close a streamed game when no one has watched it for 10 minutes</span>
        </label>
        <p class="setting-hint">Counts from when the other PC stops watching or loses the connection. A game is never closed while someone uses this PC's own keyboard or mouse.</p>
        <div id="gsWake"></div>
      </details>
      <details class="setting-fold">
        <summary>Client: play games from another PC</summary>
        <p class="setting-hint">Click <strong>📡</strong> at the top of the library to find PCs on your network, pair with one and browse its games.</p>
        <div class="gs-fields">
          <label class="gs-field">
            <span>Stream quality</span>
            <select id="gsQuality">
              <option value="auto">Automatic: as sharp as the connection allows, without adding delay</option>
              <option value="high">High: 1080p, 60 fps, up to 20 Mbit/s</option>
              <option value="medium">Medium: 720p, 60 fps, up to 6.5 Mbit/s</option>
              <option value="low">Low: 540p, 60 fps, up to 2.8 Mbit/s</option>
            </select>
          </label>
          <label class="gs-field">
            <span>Frame rate</span>
            <select id="gsFps">
              <option value="30">Up to 30 fps</option>
              <option value="60">Up to 60 fps</option>
              <option value="120">Up to 120 fps (when the other PC's display runs at 120 Hz or more)</option>
            </select>
          </label>
          <label class="gs-field">
            <span>Automatic aims for</span>
            <select id="gsPriority">
              <option value="latency">Fast: the least delay, the picture gets softer sooner</option>
              <option value="balanced">Balanced</option>
              <option value="quality">Sharp: a sharper picture, allows a little more delay</option>
            </select>
          </label>
        </div>
        <p class="setting-hint">For new streams. During one, the menu in its window (Ctrl+Alt+Shift+O, or hold Back + Start on a controller) changes these for that stream and can save them here.</p>
        <div id="gsHosts"></div>
      </details>`;

    el.querySelector('#gsHosting').addEventListener('change', e => save({ hosting: e.target.checked }));
    el.querySelector('#gsOutside').addEventListener('change', async (e) => {
      const box = e.target;
      if (!box.checked) {
        save({ allowOutside: false });
        return;
      }
      box.checked = false; // until confirmed
      const ok = await confirmBox('Accept connections from outside your network?',
        'Only PCs you paired can connect, but this PC will answer anyone who can reach its port. Leave this off unless you use a VPN such as Tailscale or have set up port forwarding yourself.',
        'Accept outside connections');
      if (ok) save({ allowOutside: true });
    });
    el.querySelector('#gsInput').addEventListener('change', e => save({ allowInput: e.target.checked }));
    el.querySelector('#gsCloseUnwatched').addEventListener('change', e => save({ closeUnwatched: e.target.checked }));
    el.querySelector('#gsQuality').addEventListener('change', e => save({ quality: e.target.value }));
    el.querySelector('#gsFps').addEventListener('change', e => save({ fps: Number(e.target.value) }));
    el.querySelector('#gsPriority').addEventListener('change', e => save({ priority: e.target.value }));
    el.querySelector('#gsName').addEventListener('change', e => save({ name: e.target.value }));
    el.querySelector('#gsPort').addEventListener('change', e => save({ port: Number(e.target.value) }));
    el.addEventListener('click', onSettingsClick);
    fillSettings();
    checkWake();
  }

  // Can this PC be woken by the PCs paired to it? Asked once per Settings visit (it runs powercfg).
  async function checkWake() {
    const box = settingsEl && settingsEl.querySelector('#gsWake');
    if (!box) return;
    box.innerHTML = '<div class="gs-subheading">Waking this PC from sleep</div><p class="setting-hint">Checking…</p>';
    let check;
    try {
      check = await call('wake-check');
    } catch (err) {
      box.innerHTML = `<div class="gs-subheading">Waking this PC from sleep</div><p class="setting-hint error">${escapeHtml(errorText(err))}</p>`;
      return;
    }
    box.innerHTML = wakeCheckHtml(check);
  }

  async function save(patch) {
    try {
      apply(await call('set-settings', patch));
    } catch (err) {
      glm.notify(errorText(err), 'error');
      load();
    }
  }

  async function onSettingsClick(e) {
    const btn = e.target.closest('button[data-gs]');
    if (!btn) return;
    const action = btn.dataset.gs;
    try {
      if (action === 'pair-start') {
        await call('start-pairing');
        await load();
      } else if (action === 'pair-cancel') {
        await call('cancel-pairing');
        await load();
      } else if (action === 'revoke') {
        const name = btn.dataset.name;
        if (!await confirmBox(`Remove ${name}?`, `It won't be able to connect to this PC until it is paired again.`, 'Remove')) return;
        apply(await call('revoke-client', btn.dataset.id));
      } else if (action === 'stop-stream') {
        apply(await call('stop-hosting-stream'));
      } else if (action === 'keep-running') {
        apply(await call('keep-running', btn.dataset.id));
      } else if (action === 'forget') {
        const name = btn.dataset.name;
        if (!await confirmBox(`Forget ${name}?`, `To play its games again you'll need to pair with it again.`, 'Forget')) return;
        apply(await call('forget-host', btn.dataset.id));
      }
    } catch (err) {
      glm.notify(errorText(err), 'error');
    }
  }

  function setValue(input, value) {
    if (document.activeElement !== input) input.value = value;
  }

  function fillSettings() {
    if (!settingsEl || !current) return;
    const el = settingsEl;
    const { settings, hosting } = current;
    el.querySelector('#gsHosting').checked = settings.hosting;
    el.querySelector('#gsOutside').checked = settings.allowOutside;
    el.querySelector('#gsInput').checked = settings.allowInput;
    el.querySelector('#gsCloseUnwatched').checked = settings.closeUnwatched;
    el.querySelector('#gsQuality').value = settings.quality;
    el.querySelector('#gsFps').value = String(settings.fps || 60);
    el.querySelector('#gsPriority').value = settings.priority || 'balanced';
    setValue(el.querySelector('#gsName'), settings.name);
    el.querySelector('#gsName').placeholder = current.defaultName;
    setValue(el.querySelector('#gsPort'), String(settings.port));

    const status = el.querySelector('#gsHostStatus');
    status.classList.toggle('error', Boolean(hosting.error));
    status.classList.toggle('ok', hosting.listening);
    if (hosting.error) {
      status.textContent = hosting.error;
    } else if (hosting.listening) {
      const where = hosting.addresses.length ? hosting.addresses.map(a => `${a}:${hosting.port}`).join(', ') : `port ${hosting.port}`;
      status.textContent = `Hosting as "${current.name}" on ${where}. If Windows asks whether to allow Game Library Manager on private networks, allow it.`;
    } else {
      status.textContent = 'Off. Nothing on this PC is listening.';
      status.classList.remove('ok');
    }
    el.querySelector('#gsOutsideHint').textContent = settings.allowOutside
      ? 'On: paired PCs can connect from any address that reaches this PC. Nothing is opened on your router by this app.'
      : 'Off: only PCs on your home network can connect. Nothing is opened on your router.';

    // Pairing
    const streamingEl = el.querySelector('#gsStreaming');
    streamingEl.innerHTML = current.streaming ? `
      <div class="gs-row gs-streaming">
        <span class="gs-row-main">
          <span class="gs-row-name"><span class="gs-dot"></span>Streaming ${escapeHtml(current.streaming.title)} to ${escapeHtml(current.streaming.to)}</span>
          <span class="gs-row-meta">${current.streaming.state === 'connected' ? `Since ${escapeHtml(new Date(current.streaming.since).toLocaleTimeString())}` : 'Connecting…'}</span>
        </span>
        <button type="button" class="action-btn secondary small" data-gs="stop-stream">Stop</button>
      </div>` : '';
    el.querySelector('#gsClosing').innerHTML = (current.closing || []).map(c => `
      <div class="gs-row">
        <span class="gs-row-main">
          <span class="gs-row-name">${escapeHtml(c.title)} is no longer watched</span>
          <span class="gs-row-meta">It will be closed at ${escapeHtml(new Date(c.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }))} unless it's streamed again</span>
        </span>
        <button type="button" class="action-btn secondary small" data-gs="keep-running" data-id="${escapeHtml(c.gameId)}">Keep it running</button>
      </div>`).join('');

    const pairingEl = el.querySelector('#gsPairing');
    clearInterval(countdown);
    countdown = null;
    if (current.pairing) {
      const pin = current.pairing.pin;
      pairingEl.innerHTML = `
        <p class="setting-hint">On the other PC, click <strong>📡</strong> in the library, choose "${escapeHtml(current.name)}" and enter this PIN:</p>
        <div class="gs-pin" aria-label="PIN">${escapeHtml(pin.slice(0, 3))} ${escapeHtml(pin.slice(3))}</div>
        <p class="setting-hint" id="gsPinTimer"></p>
        <div class="backup-row"><button type="button" class="action-btn secondary small" data-gs="pair-cancel">Cancel</button></div>`;
      const tick = () => {
        const left = Math.max(0, Math.round((current.pairing ? current.pairing.expiresAt - Date.now() : 0) / 1000));
        const timer = pairingEl.querySelector('#gsPinTimer');
        if (timer) timer.textContent = `Works once, for ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} more.`;
        if (left <= 0) load();
      };
      tick();
      countdown = setInterval(tick, 1000);
    } else {
      pairingEl.innerHTML = `
        <div class="backup-row">
          <button type="button" class="action-btn secondary small" data-gs="pair-start"${hosting.listening ? '' : ' disabled'}>Pair a device…</button>
        </div>`;
    }

    // Paired clients
    const clientsEl = el.querySelector('#gsClients');
    clientsEl.innerHTML = current.clients.length ? `
      <div class="gs-subheading">PCs that can play from this one</div>
      ${current.clients.map(c => `
        <div class="gs-row">
          <span class="gs-row-main">
            <span class="gs-row-name">${escapeHtml(c.name)}</span>
            <span class="gs-row-meta">${c.connected ? '<span class="gs-dot"></span>Connected' : `Last seen ${escapeHtml(ago(c.lastSeen))}`}</span>
          </span>
          <button type="button" class="action-btn secondary small" data-gs="revoke" data-id="${escapeHtml(c.deviceId)}" data-name="${escapeHtml(c.name)}">Remove</button>
        </div>`).join('')}` : '';

    // Paired hosts
    const hostsEl = el.querySelector('#gsHosts');
    hostsEl.innerHTML = current.hosts.length ? `
      <div class="gs-subheading">PCs this one can play from</div>
      ${current.hosts.map(h => `
        <div class="gs-row">
          <span class="gs-row-main">
            <span class="gs-row-name">${escapeHtml(h.name)}</span>
            <span class="gs-row-meta">${escapeHtml(h.address)}:${h.port}${h.usable ? '' : ' · pairing unreadable, pair again'}</span>
          </span>
          <button type="button" class="action-btn secondary small" data-gs="forget" data-id="${escapeHtml(h.deviceId)}" data-name="${escapeHtml(h.name)}">Forget</button>
        </div>`).join('')}` : '';
  }

  function wakeCheckHtml(check) {
    const lines = [];
    if (check.canWake) {
      lines.push('<p class="setting-hint ok">Paired PCs on your home network can wake this PC from sleep (not when it is shut down) and start a game.</p>');
    } else {
      lines.push('<p class="setting-hint">Paired PCs can&rsquo;t wake this PC from sleep yet:</p>');
      lines.push(`<ul class="gs-wake-list">${check.problems.map(p => `<li>${escapeHtml(p)}</li>`).join('')}</ul>`);
    }
    if (check.signInOnWake) {
      lines.push('<p class="setting-hint">Windows asks for sign-in when this PC wakes, and nothing can be streamed behind the sign-in screen. To play right after waking it, set Settings → Accounts → Sign-in options → "If you&rsquo;ve been away, when should Windows require you to sign in again?" to Never. Anyone at this PC then gets in without signing in after sleep.</p>');
    }
    return `<div class="gs-subheading">Waking this PC from sleep</div>${lines.join('')}`;
  }

  // ===================================
  // Remote library browser
  // ===================================

  let browser = null;

  function formatPlaytime(ms) {
    if (!ms) return 'Not played';
    const minutes = Math.round(ms / 60000);
    return minutes < 60 ? `${minutes} min played` : `${(minutes / 60).toFixed(minutes < 600 ? 1 : 0)} h played`;
  }

  function formatSize(bytes) {
    if (typeof bytes !== 'number') return '';
    return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
  }

  function isImageUrl(value) {
    return typeof value === 'string' && /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(value);
  }

  function openBrowser() {
    if (browser) return;
    const overlay = glm.openOverlay({
      className: 'gs-browser',
      html: '<div class="gs-browser-body"></div>',
      onClose: () => {
        if (browser) browser.dispose();
        browser = null;
        call('disconnect').catch(() => {});
      },
    });
    const root = overlay.body.querySelector('.gs-browser-body');
    const covers = new Map(); // `${hostId}|${gameId}` -> data URL | null
    const queue = [];
    let loadingCovers = 0;
    let observer = null;
    let view = { name: 'hosts' };
    let found = null; // discovered hosts, or null while searching
    let searching = false;
    let pairFor = null; // deviceId (or 'manual') whose PIN form is open
    let busy = false;
    let message = null; // { text, error }
    let unsubs = [];

    // ---------- hosts view ----------

    async function search() {
      searching = true;
      render();
      try {
        found = await call('discover');
      } catch (err) {
        found = [];
        message = { text: errorText(err), error: true };
      }
      searching = false;
      render();
    }

    function hostRow(h, paired) {
      const id = h.deviceId;
      const pinForm = pairFor === id ? `
        <form class="gs-pin-form" data-pair="${escapeHtml(id)}" data-address="${escapeHtml(`${h.address}:${h.port}`)}">
          <input type="text" name="pin" inputmode="numeric" maxlength="7" placeholder="6-digit PIN" autocomplete="off" aria-label="PIN shown on ${escapeHtml(h.name)}">
          <button type="submit" class="primary-btn"${busy ? ' disabled' : ''}>Pair</button>
          <button type="button" class="action-btn secondary small" data-gs-act="pair-cancel">Cancel</button>
        </form>
        <p class="setting-hint">On ${escapeHtml(h.name)}, open Settings → Extensions → Game Streaming and click "Pair a device" to see the PIN.</p>` : '';
      return `
        <div class="gs-host">
          <div class="gs-host-line">
            <span class="gs-row-main">
              <span class="gs-row-name">${escapeHtml(h.name)}</span>
              <span class="gs-row-meta">${escapeHtml(h.address)}:${h.port}${paired && h.connected ? ' · <span class="gs-dot"></span>connected' : ''}</span>
            </span>
            ${paired
              ? `<button type="button" class="primary-btn" data-gs-act="open" data-id="${escapeHtml(id)}">Browse games</button>`
              : `<button type="button" class="action-btn secondary small" data-gs-act="pair" data-id="${escapeHtml(id)}">Pair…</button>`}
          </div>
          ${pinForm}
        </div>`;
    }

    function renderHosts() {
      const paired = current ? current.hosts : [];
      const pairedIds = new Set(paired.map(h => h.deviceId));
      const others = (found || []).filter(h => !pairedIds.has(h.deviceId));
      root.innerHTML = `
        <h2>Play games from another PC</h2>
        ${message ? `<p class="setting-hint ${message.error ? 'error' : 'ok'}">${escapeHtml(message.text)}</p>` : ''}
        <div class="gs-subheading">Paired PCs</div>
        ${paired.length ? paired.map(h => hostRow(h, true)).join('') : '<p class="setting-hint">None yet. Pair with a PC below.</p>'}
        <div class="gs-subheading gs-subheading-row">
          <span>On your network</span>
          <button type="button" class="link-btn" data-gs-act="search"${searching ? ' disabled' : ''}>${searching ? 'Searching…' : 'Search again'}</button>
        </div>
        ${found === null ? '<p class="setting-hint">Searching…</p>'
          : others.length ? others.map(h => hostRow(h, false)).join('')
            : `<p class="setting-hint">${found.length ? 'No other PCs.' : 'No PCs found. On the other PC, turn on "Allow streaming from this PC" in Settings → Extensions → Game Streaming, or add it by address.'}</p>`}
        <div class="gs-subheading">Add by address</div>
        <form class="gs-pin-form" data-pair="manual">
          <input type="text" name="address" placeholder="192.168.1.20 or 192.168.1.20:47700" spellcheck="false" aria-label="Address of the other PC">
          <input type="text" name="pin" inputmode="numeric" maxlength="7" placeholder="PIN" autocomplete="off" aria-label="PIN" class="gs-pin-input">
          <button type="submit" class="primary-btn"${busy ? ' disabled' : ''}>Pair</button>
        </form>`;
      const pinInput = root.querySelector(`form[data-pair="${CSS.escape(pairFor || '')}"] input[name="pin"]`);
      if (pinInput && pairFor !== 'manual') pinInput.focus();
    }

    async function submitPair(form) {
      const address = form.dataset.pair === 'manual' ? form.elements.address.value : form.dataset.address;
      const pin = form.elements.pin.value.replace(/\s/g, '');
      busy = true;
      message = { text: 'Pairing…', error: false };
      render();
      try {
        const result = await call('pair', address, pin);
        message = null;
        pairFor = null;
        busy = false;
        await load();
        glm.notify(`Paired with ${result.name}`, 'success');
        openLibrary(result.hostId);
        return;
      } catch (err) {
        message = { text: errorText(err), error: true };
      }
      busy = false;
      render();
    }

    // ---------- library view ----------

    async function openLibrary(hostId) {
      const host = current && current.hosts.find(h => h.deviceId === hostId);
      view = { name: 'library', hostId, hostName: host ? host.name : 'PC', games: null, error: null, filter: '', selected: null };
      render();
      try {
        const lib = await call('library', hostId);
        if (view.hostId !== hostId) return;
        view.hostName = lib.hostName || view.hostName;
        view.games = (lib.games || []).slice().sort((a, b) => a.name.localeCompare(b.name));
        load();
      } catch (err) {
        if (view.hostId !== hostId) return;
        view.error = errorText(err);
      }
      render();
    }

    function coverKey(gameId) {
      return `${view.hostId}|${gameId}`;
    }

    function coverHtml(game, cls) {
      const url = covers.get(coverKey(game.id));
      if (isImageUrl(url)) return `<img class="${cls}" src="${url}" alt="">`;
      return `<span class="${cls} gs-cover-empty">${escapeHtml(game.name.slice(0, 1).toUpperCase())}</span>`;
    }

    function visibleGames() {
      const q = view.filter.trim().toLowerCase();
      return q ? view.games.filter(g => g.name.toLowerCase().includes(q)) : view.games;
    }

    function renderLibrary() {
      const header = `
        <div class="gs-lib-head">
          <button type="button" class="action-btn secondary small" data-gs-act="back">← PCs</button>
          <h2>${escapeHtml(view.hostName)}</h2>
          ${view.games ? `<input type="search" class="gs-search" placeholder="Search ${view.games.length} games" value="${escapeHtml(view.filter)}" aria-label="Search">` : ''}
        </div>`;
      const host = current && current.hosts.find(h => h.deviceId === view.hostId);
      if (view.waking) {
        root.innerHTML = `${header}<p class="setting-hint">Waking ${escapeHtml(view.hostName)}… This can take a minute.</p>`;
        return;
      }
      if (view.error) {
        const canWake = Boolean(host && host.canWake);
        root.innerHTML = `${header}<p class="setting-hint error">${escapeHtml(view.error)}</p>
          ${canWake ? `<p class="setting-hint">If ${escapeHtml(view.hostName)} is asleep, wake it from here.</p>` : ''}
          <div class="backup-row">
            ${canWake ? `<button type="button" class="primary-btn" data-gs-act="wake">Wake ${escapeHtml(view.hostName)}</button>` : ''}
            <button type="button" class="action-btn secondary small" data-gs-act="retry">Try again</button>
          </div>`;
        return;
      }
      if (!view.games) {
        root.innerHTML = `${header}<p class="setting-hint">Connecting to ${escapeHtml(view.hostName)}…</p>`;
        return;
      }
      root.innerHTML = `${header}
        ${view.notice ? `<p class="setting-hint">${escapeHtml(view.notice)}</p>` : ''}
        <div class="gs-playing"></div>
        <div class="gs-lib">
          <div class="gs-grid" role="list"></div>
          <aside class="gs-detail"></aside>
        </div>`;
      renderPlaying();
      renderGrid();
      renderDetail();
    }

    /**
     * "Playing on <host>": games the host's app launched that are running there
     * now (the host lists only those). Resume streams one without starting it again.
     */
    function renderPlaying() {
      const box = root.querySelector('.gs-playing');
      if (!box) return;
      const playing = view.games.filter(g => g.playing);
      box.innerHTML = playing.length ? `
        <div class="gs-subheading">Playing on ${escapeHtml(view.hostName)}</div>
        ${playing.map(g => `
          <div class="gs-row gs-streaming">
            <span class="gs-row-main">
              <span class="gs-row-name"><span class="gs-dot"></span>${escapeHtml(g.name)}</span>
              <span class="gs-row-meta">Running on ${escapeHtml(view.hostName)} now</span>
            </span>
            <span class="gs-row-actions">
              <button type="button" class="action-btn secondary small" data-gs-act="settings" data-id="${escapeHtml(g.id)}" title="Settings for ${escapeHtml(g.name)} on ${escapeHtml(view.hostName)}, without starting it">⚙ Settings</button>
              <button type="button" class="primary-btn" data-gs-act="resume" data-id="${escapeHtml(g.id)}">▶ Resume</button>
            </span>
          </div>`).join('')}` : '';
    }

    function renderGrid() {
      const grid = root.querySelector('.gs-grid');
      if (!grid) return;
      const games = visibleGames();
      grid.innerHTML = games.length ? games.map(g => `
        <button type="button" class="gs-tile${view.selected === g.id ? ' selected' : ''}" role="listitem" data-game="${escapeHtml(g.id)}" title="${escapeHtml(g.name)}">
          ${coverHtml(g, 'gs-tile-cover')}
          ${g.playing ? '<span class="gs-tile-badge">Playing</span>' : ''}
          <span class="gs-tile-name">${escapeHtml(g.name)}</span>
        </button>`).join('')
        : `<p class="setting-hint">${view.games.length ? 'No games match.' : `${escapeHtml(view.hostName)} has no games to show.`}</p>`;
      watchCovers(grid);
    }

    function renderDetail() {
      const aside = root.querySelector('.gs-detail');
      if (!aside) return;
      const game = view.games.find(g => g.id === view.selected);
      if (!game) {
        aside.innerHTML = '<p class="setting-hint">Pick a game to see it here.</p>';
        return;
      }
      const facts = [
        formatPlaytime(game.playtimeMs),
        game.lastPlayed ? `Last played ${new Date(game.lastPlayed).toLocaleDateString()}` : '',
        formatSize(game.folderSize),
        game.source === 'steam' ? 'Steam' : '',
      ].filter(Boolean);
      aside.innerHTML = `
        ${coverHtml(game, 'gs-detail-cover')}
        <h3>${game.favorite ? '<span title="Favorite">★</span> ' : ''}${escapeHtml(game.name)}</h3>
        ${game.genres.length ? `<p class="gs-genres">${game.genres.map(escapeHtml).join(' · ')}</p>` : ''}
        <p class="setting-hint">${facts.map(escapeHtml).join('<br>')}</p>
        ${game.playing
          ? `<button type="button" class="primary-btn gs-stream-btn" data-gs-act="stream">▶ Resume</button>
        <button type="button" class="action-btn secondary small gs-settings-btn" data-gs-act="settings" data-id="${escapeHtml(game.id)}" title="See and change its settings without starting it">⚙ Settings</button>
        <p class="setting-hint">Running on ${escapeHtml(view.hostName)} now: shows it here in its own window without starting it again.</p>`
          : `<button type="button" class="primary-btn gs-stream-btn" data-gs-act="stream"${game.launchable ? '' : ' disabled title="No program to start was found for this game"'}>▶ Stream</button>
        <button type="button" class="action-btn secondary small gs-settings-btn" data-gs-act="settings" data-id="${escapeHtml(game.id)}" title="See and change its settings without starting it">⚙ Settings</button>
        <p class="setting-hint">Starts it on ${escapeHtml(view.hostName)} and shows it here in its own window.</p>`}`;
      if (!covers.has(coverKey(game.id))) queueCover(game.id);
    }

    function watchCovers(grid) {
      if (observer) observer.disconnect();
      observer = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          observer.unobserve(entry.target);
          queueCover(entry.target.dataset.game);
        }
      }, { root: grid, rootMargin: '200px' });
      for (const tile of grid.querySelectorAll('.gs-tile')) {
        if (!covers.has(coverKey(tile.dataset.game))) observer.observe(tile);
      }
    }

    function queueCover(gameId) {
      const key = coverKey(gameId);
      if (covers.has(key) || queue.some(q => q.key === key)) return;
      queue.push({ key, hostId: view.hostId, gameId });
      pumpCovers();
    }

    function pumpCovers() {
      while (loadingCovers < 4 && queue.length) {
        const job = queue.shift();
        loadingCovers += 1;
        call('image', job.hostId, job.gameId, 'cover')
          .then(url => covers.set(job.key, isImageUrl(url) ? url : null))
          .catch(() => covers.set(job.key, null))
          .finally(() => {
            loadingCovers -= 1;
            if (!browser) return;
            if ((view.name === 'library' || view.name === 'prelaunch') && view.hostId === job.hostId) showCover(job.gameId);
            pumpCovers();
          });
      }
    }

    function showCover(gameId) {
      const games = view.name === 'prelaunch' ? view.back.games : view.games;
      const game = games && games.find(g => g.id === gameId);
      if (!game) return;
      const tile = root.querySelector(`.gs-tile[data-game="${CSS.escape(gameId)}"] .gs-tile-cover`);
      if (tile) tile.outerHTML = coverHtml(game, 'gs-tile-cover');
      if (view.selected === gameId || (view.name === 'prelaunch' && view.game.id === gameId)) {
        const big = root.querySelector('.gs-detail-cover');
        if (big) big.outerHTML = coverHtml(game, 'gs-detail-cover');
      }
    }

    // ---------- pre-launch panel ----------
    //
    // Before a game streams: its settings on the host (the groups its extensions
    // declared, one request: 'game-settings'), Stream Settings first, then the
    // others by order, each collapsible; then Play / Resume. Every change is saved
    // at once (on the host, checked there; this PC's own stream choices here).
    // Shown here in the app, never in the stream window.

    const STREAM_GROUP = 'stream-settings/stream'; // this panel's section key
    // The host's Stream Settings group: part of Game Streaming or Phone Streaming there (older hosts: its own extension).
    const HOST_STREAM_GROUPS = ['game-streaming/stream', 'phone-streaming/stream', 'stream-settings/stream'];
    const CLIENT_GROUP = '@this-pc';
    const openSections = new Set([STREAM_GROUP]);
    let statusTimers = [];

    async function openPrelaunch(gameId) {
      const back = view.name === 'library' ? view : null;
      const game = back && back.games && back.games.find(g => g.id === gameId);
      if (!game) return;
      const { hostId } = back;
      view = { name: 'prelaunch', hostId, hostName: back.hostName, game, back, groups: null, client: null, error: null, older: false, status: new Map() };
      render();
      const [remote, local] = await Promise.allSettled([call('game-settings', hostId, gameId), call('stream-prefs', hostId, gameId)]);
      if (view.name !== 'prelaunch' || view.game.id !== gameId || view.hostId !== hostId) return;
      if (remote.status === 'fulfilled') {
        view.groups = (remote.value && Array.isArray(remote.value.groups)) ? remote.value.groups : [];
      } else if (/Unknown request/.test(errorText(remote.reason))) {
        view.groups = [];
        view.older = true;
      } else {
        view.groups = [];
        view.error = errorText(remote.reason);
      }
      view.client = local.status === 'fulfilled' ? local.value : null;
      render();
    }

    /** Sections in the order shown: [{ key, title, sub, parts: [{ group, label?, fields, values }], error }]. */
    function prelaunchSections() {
      const groups = view.groups || [];
      const stream = groups.find(g => HOST_STREAM_GROUPS.includes(g.group));
      // Stream Settings always comes first: this PC's own choices need nothing from the host;
      // the host's part (input, controller type, full screen key) comes from its Game Streaming.
      const host = escapeHtml(view.hostName);
      const hostPart = stream ? { ...stream, label: `On ${view.hostName}` }
        : { group: null, label: `On ${view.hostName}`, fields: [], hint: view.older
          ? `${host} has an older version of Game Library Manager, so its controller and input options can't be set from here. Update the app there.`
          : view.error ? `Couldn't load ${host}'s options.`
            : `Update Game Library Manager on ${host} for controller and input options.` };
      const parts = [hostPart];
      if (view.client) parts.push({ group: CLIENT_GROUP, label: 'On this PC', fields: view.client.fields, values: view.client.values });
      const sections = [{ key: STREAM_GROUP, title: 'Stream Settings', sub: '', parts, error: stream && stream.error ? stream.error : null }];
      for (const g of groups) {
        if (g === stream) continue;
        sections.push({ key: g.group, title: g.title, sub: g.extensionName && g.extensionName !== g.title ? g.extensionName : '', parts: [g], error: g.error || null });
      }
      return sections;
    }

    function findPart(groupKey) {
      if (groupKey === CLIENT_GROUP) return view.client ? { group: CLIENT_GROUP, ...view.client } : null;
      return (view.groups || []).find(g => g.group === groupKey) || null;
    }

    function fieldRowHtml(part, f) {
      const value = part.values ? part.values[f.key] : null;
      const st = view.status.get(`${part.group}|${f.key}`);
      const attrs = `data-pre-group="${escapeHtml(part.group)}" data-pre-key="${escapeHtml(f.key)}"${st && st.saving ? ' disabled' : ''}`;
      const status = st ? `<span class="gs-pre-status${st.error ? ' error' : ''}" role="status">${escapeHtml(st.text)}</span>` : '';
      const help = f.help ? `<span class="gs-pre-help">${escapeHtml(f.help)}</span>` : '';
      let control;
      if (f.type === 'boolean') {
        control = `<input type="checkbox" ${attrs}${value === true ? ' checked' : ''}>`;
        return `<div class="gs-pre-row" data-row="${escapeHtml(`${part.group}|${f.key}`)}">
          <label class="gs-pre-bool">${control}<span class="gs-pre-label">${escapeHtml(f.label)}</span>${status}</label>${help}</div>`;
      }
      if (f.type === 'enum') {
        control = `<select ${attrs}>${value === null || value === undefined ? '<option value="" selected disabled>—</option>' : ''}${f.options.map((o, i) => `<option value="${i}"${o.value === value ? ' selected' : ''}>${escapeHtml(o.label)}</option>`).join('')}</select>`;
      } else {
        control = `<span class="gs-pre-number"><input type="number" ${attrs} min="${f.min}" max="${f.max}" step="${f.step === undefined ? 'any' : f.step}" value="${typeof value === 'number' ? value : ''}">${f.unit ? `<span>${escapeHtml(f.unit)}</span>` : ''}</span>`;
      }
      return `<div class="gs-pre-row" data-row="${escapeHtml(`${part.group}|${f.key}`)}">
        <label class="gs-pre-field"><span class="gs-pre-label">${escapeHtml(f.label)}</span>${control}${status}</label>${help}</div>`;
    }

    function partHtml(part) {
      return `${part.label ? `<div class="gs-pre-part">${escapeHtml(part.label)}</div>` : ''}${part.hint ? `<p class="setting-hint gs-pre-hint">${part.hint}</p>` : ''}${(part.fields || []).map(f => fieldRowHtml(part, f)).join('')}`;
    }

    function renderPrelaunch() {
      const { game } = view;
      const loading = view.groups === null;
      const canPlay = game.playing || game.launchable;
      const sections = loading ? [] : prelaunchSections();
      root.innerHTML = `
        <div class="gs-lib-head">
          <button type="button" class="action-btn secondary small" data-gs-act="pre-back">← Library</button>
          <h2>${escapeHtml(game.name)}</h2>
        </div>
        <div class="gs-pre">
          <div class="gs-pre-side">
            ${coverHtml(game, 'gs-detail-cover')}
            <button type="button" class="primary-btn gs-stream-btn gs-pre-play" data-gs-act="play"${!canPlay || loading ? ' disabled' : ''}>▶ ${game.playing ? 'Resume' : 'Play'}</button>
            <p class="setting-hint">${loading ? `Loading its settings from ${escapeHtml(view.hostName)}…`
              : game.playing ? `Running on ${escapeHtml(view.hostName)} now: shows it here without starting it again.`
                : canPlay ? `Starts it on ${escapeHtml(view.hostName)} and shows it here in its own window.` : 'No program to start was found for this game.'}</p>
          </div>
          <div class="gs-pre-sections">
            ${view.error ? `<p class="setting-hint error">Could not load the game's settings: ${escapeHtml(view.error)}</p>` : ''}
            ${!loading ? '<p class="setting-hint">Changes are saved right away.</p>' : ''}
            ${sections.map(s => `
              <details class="gs-pre-section" data-section="${escapeHtml(s.key)}"${openSections.has(s.key) ? ' open' : ''}>
                <summary><span class="gs-pre-title">${escapeHtml(s.title)}</span>${s.sub ? `<span class="gs-pre-sub">${escapeHtml(s.sub)}</span>` : ''}</summary>
                <div class="gs-pre-body">
                  ${s.error ? `<p class="setting-hint error">${escapeHtml(s.error)}</p>` : ''}
                  ${s.parts.map(partHtml).join('')}
                </div>
              </details>`).join('')}
          </div>
        </div>`;
      if (!covers.has(coverKey(game.id))) queueCover(game.id);
    }

    /** Re-draw one group's rows in place (keeps the rest, and what's open, as it is). */
    function updatePart(part) {
      for (const f of part.fields || []) {
        const row = [...root.querySelectorAll('.gs-pre-row')].find(r => r.dataset.row === `${part.group}|${f.key}`);
        if (row) row.outerHTML = fieldRowHtml(part, f);
      }
    }

    async function saveField(el) {
      if (view.name !== 'prelaunch') return;
      const groupKey = el.dataset.preGroup;
      const key = el.dataset.preKey;
      const part = findPart(groupKey);
      const field = part && part.fields.find(f => f.key === key);
      if (!field) return;
      const statusKey = `${groupKey}|${key}`;
      let value;
      if (field.type === 'boolean') value = el.checked;
      else if (field.type === 'enum') value = field.options[Number(el.value)] ? field.options[Number(el.value)].value : undefined;
      else value = el.value.trim() === '' ? NaN : Number(el.value);
      if (value === undefined || (field.type === 'number' && !Number.isFinite(value))) {
        view.status.set(statusKey, { error: true, text: 'Enter a number' });
        updatePart(part);
        return;
      }
      const at = view;
      at.status.set(statusKey, { saving: true, text: 'Saving…' });
      updatePart(part);
      let next = { error: true, text: 'Not saved' };
      try {
        if (groupKey === CLIENT_GROUP) {
          at.client.values = await call('set-stream-prefs', at.hostId, at.game.id, { [key]: value });
          next = { text: 'Saved' };
        } else {
          const result = await call('game-settings-set', at.hostId, at.game.id, groupKey, { [key]: value });
          const group = (at.groups || []).find(g => g.group === groupKey);
          if (group && result && result.values) group.values = result.values;
          next = result && result.error ? { error: true, text: result.error } : { text: 'Saved' };
        }
      } catch (err) {
        next = { error: true, text: errorText(err) };
      }
      at.status.set(statusKey, next);
      if (view !== at) return;
      updatePart(findPart(groupKey));
      if (!next.error) {
        statusTimers.push(setTimeout(() => {
          if (at.status.get(statusKey) !== next) return;
          at.status.delete(statusKey);
          if (view === at) updatePart(findPart(groupKey));
        }, 2000));
      }
    }

    function playFromPrelaunch() {
      const { hostId, game } = view;
      const streamSettings = true; // this PC's Stream Settings for the game apply with or without the host's part
      view = view.back;
      render();
      watch(hostId, game.id, { streamSettings });
    }

    // ---------- streaming ----------

    /** Wake the host this library is for, then open its library. */
    async function wake() {
      const { hostId } = view;
      view.waking = true;
      view.error = null;
      render();
      let result;
      try {
        result = await call('wake', hostId);
      } catch (err) {
        if (view.hostId !== hostId) return;
        view.waking = false;
        view.error = errorText(err);
        render();
        return;
      }
      if (view.hostId !== hostId) return;
      await openLibrary(hostId);
      if (view.hostId === hostId && result.locked) {
        view.notice = result.lockedMessage || `${result.name} is awake but locked: sign in on it to stream.`;
        render();
      }
    }

    async function watch(hostId, gameId, opts) {
      try {
        await call('watch', hostId, gameId, opts);
      } catch (err) {
        glm.notify(errorText(err), 'error');
      }
    }

    // ---------- events ----------

    function render() {
      if (view.name === 'library') renderLibrary();
      else if (view.name === 'prelaunch') renderPrelaunch();
      else renderHosts();
    }

    root.addEventListener('click', (e) => {
      const tile = e.target.closest('.gs-tile');
      if (tile) {
        view.selected = tile.dataset.game;
        for (const t of root.querySelectorAll('.gs-tile.selected')) t.classList.remove('selected');
        tile.classList.add('selected');
        renderDetail();
        return;
      }
      const btn = e.target.closest('[data-gs-act]');
      if (!btn || btn.disabled) return;
      const act = btn.dataset.gsAct;
      if (act === 'search') search();
      else if (act === 'pair') { pairFor = btn.dataset.id; message = null; render(); }
      else if (act === 'pair-cancel') { pairFor = null; render(); }
      else if (act === 'open') openLibrary(btn.dataset.id);
      else if (act === 'back') { view = { name: 'hosts' }; message = null; render(); }
      else if (act === 'retry') openLibrary(view.hostId);
      else if (act === 'wake') wake();
      else if (act === 'stream') openPrelaunch(view.selected);
      else if (act === 'settings') openPrelaunch(btn.dataset.id);
      else if (act === 'resume') openPrelaunch(btn.dataset.id);
      else if (act === 'pre-back') { view = view.back; render(); }
      else if (act === 'play') playFromPrelaunch();
    });
    root.addEventListener('change', (e) => {
      if (e.target.dataset && e.target.dataset.preGroup) saveField(e.target);
    });
    root.addEventListener('toggle', (e) => {
      const section = e.target.closest && e.target.closest('.gs-pre-section');
      if (!section) return;
      if (section.open) openSections.add(section.dataset.section);
      else openSections.delete(section.dataset.section);
    }, true);
    root.addEventListener('submit', (e) => {
      e.preventDefault();
      if (!busy) submitPair(e.target);
    });
    root.addEventListener('input', (e) => {
      if (e.target.classList.contains('gs-search')) {
        view.filter = e.target.value;
        renderGrid();
      }
    });

    unsubs.push(glm.on(EXT, 'library-changed', ({ hostId }) => {
      // The pre-launch panel: keep its library up to date, and its Play / Resume button.
      if (view.name === 'prelaunch' && view.hostId === hostId && view.back.games) {
        const at = view;
        call('library', hostId).then((lib) => {
          at.back.games = (lib.games || []).slice().sort((a, b) => a.name.localeCompare(b.name));
          const game = at.back.games.find(g => g.id === at.game.id);
          if (!game || view !== at) return;
          at.game = game;
          const btn = root.querySelector('.gs-pre-play');
          if (btn) btn.textContent = `▶ ${game.playing ? 'Resume' : 'Play'}`;
        }).catch(() => {});
        return;
      }
      if (view.name === 'library' && view.hostId === hostId && view.games) {
        call('library', hostId).then((lib) => {
          if (view.hostId !== hostId) return;
          view.games = (lib.games || []).slice().sort((a, b) => a.name.localeCompare(b.name));
          renderPlaying();
          renderGrid();
          renderDetail();
        }).catch(() => {});
      }
    }));
    unsubs.push(glm.on(EXT, 'disconnected', ({ hostId, reason }) => {
      if (view.name === 'prelaunch' && view.hostId === hostId) view = view.back;
      if (view.name === 'library' && view.hostId === hostId && view.games) {
        view.games = null;
        view.error = `Disconnected from ${view.hostName}: ${reason}`;
        render();
      }
    }));

    browser = {
      stateChanged() {
        // Don't wipe a PIN or address being typed.
        const typing = [...root.querySelectorAll('input')].some(i => i.value || i === document.activeElement);
        if (view.name === 'hosts' && !busy && !typing) render();
      },
      dispose() {
        for (const t of statusTimers) clearTimeout(t);
        statusTimers = [];
        if (observer) observer.disconnect();
        for (const off of unsubs) off();
        unsubs = [];
        queue.length = 0;
      },
    };
    render();
    search();
  }

  // ===================================
  // Registration
  // ===================================

  glm.registerSettingsSection({ id: EXT, title: 'Game Streaming', render: renderSettings, onOpen: load });
  if (glm.has && glm.has('registerToolbarButton')) {
    glm.registerToolbarButton({ id: `${EXT}:browse`, title: 'Play games from another PC', icon: '📡', onClick: openBrowser });
  }
  glm.on(EXT, 'state', apply);
  load();
})();
