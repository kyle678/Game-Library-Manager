// Store, page side: the page (glm.openOverlay), opened from its toolbar button or Settings.
(() => {
  const ID = 'game-store';
  const glm = window.glm;
  const esc = glm.escapeHtml;
  const STORES = { steam: 'Steam', epic: 'Epic' };
  const OWNED = { installed: 'Installed', own: 'Owned', family: 'In family' };

  let overlay = null;
  let data = null;
  let busy = false;
  let store = 'all';
  let sale = false;
  let hideOwned = false;
  let observer = null;
  const covers = new Map(); // key -> promise of a data URL, or null

  function priceHTML(offer) {
    if (offer.free) return '<span class="gst-price">Free</span>';
    if (!offer.price) return '<span class="gst-price gst-unknown">See price</span>';
    const us = offer.store === 'epic' && data.dollarsAreForeign ? 'US' : '';
    return `${offer.discount ? `<span class="gst-off">-${offer.discount}%</span><s>${esc(us + offer.was)}</s>` : ''}<span class="gst-price">${esc(us + offer.price)}</span>`;
  }

  /** The offer the cover opens: the cheapest one, the first store's when equal or not comparable. */
  function best(offers) {
    if (data.dollarsAreForeign) return offers[0];
    return offers.reduce((a, b) => ((b.free ? 0 : b.amount ?? Infinity) < (a.free ? 0 : a.amount ?? Infinity) ? b : a));
  }

  function tileHTML(game) {
    const offers = game.offers.filter(o => store === 'all' || o.store === store);
    const main = best(offers);
    const until = game.freeUntil && offers.some(o => o.store === 'epic')
      ? `Free until ${new Date(game.freeUntil).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}` : '';
    return `<article class="gst-game${game.owned ? ' gst-has' : ''}" data-gst-key="${esc(game.key)}">
      <button type="button" class="gst-cover" data-gst-open="${main.store}" title="Open ${esc(game.name)} on ${STORES[main.store]}">
        <span class="gst-letter">${esc(game.name)}</span>
        ${game.owned ? `<span class="gst-mark">✓ ${OWNED[game.owned]}</span>` : until ? `<span class="gst-mark gst-free">${esc(until)}</span>` : ''}
      </button>
      <h3 title="${esc(game.name)}">${esc(game.name)}</h3>
      ${offers.map(o => `<button type="button" class="gst-offer" data-gst-open="${o.store}" title="Open on ${STORES[o.store]}">
        <span class="gst-store">${STORES[o.store]}</span>${priceHTML(o)}</button>`).join('')}
    </article>`;
  }

  function shownGames() {
    return data.games.filter((g) => {
      const offers = g.offers.filter(o => store === 'all' || o.store === store);
      return offers.length && !(hideOwned && g.owned) && (!sale || offers.some(o => o.discount || (g.freeUntil && o.store === 'epic')));
    });
  }

  function problemText(p) {
    const when = p.since ? `showing them from ${new Date(p.since).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })}` : 'left out for now';
    return `${p.label} couldn't be updated (${p.message}), ${when}.`;
  }

  async function showCover(button, key) {
    if (!covers.has(key)) covers.set(key, glm.invoke(ID, 'cover', key).catch(() => null));
    const url = await covers.get(key);
    if (!url) {
      covers.delete(key); // tried again the next time the page is drawn
      return;
    }
    if (button.querySelector('img')) return;
    const img = document.createElement('img');
    img.alt = '';
    img.src = url;
    button.querySelector('.gst-letter').replaceWith(img);
  }

  function renderGames() {
    const grid = overlay.body.querySelector('.gst-grid');
    const status = overlay.body.querySelector('.gst-status');
    if (observer) observer.disconnect();
    if (!data || (!data.games.length && busy)) {
      grid.innerHTML = '';
      status.textContent = 'Getting the popular games…';
      return;
    }
    status.innerHTML = data.problems.map(p => `<div>${esc(problemText(p))}</div>`).join('');
    const games = shownGames();
    grid.innerHTML = games.map(tileHTML).join('')
      || `<p class="gst-empty">${data.games.length ? 'No games match.' : 'No store could be reached. Check your connection, then refresh.'}</p>`;
    const byKey = new Map(games.map(g => [g.key, g]));
    observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        observer.unobserve(entry.target);
        showCover(entry.target, entry.target.parentElement.dataset.gstKey);
      }
    }, { root: overlay.element.querySelector('.modal'), rootMargin: '300px' });
    for (const tile of grid.querySelectorAll('.gst-game')) {
      if (byKey.get(tile.dataset.gstKey).hasCover) observer.observe(tile.querySelector('.gst-cover'));
    }
  }

  function render() {
    if (!overlay) return;
    for (const b of overlay.body.querySelectorAll('[data-gst-store]')) b.setAttribute('aria-pressed', String(b.dataset.gstStore === store));
    overlay.body.querySelector('[data-gst-sale]').setAttribute('aria-pressed', String(sale));
    overlay.body.querySelector('[data-gst-owned]').setAttribute('aria-pressed', String(hideOwned));
    const refresh = overlay.body.querySelector('[data-gst-refresh]');
    refresh.disabled = busy;
    refresh.textContent = busy ? 'Updating…' : '↻ Refresh';
    refresh.title = data && data.updatedAt ? `Updated ${new Date(data.updatedAt).toLocaleString()}` : '';
    renderGames();
  }

  async function update(byHand) {
    if (busy) return;
    busy = true;
    render();
    try {
      data = await glm.invoke(ID, 'refresh', byHand);
    } catch (err) {
      glm.notify(`Could not update the store: ${err.message}`, 'error');
    }
    busy = false;
    render();
  }

  async function openStore() {
    if (overlay) return;
    overlay = glm.openOverlay({
      className: 'gst-modal',
      html: `<header class="gst-head">
          <h2>Popular games</h2>
          <div class="gst-filters">
            <span class="gst-switch" role="group" aria-label="Store">
              <button type="button" data-gst-store="all">All</button><button type="button" data-gst-store="steam">Steam</button><button type="button" data-gst-store="epic">Epic</button>
            </span>
            <button type="button" class="gst-toggle" data-gst-sale>On sale</button>
            <button type="button" class="gst-toggle" data-gst-owned>Hide owned</button>
            <button type="button" class="gst-toggle gst-refresh" data-gst-refresh></button>
          </div>
        </header>
        <div class="gst-status" role="status"></div>
        <div class="gst-grid"></div>`,
      onClose: () => {
        if (observer) observer.disconnect();
        observer = null;
        overlay = null;
      },
    });
    overlay.body.addEventListener('click', (e) => {
      const button = e.target.closest('button');
      if (!button) return;
      const { gstStore, gstOpen, gstSale, gstOwned, gstRefresh } = button.dataset;
      if (gstOpen) {
        glm.invoke(ID, 'open', button.closest('.gst-game').dataset.gstKey, gstOpen).catch(err => glm.notify(err.message, 'error'));
        return;
      }
      if (gstRefresh !== undefined) {
        update(true);
        return;
      }
      if (gstStore) store = gstStore;
      if (gstSale !== undefined) sale = !sale;
      if (gstOwned !== undefined) hideOwned = !hideOwned;
      render();
    });
    render();
    data = await glm.invoke(ID, 'list').catch(() => data);
    render();
    if (!data || data.stale) update(false);
  }

  glm.registerToolbarButton({ id: `${ID}:open`, title: 'Store: popular games', icon: '🛒\uFE0E', onClick: openStore });

  glm.registerSettingsSection({
    id: ID,
    render(el) {
      el.innerHTML = `
        <div class="backup-row"><button type="button" class="secondary-btn" id="game-store-open">Open the store page</button></div>
        <p class="setting-hint">Steam's part is last week's top sellers. Epic doesn't share a list, so its part is the most reviewed games sold there, with US prices from CheapShark; those links go through CheapShark's website, which may earn a commission. Epic's free games come from Epic.</p>
        <p class="setting-hint">Games you own but haven't installed are marked when Steam Library and Epic Library are on. Your library isn't sent anywhere.</p>`;
      el.querySelector('#game-store-open').addEventListener('click', openStore);
    },
  });

  // A scan can change which games are owned.
  glm.onGamesChanged(async () => {
    if (!overlay || busy) return;
    const next = await glm.invoke(ID, 'list').catch(() => null);
    if (!next || !overlay || busy) return;
    const marks = d => JSON.stringify(d && d.games.map(g => [g.key, g.owned]));
    const changed = marks(next) !== marks(data);
    data = next;
    if (changed) render();
  });
})();
