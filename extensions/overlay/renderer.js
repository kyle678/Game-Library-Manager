// ===================================
// Overlay, page side: a Settings section for each part, switches in the game panel, and
// "Play in frame mode" there and in the right-click menu.
//
// Controls carry data-ov="<setting>" and are filled and saved by name, so a new setting only
// needs its control here and its line in main.js's OPTIONS.
// ===================================
(() => {
  const EXT = 'overlay';
  const glm = window.glm;
  const { escapeHtml } = glm;
  const call = (channel, ...args) => glm.invoke(EXT, channel, ...args);

  let info = null; // from main.js 'get'
  let draft = {};  // its settings, with changes that aren't saved yet (Settings holds those until Save)
  const sections = []; // the Settings sections' elements

  async function run(channel, ...args) {
    try {
      apply(await call(channel, ...args));
    } catch (err) {
      console.error(`[ext:${EXT}] ${channel} failed:`, err);
      glm.notify('Could not save the overlay setting', 'error');
    }
  }

  const load = () => call('get').then(apply).catch(err => console.error(`[ext:${EXT}] Could not load:`, err));

  function apply(next) {
    info = next;
    draft = { ...info.settings };
    sections.forEach(fill);
    glm.refreshGameDetail();
  }

  // ===================================
  // Controls
  // ===================================

  const field = (label, control) => `<label class="ov-field"><span>${label}</span>${control}</label>`;
  const select = (key, label, options) => field(label, `<select data-ov="${key}" aria-label="${label}">${options.map(([v, text]) => `<option value="${v}">${text}</option>`).join('')}</select>`);
  const check = (key, label) => `<label class="toggle-row"><input type="checkbox" data-ov="${key}"><span>${label}</span></label>`;
  const slider = (key, label, min, max, unit = '') => field(`${label} <output data-ov-value="${key}" data-unit="${unit}"></output>`, `<input type="range" data-ov="${key}" min="${min}" max="${max}" aria-label="${label}">`);
  const picker = (key, label) => field(label, `<input type="color" data-ov="${key}" aria-label="${label}">`);
  const keys = key => `
    <label class="ov-field"><span>Shortcut to hide or show it in the game you're playing</span>
      <span class="ov-keys"><input type="text" readonly data-ov-keys="${key}" placeholder="None: click, then press keys" aria-label="Shortcut">
      <button type="button" class="secondary-btn field-btn" data-ov-nokeys="${key}">Clear</button></span></label>
    <p class="setting-hint error" data-ov-keyerror="${key}"></p>`;

  function readControl(el) {
    if (el.type === 'checkbox') return el.checked;
    const usual = info.settings[el.dataset.ov];
    return typeof usual === 'number' ? Number(el.value) : el.value;
  }

  function fill(el) {
    if (!info) return;
    const s = draft;
    for (const c of el.querySelectorAll('[data-ov]')) {
      if (c === document.activeElement && c.type === 'range') continue; // being dragged
      if (c.type === 'checkbox') c.checked = s[c.dataset.ov];
      else c.value = String(s[c.dataset.ov]);
    }
    for (const o of el.querySelectorAll('[data-ov-value]')) o.textContent = `${s[o.dataset.ovValue]}${o.dataset.unit}`;
    for (const c of el.querySelectorAll('[data-ov-keys]')) if (c !== document.activeElement) c.value = s[c.dataset.ovKeys];
    for (const p of el.querySelectorAll('[data-ov-keyerror]')) p.textContent = info.shortcutErrors[p.dataset.ovKeyerror] || '';
    for (const c of el.querySelectorAll('[data-ov-item]')) c.checked = s[c.dataset.ovList].includes(c.dataset.ovItem);
    for (const c of el.querySelectorAll('[data-ov-when]')) {
      const [key, values] = c.dataset.ovWhen.split('=');
      c.hidden = !values.split(',').includes(String(s[key]));
    }
    const preview = el.querySelector('.ov-preview');
    if (preview) preview.innerHTML = crosshairSVG(s);
    if (el.querySelector('#ovDiscordStatus')) fillDiscord(el);
  }

  const checkedItems = el => [...el.querySelectorAll('[data-ov-item]')].filter(c => c.checked).map(c => c.dataset.ovItem);

  function section(id, title, html, extra) {
    glm.registerSettingsSection({
      id: `${EXT}-${id}`,
      title,
      onOpen: load,
      render(el) {
        el.innerHTML = html;
        sections.push(el);
        el.addEventListener('change', (e) => {
          if (e.target.dataset.ov) run('set', { [e.target.dataset.ov]: readControl(e.target) });
          else if (e.target.dataset.ovItem) run('set', { [e.target.dataset.ovList]: checkedItems(el) });
          else if (e.target.dataset.ovKeys) run('set', { [e.target.dataset.ovKeys]: e.target.value });
        });
        // The section shows what a change does before it's saved.
        el.addEventListener('input', (e) => {
          const { ov, ovItem, ovList, ovKeys } = e.target.dataset;
          if (!info) return;
          if (ov) draft[ov] = readControl(e.target);
          else if (ovItem) draft[ovList] = checkedItems(el);
          else if (ovKeys) draft[ovKeys] = e.target.value;
          else return;
          fill(el);
        });
        el.addEventListener('click', (e) => {
          const button = e.target.closest('[data-ov-nokeys]');
          if (button) setKeys(el.querySelector(`[data-ov-keys="${button.dataset.ovNokeys}"]`), '');
        });
        el.addEventListener('keydown', (e) => { if (e.target.dataset.ovKeys) onKeys(e); });
        el.addEventListener('focusout', (e) => { if (e.target.dataset.ovKeys && info) e.target.value = draft[e.target.dataset.ovKeys]; });
        if (extra) extra(el);
        fill(el);
      },
    });
  }

  const KEY_NAMES = {
    Space: 'Space', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
    Insert: 'Insert', Delete: 'Delete', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
  };

  /** Turn a key press into an Electron accelerator such as "Alt+Shift+M". */
  function onKeys(e) {
    if (e.key === 'Tab') return;
    e.preventDefault();
    if (e.key === 'Escape') { e.stopPropagation(); e.target.blur(); return; }
    const m = /^(?:Key([A-Z])|Digit(\d)|(F\d{1,2}))$/.exec(e.code);
    const key = m ? m[1] || m[2] || m[3] : KEY_NAMES[e.code];
    const mods = [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift'].filter(Boolean);
    if (!key) { e.target.value = mods.length ? `${mods.join('+')}+…` : ''; return; }
    if (mods.length === 0) { e.target.value = 'Add Ctrl, Alt or Shift'; return; }
    setKeys(e.target, [...mods, key].join('+'));
    e.target.blur();
  }

  /** As if it was typed, so Settings holds it like any other change. */
  function setKeys(input, value) {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  // ===================================
  // Resource monitor
  // ===================================

  const FIGURES = [['fps', 'FPS'], ['low', '1% low FPS'], ['frametime', 'Frame time'], ['cpu', 'CPU'], ['gpu', 'GPU'], ['temp', 'GPU temperature'], ['power', 'GPU power'],
    ['gpuclock', 'GPU clock'], ['fan', 'GPU fan'], ['vram', 'VRAM'], ['memory', 'Memory'], ['network', 'Network'], ['clock', 'Time']];
  const figures = (key, list) => `<div class="ov-items">${list.map(([id, label]) => `<label class="toggle-row"><input type="checkbox" data-ov-item="${id}" data-ov-list="${key}"><span>${label}</span></label>`).join('')}</div>`;
  const ABOUT_FIGURES = '1% low is how slow the slowest frames of the last 30 seconds were. GPU figures need an NVIDIA card. FPS says hidden in games that run as administrator (set Run as administrator to Never under the game’s Launch options) or whose anti-cheat hides it.';
  const EVERY = 'This is for every game. A game\'s own panel can switch it for that game.';

  section('monitor', 'Resource monitor', `
    ${check('monitor', 'Show the resource monitor over games')}
    <p class="setting-hint">${EVERY}</p>
    ${figures('monitorItems', FIGURES)}
    ${select('monitorCorner', 'Corner', [['tl', 'Top left'], ['tr', 'Top right'], ['bl', 'Bottom left'], ['br', 'Bottom right']])}
    ${select('monitorLayout', 'Layout', [['list', 'List'], ['line', 'One line']])}
    ${select('monitorSize', 'Size', [[80, 'Small'], [100, 'Normal'], [125, 'Large'], [150, 'Larger'], [200, 'Huge']])}
    ${slider('monitorBack', 'Background', 0, 100, '%')}
    ${picker('monitorText', 'Text color')}
    ${keys('monitorKey')}
    <p class="setting-hint">${ABOUT_FIGURES} In frame mode, the strip beside the game has its own figures.</p>`);

  // ===================================
  // Crosshair
  // ===================================

  /** The same shapes as CrosshairWindow in overlay-helper.cs, three times as big. */
  function crosshairSVG(s) {
    const t = s.crossThick, size = s.crossSize, gap = s.crossGap, odd = t % 2, style = s.crossStyle;
    const reach = gap + size + t + 2, whole = 2 * reach + odd, line = reach - Math.floor(t / 2), near = reach - gap - size, far = reach + odd + gap, middle = reach + odd / 2;
    const bars = [];
    if (style.startsWith('cross') || style === 'tee') {
      if (style !== 'tee') bars.push([line, near, t, size]);
      bars.push([line, far, t, size], [near, line, size, t], [far, line, size, t]);
    }
    if (style.endsWith('-dot')) bars.push([line, line, t, t]);
    const rect = ([x, y, w, h], grow, fill) => `<rect x="${x - grow}" y="${y - grow}" width="${w + 2 * grow}" height="${h + 2 * grow}" fill="${fill}"/>`;
    const circle = (r, fill, stroke, width) => `<circle cx="${middle}" cy="${middle}" r="${r}" fill="${fill}" stroke="${stroke}" stroke-width="${width}"/>`;
    const c = escapeHtml(s.crossColor);
    let shapes = (s.crossOutline ? bars.map(b => rect(b, 1, '#000')).join('') : '') + bars.map(b => rect(b, 0, c)).join('');
    if (style === 'dot') shapes += (s.crossOutline ? circle(size / 2 + 1, '#000', 'none', 0) : '') + circle(size / 2, c, 'none', 0);
    if (style.startsWith('circle')) shapes += (s.crossOutline ? circle(gap + size / 2, 'none', '#000', t + 2) : '') + circle(gap + size / 2, 'none', c, t);
    const px = Math.min(whole * 3, 150);
    return `<svg width="${px}" height="${px}" viewBox="0 0 ${whole} ${whole}" shape-rendering="${style.startsWith('circle') || style === 'dot' ? 'auto' : 'crispEdges'}" opacity="${s.crossOpacity / 100}">${shapes}</svg>`;
  }

  section('crosshair', 'Crosshair', `
    ${check('crosshair', 'Show a crosshair in the middle of games')}
    <p class="setting-hint">${EVERY}</p>
    <div class="ov-preview" aria-label="Preview"></div>
    ${select('crossStyle', 'Shape', [['cross', 'Cross'], ['cross-dot', 'Cross with a dot'], ['tee', 'T shape'], ['dot', 'Dot'], ['circle', 'Circle'], ['circle-dot', 'Circle with a dot']])}
    ${picker('crossColor', 'Color')}
    ${slider('crossSize', 'Size', 1, 60, ' px')}
    <div data-ov-when="crossStyle=cross,cross-dot,tee,circle,circle-dot">${slider('crossThick', 'Thickness', 1, 12, ' px')}</div>
    <div data-ov-when="crossStyle=cross,cross-dot,tee,circle,circle-dot">${slider('crossGap', 'Gap in the middle', 0, 40, ' px')}</div>
    ${slider('crossOpacity', 'Opacity', 20, 100, '%')}
    ${check('crossOutline', 'Black outline')}
    ${keys('crosshairKey')}
    <p class="setting-hint">It's a window over the game and touches nothing inside it, but some online games don't allow added crosshairs. Check a game's rules first.</p>`);

  // ===================================
  // Discord
  // ===================================

  section('discord', 'Discord', `
    ${check('discord', 'Show who\'s in my voice channel')}
    <p class="setting-hint">${EVERY} In frame mode it goes beside the game when there's room.</p>
    ${select('discordSide', 'Side of the game', [['left', 'Left'], ['right', 'Right']])}
    ${check('discordNames', 'Show names')}
    ${keys('discordKey')}
    <p class="setting-hint" id="ovDiscordStatus"></p>
    <div class="backup-row"><button type="button" id="ovDiscordForget" hidden>Disconnect Discord</button></div>
    <details class="ov-setup" data-save-now><summary>Connect Discord</summary>
      <p class="setting-hint">Discord shares voice channels only with an application's own testers, so this uses one of your own. It's free, and one made for the Discord Rich Presence extension works too.</p>
      <ol class="setting-hint">
        <li>Open <button type="button" class="link-btn" id="ovDiscordPortal">your Discord applications</button> and pick one, or make a new one.</li>
        <li>On its OAuth2 page, add the redirect <code>http://localhost</code> and save.</li>
        <li>Copy the client ID and client secret from that page into these boxes.</li>
        <li>Press Connect, and allow it in the question Discord shows.</li>
      </ol>
      ${field('Client ID', '<input type="text" id="ovDiscordId" inputmode="numeric" autocomplete="off" spellcheck="false">')}
      ${field('Client secret', '<input type="password" id="ovDiscordSecret" autocomplete="off">')}
      <div class="backup-row"><button type="button" id="ovDiscordConnect">Connect</button></div>
      <p class="setting-hint">The secret is encrypted by Windows and stays on this PC. It's sent only to Discord.</p>
    </details>`, (el) => {
    el.querySelector('#ovDiscordPortal').addEventListener('click', () => call('discord-portal'));
    el.querySelector('#ovDiscordForget').addEventListener('click', () => call('discord-forget').then(load));
    el.querySelector('#ovDiscordConnect').addEventListener('click', async (e) => {
      const button = e.target;
      const secret = el.querySelector('#ovDiscordSecret');
      button.disabled = true;
      button.textContent = 'Allow it in Discord…';
      try {
        const result = await call('discord-connect', el.querySelector('#ovDiscordId').value, secret.value);
        if (result.success) {
          secret.value = '';
          el.querySelector('.ov-setup').open = false;
          glm.notify('Discord is connected', 'success');
        } else {
          glm.notify(result.error, 'error');
        }
      } catch {
        glm.notify('Could not connect to Discord', 'error');
      }
      button.disabled = false;
      button.textContent = 'Connect';
      load();
    });
  });

  function fillDiscord(el) {
    const v = info.voice;
    const line = el.querySelector('#ovDiscordStatus');
    line.textContent = v.problem || (!v.user ? 'Discord isn\'t connected yet.'
      : v.connected ? `Connected as ${v.user}${v.inChannel ? '' : '. You\'re not in a voice channel'}.`
        : `Connected as ${v.user}. It's used only while a game runs.`);
    line.classList.toggle('error', Boolean(v.problem));
    el.querySelector('#ovDiscordForget').hidden = !v.user;
    const id = el.querySelector('#ovDiscordId');
    if (!id.value && id !== document.activeElement) id.value = v.id;
  }

  // ===================================
  // Frame mode
  // ===================================

  section('frame', 'Frame mode', `
    <p class="setting-hint">
      Start a game with <strong>Play in frame mode</strong> in its panel or right-click menu, or switch it while the game runs. The gear in
      the strip opens these settings over the game, and the power button beside it ends a frozen game (it asks first). A launcher
      is left alone until the game itself opens. The game has to be <strong>windowed</strong>, or it's cut off instead of scaled: most
      Unreal Engine and Unity games are switched for you, and back afterwards. Set others to windowed in their own display settings.
    </p>
    ${select('percent', 'Game size', [98, 97, 96, 95, 94, 92, 90].map(p => [p, `${p}% of the screen`]))}
    ${select('strip', 'Position', [['below', 'Game at the top, stats below it'], ['above', 'Game at the bottom, stats above it']])}
    ${select('border', 'Border', [['tint', 'Dark, with the app\'s color'], ['black', 'Pure black'], ['color', 'A color you pick'], ['fade', 'Black, with the game\'s edges fading out (experimental)']])}
    <div data-ov-when="border=color">${picker('color', 'Border color')}</div>
    <div data-ov-when="border=fade">
      ${slider('fadeBlur', 'Blur', 0, 100, '%')}
      ${slider('fadeLength', 'How far it reaches', 25, 300, '%')}
      ${slider('fadeSpeed', 'How fast it fades', 1, 10)}
      <p class="setting-hint">At 100% it ends in black at the sides of the screen. Farther, and some light is left there. The cover isn't shown with this border.</p>
    </div>
    ${select('text', 'Text color', [['auto', 'Automatic: white, or black on a light border'], ['color', 'A color you pick']])}
    <div data-ov-when="text=color">${picker('textColor', 'Text color')}</div>
    <p class="ov-label">Controls in the strip</p>
    ${figures('stripControls', [['volume', 'Game volume'], ['music', 'Music: song, play, skip and volume'], ['mic', 'Mute your microphone'], ['shot', 'Take a screenshot']])}
    <p class="setting-hint">Music shows up while something plays, and its volume is that of the program playing it (for a browser, everything in it). The time shows for players that share it; click its bar to jump, where the player allows that. A microphone muted here is turned on again when the game or its frame closes. Screenshots go to Pictures, Screenshots.</p>
    <p class="ov-label">Figures in the strip</p>
    ${figures('stripItems', FIGURES.filter(([id]) => id !== 'clock'))}
    <p class="setting-hint">${ABOUT_FIGURES}</p>
    ${check('cover', 'Show the game\'s cover on the left')}
    ${check('inputs', 'Show your inputs (keyboard and mouse, or a controller)')}
    ${keys('frameKey')}
    <p class="setting-hint">The input display looks only at the keys it draws, only while a framed game is on screen, and saves nothing.</p>`);

  // ===================================
  // Game panel and menu
  // ===================================

  const NAMES = { monitor: 'Resource monitor', crosshair: 'Crosshair', discord: 'Discord voice channel' };
  const isOn = (item, game) => ((info.games[game.id] || {})[item] ?? info.settings[item]);

  glm.registerGameDetailSection({
    id: EXT,
    title: 'Overlay',
    summary: (game) => {
      const on = info ? Object.keys(NAMES).filter(item => isOn(item, game)).length : 0;
      return on ? `${on} on` : 'Off';
    },
    render: game => (info ? Object.entries(NAMES).map(([item, name]) => `
      <label class="toggle-row ov-game"><input type="checkbox" data-ov-game="${item}"${isOn(item, game) ? ' checked' : ''}><span>${name}</span></label>`).join('')
      + '<p class="setting-hint">Just for this game. Works in windowed and borderless games, not in exclusive fullscreen.</p>' : ''),
    onChange: (e, game) => { if (e.target.dataset.ovGame) run('set-game', game.id, e.target.dataset.ovGame, e.target.checked); },
  });

  const framed = game => Boolean(info && info.framed.includes(game.id));
  const label = game => (framed(game) ? 'Leave frame mode' : 'Play in frame mode');
  async function playFramed(game) {
    const result = await call('play-framed', game.id);
    if (!result.success) glm.notify(`Could not start in frame mode: ${result.error}`, 'error');
  }

  glm.registerLaunchAction({
    id: `${EXT}:frame`,
    label,
    title: 'Slightly smaller than the screen, with PC figures and your inputs in the space left over',
    onClick: playFramed,
  });
  glm.registerGameMenuItem({ id: `${EXT}:frame-menu`, label, onClick: playFramed });

  glm.on(EXT, 'changed', load);
  load();
})();
