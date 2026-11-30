import { ApiError, goToLogin, signOut, type User } from '../../shared/api';
import { startLive } from '../../shared/live';
import { createStore } from '../../shared/store';
import { api, type RepeatFields, type Priority, type ShoppingItem, type ShoppingPast, type TodoItem, type TodoList, type TodoRepeat } from './api';

interface State {
  phase: 'loading' | 'ready';
  me: User | null;
  /** People (not bots), for assigning items. */
  people: User[];
  lists: TodoList[];
  /** Items per list, for lists that have been opened. */
  items: Record<number, TodoItem[]>;
  /** Repeating items per list, for lists whose repeating items have been opened. */
  repeats: Record<number, TodoRepeat[]>;
  /** The shopping list: open items, then bought ones not yet cleared. */
  shopping: ShoppingItem[];
  /** Everything ever on the shopping list, most often first. */
  history: ShoppingPast[];
  connected: boolean;
  error: string | null;
  /** The undo bar at the bottom, for the last delete (or, on the shopping list, purchase). */
  undo: Undo | null;
}

export interface Undo {
  /** Changes for each new undo bar, so it starts fresh. */
  key: number;
  message: string;
}

export const store = createStore<State>({
  phase: 'loading',
  me: null,
  people: [],
  lists: [],
  items: {},
  repeats: {},
  shopping: [],
  history: [],
  connected: false,
  error: null,
  undo: null,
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
    else setTimeout(boot, 3000); // offline or server down: keep trying
  }
}

export function logout() {
  closeUndo();
  stopLive?.();
  stopLive = null;
  void signOut();
}

async function enter(me: User) {
  const [{ lists }, { users }, shop, past] = await Promise.all([api.lists(), api.users(), api.shopping(), api.shoppingHistory()]);
  set({ phase: 'ready', me, lists, people: users.filter((u) => !u.isBot), shopping: shop.items, history: past.items });
  stopLive?.();
  stopLive = startLive({
    onEvent: (evt) => {
      if (evt.type === 'todo.changed') void refresh(evt.listId);
      if (evt.type === 'shopping.changed') void refreshShopping();
    },
    onReconnect: () => {
      void refresh();
      void refreshShopping();
    },
    onStatus: (connected) => set({ connected }),
    onUnauthorized: () => void boot(),
  });
}

/** Refetch the lists, plus the items of one list (or of every open list). */
export async function refresh(listId?: number) {
  const { lists } = await api.lists();
  set({ lists });
  const ids = listId !== undefined ? [listId] : Object.keys(store.get().items).map(Number);
  for (const id of ids) {
    if (!lists.some((l) => l.id === id)) {
      set((s) => {
        const { [id]: _, ...items } = s.items;
        return { items };
      });
    } else if (store.get().items[id] || listId === undefined) await loadItems(id);
  }
  // Repeating items change rarely, so only the ones on screen are refetched.
  for (const id of listId !== undefined ? [listId] : Object.keys(store.get().repeats).map(Number))
    if (store.get().repeats[id] && lists.some((l) => l.id === id)) await loadRepeats(id);
}

export async function loadItems(listId: number) {
  try {
    const { items } = await api.items(listId);
    set((s) => ({ items: { ...s.items, [listId]: items.filter((i) => !deletingTodo.has(i.id)) } }));
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) set((s) => ({ lists: s.lists.filter((l) => l.id !== listId) }));
  }
}

/** Same order as the server: open items in their manual order, then done items, newest first. */
const sortItems = (items: TodoItem[]) =>
  [...items].sort((a, b) =>
    a.done !== b.done ? (a.done ? 1 : -1) : a.done ? (b.doneAt ?? 0) - (a.doneAt ?? 0) : a.position - b.position || a.id - b.id,
  );

function patchItems(listId: number, f: (items: TodoItem[]) => TodoItem[]) {
  set((s) => {
    const items = sortItems(f(s.items[listId] ?? []));
    return {
      items: { ...s.items, [listId]: items },
      lists: s.lists.map((l) =>
        l.id === listId
          ? { ...l, openCount: items.filter((i) => !i.done).length, doneCount: items.filter((i) => i.done).length }
          : l,
      ),
    };
  });
}

async function attempt(listId: number, f: () => Promise<unknown>) {
  try {
    await f();
  } catch (e) {
    set({ error: e instanceof Error ? e.message : 'Something went wrong' });
    void refresh(listId);
  }
}

export async function addItem(listId: number, text: string) {
  const { item } = await api.addItem(listId, text);
  patchItems(listId, (items) => (items.some((i) => i.id === item.id) ? items : [...items, item]));
}

export function toggleItem(item: TodoItem) {
  const done = !item.done;
  patchItems(item.listId, (items) => items.map((i) => (i.id === item.id ? { ...i, done, doneAt: done ? Date.now() : null } : i)));
  void attempt(item.listId, () => api.updateItem(item.id, { done }));
}

/**
 * Where an item lands when dropped just after `afterId` (or first, when null) among `open` (which leaves it out):
 * halfway between its new neighbours, like the server, so it shows there at once.
 */
function positionAfter(open: { id: number; position: number }[], afterId: number | null) {
  const at = afterId === null ? -1 : open.findIndex((i) => i.id === afterId);
  const prev = open[at]?.position, next = open[at + 1]?.position;
  return prev === undefined ? (next ?? 1) - 1 : next === undefined ? prev + 1 : (prev + next) / 2;
}

/** Drops an open item just after another one (or first, when afterId is null). */
export function moveItem(item: TodoItem, afterId: number | null) {
  patchItems(item.listId, (items) => {
    const position = positionAfter(items.filter((i) => !i.done && i.id !== item.id), afterId);
    return items.map((i) => (i.id === item.id ? { ...i, position } : i));
  });
  void attempt(item.listId, () => api.moveItem(item.id, afterId));
}

export function editItem(item: TodoItem, text: string) {
  patchItems(item.listId, (items) => items.map((i) => (i.id === item.id ? { ...i, text } : i)));
  void attempt(item.listId, () => api.updateItem(item.id, { text }));
}

export function assignItem(item: TodoItem, assignedTo: number | null) {
  patchItems(item.listId, (items) => items.map((i) => (i.id === item.id ? { ...i, assignedTo } : i)));
  void attempt(item.listId, () => api.updateItem(item.id, { assignedTo }));
}

/** Hidden at once, but only deleted on the server once the undo bar closes. */
export function deleteItem(item: TodoItem) {
  deletingTodo.add(item.id);
  patchItems(item.listId, (items) => items.filter((i) => i.id !== item.id));
  showUndo(`Deleted "${item.text}"`, {
    undo: () => {
      deletingTodo.delete(item.id);
      patchItems(item.listId, (items) => (items.some((i) => i.id === item.id) ? items : [...items, item]));
      void refresh(item.listId);
    },
    commit: () => {
      deletingTodo.delete(item.id);
      void attempt(item.listId, () => ignoreNotFound(api.deleteItem(item.id)));
    },
  });
}

export function clearDone(listId: number) {
  patchItems(listId, (items) => items.filter((i) => !i.done));
  void attempt(listId, () => api.clearDone(listId));
}

// ---------- repeating items ----------

export async function loadRepeats(listId: number) {
  try {
    const { repeats } = await api.repeats(listId);
    set((s) => ({ repeats: { ...s.repeats, [listId]: repeats } }));
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) set((s) => ({ lists: s.lists.filter((l) => l.id !== listId) }));
  }
}

/** Saves a new repeating item; one starting today (or earlier) also adds its first item to the list. */
export async function addRepeat(listId: number, fields: RepeatFields) {
  await api.addRepeat(listId, fields);
  await refresh(listId);
}

export async function updateRepeat(repeat: TodoRepeat, fields: Partial<RepeatFields>) {
  await api.updateRepeat(repeat.id, fields);
  await refresh(repeat.listId);
}

export async function deleteRepeat(repeat: TodoRepeat) {
  await ignoreNotFound(api.deleteRepeat(repeat.id));
  await refresh(repeat.listId);
}

export async function createList(title: string, shared: boolean) {
  const { list } = await api.createList(title, shared);
  set((s) => ({ lists: s.lists.some((l) => l.id === list.id) ? s.lists : [...s.lists, list] }));
  return list;
}

export async function updateList(id: number, patch: { title?: string; shared?: boolean }) {
  const { list } = await api.updateList(id, patch);
  set((s) => ({ lists: s.lists.map((l) => (l.id === id ? list : l)) }));
}

export async function deleteList(id: number) {
  await api.deleteList(id);
  set((s) => ({ lists: s.lists.filter((l) => l.id !== id) }));
}

// ---------- shopping ----------

/** Same as the server: case and spacing don't matter when matching names. */
export const nameKey = (text: string) => text.toLocaleLowerCase().replace(/\s+/g, ' ').trim();

export async function refreshShopping() {
  const [shop, past] = await Promise.all([api.shopping(), api.shoppingHistory()]);
  set({ shopping: shop.items.filter((i) => !deletingShopping.has(i.id)), history: past.items });
}

/** High first. */
export const priorityRank = (p: Priority) => (p === 'high' ? 0 : p === 'low' ? 2 : 1);

/** The manual order (across priorities), which is what moves change. */
const byPosition = (a: ShoppingItem, b: ShoppingItem) => a.position - b.position || a.id - b.id;

/** Same order as the server: open items by priority, each in their manual order, then bought ones, latest first. */
const sortShopping = (items: ShoppingItem[]) =>
  [...items].sort((a, b) =>
    a.bought !== b.bought
      ? a.bought ? 1 : -1
      : a.bought
        ? (b.boughtAt ?? 0) - (a.boughtAt ?? 0) || b.id - a.id
        : priorityRank(a.priority) - priorityRank(b.priority) || byPosition(a, b),
  );

function patchShopping(f: (items: ShoppingItem[]) => ShoppingItem[]) {
  set((s) => ({ shopping: sortShopping(f(s.shopping)) }));
}

async function attemptShopping(f: () => Promise<unknown>) {
  try {
    await f();
  } catch (e) {
    set({ error: e instanceof Error ? e.message : 'Something went wrong' });
  }
  void refreshShopping(); // the history changes too
}

/** Adds an item; the server reuses its labels from the last time it was bought. */
export async function addShopping(text: string, quantity = '') {
  const res = await api.addShopping(text, quantity);
  patchShopping((items) =>
    items.some((i) => i.id === res.item.id) ? items.map((i) => (i.id === res.item.id ? res.item : i)) : [...items, res.item],
  );
  if (res.existing) set({ error: `${res.item.text} is already on the list${quantity.trim() ? ', quantity updated' : ''}` });
  void refreshShopping();
  return res;
}

export function toggleBought(item: ShoppingItem) {
  const bought = !item.bought;
  patchShopping((items) => items.map((i) => (i.id === item.id ? { ...i, bought, boughtAt: bought ? Date.now() : null } : i)));
  void attemptShopping(() => api.updateShopping(item.id, { bought }));
  // The bought section is collapsed, so offer a quick way back.
  if (bought) showUndo(`Bought "${item.text}"`, { undo: () => toggleBought({ ...item, bought: true }) });
}

/**
 * Drops an item still to buy just after `afterId`, or, when it went to the top of what's shown (a label group or a
 * filtered view), just before `beforeId`, so it doesn't jump ahead of items that are hidden or in other groups.
 */
export function moveShopping(item: ShoppingItem, afterId: number | null, beforeId: number | null) {
  const open = store.get().shopping.filter((i) => !i.bought && i.id !== item.id).sort(byPosition);
  if (afterId === null && beforeId !== null) {
    const at = open.findIndex((i) => i.id === beforeId);
    afterId = at > 0 ? open[at - 1].id : null;
  }
  const position = positionAfter(open, afterId);
  patchShopping((items) => items.map((i) => (i.id === item.id ? { ...i, position } : i)));
  void attemptShopping(() => api.moveShopping(item.id, afterId));
}

export function editShopping(item: ShoppingItem, patch: { text?: string; labels?: string[]; quantity?: string; priority?: Priority }) {
  patchShopping((items) => items.map((i) => (i.id === item.id ? { ...i, ...patch } : i)));
  void attemptShopping(() => api.updateShopping(item.id, patch));
}

/** Hidden at once, but only deleted on the server once the undo bar closes. */
export function deleteShopping(item: ShoppingItem) {
  deletingShopping.add(item.id);
  patchShopping((items) => items.filter((i) => i.id !== item.id));
  showUndo(`Deleted "${item.text}"`, {
    undo: () => {
      deletingShopping.delete(item.id);
      patchShopping((items) => (items.some((i) => i.id === item.id) ? items : [...items, item]));
      void refreshShopping();
    },
    commit: () => {
      deletingShopping.delete(item.id);
      void attemptShopping(() => ignoreNotFound(api.deleteShopping(item.id)));
    },
  });
}

export function clearBought() {
  patchShopping((items) => items.filter((i) => !i.bought));
  void attemptShopping(() => api.clearBought());
}

/** Removes a name from the buying history, so it's no longer suggested. */
export function forgetShopping(text: string) {
  set((s) => ({ history: s.history.filter((h) => nameKey(h.text) !== nameKey(text)) }));
  void attemptShopping(() => api.forgetShopping(text));
}

export const clearError = () => set({ error: null });

// ---------- undo ----------

/** Items deleted here whose undo bar is still up: hidden, but not yet deleted on the server. */
const deletingTodo = new Set<number>();
const deletingShopping = new Set<number>();

const UNDO_MS = 6000;
let undoKey = 0;
let pending: { undo: () => void; commit?: () => void; timer: ReturnType<typeof setTimeout> } | null = null;

/** Shows the undo bar. A bar already showing closes first, so its change goes through. */
function showUndo(message: string, actions: { undo: () => void; commit?: () => void }) {
  closeUndo();
  pending = { ...actions, timer: setTimeout(closeUndo, UNDO_MS) };
  set({ undo: { key: ++undoKey, message } });
}

/** Closes the undo bar (timed out, swiped away or replaced) and lets the change go through. */
export function closeUndo() {
  const p = pending;
  pending = null;
  if (!p) return;
  clearTimeout(p.timer);
  set({ undo: null });
  p.commit?.();
}

export function undoLast() {
  const p = pending;
  pending = null;
  if (!p) return;
  clearTimeout(p.timer);
  set({ undo: null });
  p.undo();
}

// Leaving the app (or closing it) shouldn't leave a delete unsent.
document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && closeUndo());
window.addEventListener('pagehide', closeUndo);

/** Someone else deleting it first is fine. */
const ignoreNotFound = (p: Promise<unknown>) =>
  p.catch((e) => {
    if (!(e instanceof ApiError && e.status === 404)) throw e;
  });
