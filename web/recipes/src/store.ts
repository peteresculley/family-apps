import { ApiError, goToLogin, signOut, type User } from '../../shared/api';
import { startLive } from '../../shared/live';
import { createStore } from '../../shared/store';
import { api, imageUrl, type Recipe, type RecipeFields } from './api';

interface State {
  phase: 'loading' | 'ready';
  me: User | null;
  people: User[];
  /** Every recipe, newest first. */
  recipes: Recipe[];
  /** The search on the list page, kept while looking at a recipe. */
  query: string;
  tag: string | null;
  /** Servings picked per recipe in this session (else the recipe's own). */
  servings: Record<number, number>;
  connected: boolean;
  /** A short message at the bottom (errors and confirmations). */
  toast: string | null;
}

export const store = createStore<State>({
  phase: 'loading',
  me: null,
  people: [],
  recipes: [],
  query: '',
  tag: null,
  servings: {},
  connected: false,
  toast: null,
});
export const useStore = store.use;
const set = store.set;

let stopLive: (() => void) | null = null;

export async function boot() {
  try {
    const { user } = await api.me();
    await enter(user);
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) goToLogin();
    else setTimeout(boot, 3000); // server down, and nothing cached yet: keep trying
  }
}

async function enter(me: User) {
  const [{ recipes }, { users }] = await Promise.all([api.recipes(), api.users()]);
  set({ phase: 'ready', me, recipes, people: users.filter((u) => !u.isBot) });
  void keepPicturesOffline(recipes);
  stopLive?.();
  stopLive = startLive({
    onEvent: (evt) => evt.type === 'recipes.changed' && void refresh(),
    onReconnect: () => void refresh(),
    onStatus: (connected) => set({ connected }),
    onUnauthorized: () => void boot(),
  });
}

export async function refresh() {
  try {
    const { recipes } = await api.recipes();
    set({ recipes });
    void keepPicturesOffline(recipes);
  } catch {}
}

/** Fetches every picture once, quietly, so the service worker has them for when there's no signal in the kitchen. */
const fetched = new Set<string>();
async function keepPicturesOffline(recipes: Recipe[]) {
  if (!navigator.serviceWorker?.controller) return;
  for (const r of recipes) {
    if (!r.image || fetched.has(r.image)) continue;
    fetched.add(r.image);
    await new Promise((ok) => setTimeout(ok, 300));
    for (const thumb of [true, false]) await fetch(imageUrl(r.image, thumb), { credentials: 'same-origin' }).catch(() => {});
  }
}

export function logout() {
  stopLive?.();
  stopLive = null;
  void (async () => {
    if ('caches' in window) for (const c of ['recipe-data', 'recipe-images']) await caches.delete(c).catch(() => {});
    await signOut();
  })();
}

export const showToast = (toast: string) => set({ toast });
export const clearToast = () => set({ toast: null });
const failed = (e: unknown) => showToast(e instanceof Error ? e.message : 'Something went wrong');

/** Puts a recipe the server sent back into the list. */
function put(recipe: Recipe) {
  set((s) => ({
    recipes: s.recipes.some((r) => r.id === recipe.id) ? s.recipes.map((r) => (r.id === recipe.id ? recipe : r)) : [recipe, ...s.recipes],
  }));
}

export const servingsFor = (s: { servings: Record<number, number> }, r: Recipe) => s.servings[r.id] ?? r.servings;
export const setServings = (id: number, n: number) => set((s) => ({ servings: { ...s.servings, [id]: Math.max(1, Math.min(100, n)) } }));

export async function createRecipe(fields: RecipeFields) {
  const { recipe } = await api.create(fields);
  put(recipe);
  return recipe;
}

export async function saveRecipe(id: number, fields: Partial<RecipeFields>) {
  const { recipe } = await api.update(id, fields);
  put(recipe);
  // Amounts are for the recipe's servings; a new base makes the old choice meaningless.
  if (fields.servings !== undefined) set((s) => ({ servings: { ...s.servings, [id]: recipe.servings } }));
  return recipe;
}

export async function setPicture(id: number, file: File) {
  showToast('Saving the picture…');
  try {
    put((await api.uploadImage(id, file)).recipe);
    clearToast();
  } catch (e) {
    failed(e);
  }
}

export async function removePicture(id: number) {
  try {
    put((await api.update(id, { image: null })).recipe);
  } catch (e) {
    failed(e);
  }
}

export async function restoreVersion(id: number, versionId: number) {
  try {
    put((await api.restore(id, versionId)).recipe);
    showToast('Earlier version restored');
  } catch (e) {
    failed(e);
  }
}

export async function addToShopping(r: Recipe, servings: number, keys: string[]) {
  try {
    const { added } = await api.shop(r.id, servings, keys);
    const already = added.filter((a) => a.alreadyOnList).length;
    showToast(`Added ${added.length - already} to the shopping list${already ? ` (${already} already on it)` : ''}`);
  } catch (e) {
    failed(e);
  }
}

export async function deleteRecipe(id: number) {
  try {
    await api.remove(id);
    set((s) => ({ recipes: s.recipes.filter((r) => r.id !== id) }));
    return true;
  } catch (e) {
    failed(e);
    return false;
  }
}

export const setSearch = (query: string) => set({ query });
export const setTag = (tag: string | null) => set({ tag });
