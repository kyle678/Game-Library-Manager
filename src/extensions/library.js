/**
 * ctx.library: favorites, hidden games and collections for extensions.
 *
 * Kept apart from main.js so it can be tested without Electron. The store keys
 * are the app's own ('favorites', 'hiddenGames', 'collections'); the page keeps
 * a copy of them and is told about every change an extension makes.
 */

/**
 * @param {object} deps
 * @param {import('electron-store')} deps.store
 * @param {(gameId: any) => object | null} deps.getGame  a game from the last scan, or null
 * @param {(input: any) => string[]} deps.cleanIdList
 * @param {(input: any) => object[]} deps.cleanCollections
 * @param {(state: object, opts: { fromPage: boolean }) => void} deps.onChange
 */
function createExtensionLibrary({ store, getGame, cleanIdList, cleanCollections, onChange }) {
  const LISTS = { favorites: 'favorites', hidden: 'hiddenGames' };
  const unknownGame = () => ({ success: false, error: 'Game not found' });

  /** Favorites, hidden games and collections as saved. */
  function state() {
    return {
      favorites: cleanIdList(store.get('favorites', [])),
      hidden: cleanIdList(store.get('hiddenGames', [])),
      collections: cleanCollections(store.get('collections', [])),
    };
  }

  function changed(fromPage = false) {
    onChange(state(), { fromPage });
  }

  // Writes wait until the page has moved the lists out of its old localStorage
  // copy (then 'favorites' exists), so they can't make it skip that move.
  const ready = () => store.has('favorites');

  function editCollection(collectionId, gameId, add) {
    if (!getGame(gameId)) return unknownGame();
    const all = cleanCollections(store.get('collections', []));
    const collection = typeof collectionId === 'string' ? all.find(c => c.id === collectionId) : null;
    if (!collection) return { success: false, error: 'Collection not found' };
    if (collection.gameIds.includes(gameId) === add) return { success: true, changed: false };
    collection.gameIds = add ? [...collection.gameIds, gameId] : collection.gameIds.filter(id => id !== gameId);
    store.set('collections', cleanCollections(all));
    changed();
    return { success: true, changed: true };
  }

  return {
    state,
    /** The page saved its lists or collections: tell extensions. */
    pageChanged() {
      changed(true);
    },
    setListMember(list, gameId, on) {
      const key = LISTS[list];
      if (!key) return { success: false, error: 'Unknown list' };
      if (!getGame(gameId)) return unknownGame();
      if (!ready()) return { success: false, error: 'The library has not been loaded yet' };
      const ids = cleanIdList(store.get(key, []));
      if (ids.includes(gameId) === on) return { success: true, changed: false };
      store.set(key, on ? [...ids, gameId] : ids.filter(id => id !== gameId));
      changed();
      return { success: true, changed: true };
    },
    addToCollection(collectionId, gameId) {
      return editCollection(collectionId, gameId, true);
    },
    removeFromCollection(collectionId, gameId) {
      return editCollection(collectionId, gameId, false);
    },
    createCollection(rawName, gameIds) {
      const name = typeof rawName === 'string' ? rawName.trim().slice(0, 60) : '';
      if (!name) return { success: false, error: 'A collection needs a name' };
      if (!Array.isArray(gameIds) || gameIds.some(id => !getGame(id))) return unknownGame();
      const all = cleanCollections(store.get('collections', []));
      if (all.some(c => c.name.toLowerCase() === name.toLowerCase())) {
        return { success: false, error: `There's already a collection called "${name}"` };
      }
      if (all.length >= 200) return { success: false, error: 'Too many collections' };
      const collection = {
        id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
        name,
        gameIds: [...new Set(gameIds)],
      };
      store.set('collections', cleanCollections([...all, collection]));
      changed();
      return { success: true, collection };
    },
  };
}

module.exports = { createExtensionLibrary };
