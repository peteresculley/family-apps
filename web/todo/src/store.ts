import { ApiError, goToLogin, signOut, type User } from '../../shared/api';
import { startLive } from '../../shared/live';
import { createStore } from '../../shared/store';
import { api, type TodoItem, type TodoList } from './api';

interface State {
  phase: 'loading' | 'ready';
  me: User | null;
  /** People (not bots), for assigning items. */
  people: User[];
  lists: TodoList[];
  /** Items per list, for lists that have been opened. */
  items: Record<number, TodoItem[]>;
  connected: boolean;
  error: string | null;
}

export const store = createStore<State>({
  phase: 'loading',
  me: null,
  people: [],
  lists: [],
  items: {},
  connected: false,
  error: null,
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
  stopLive?.();
  stopLive = null;
  void signOut();
}

async function enter(me: User) {
  const [{ lists }, { users }] = await Promise.all([api.lists(), api.users()]);
  set({ phase: 'ready', me, lists, people: users.filter((u) => !u.isBot) });
  stopLive?.();
  stopLive = startLive({
    onEvent: (evt) => evt.type === 'todo.changed' && void refresh(evt.listId),
    onReconnect: () => void refresh(),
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
}

export async function loadItems(listId: number) {
  try {
    const { items } = await api.items(listId);
    set((s) => ({ items: { ...s.items, [listId]: items } }));
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) set((s) => ({ lists: s.lists.filter((l) => l.id !== listId) }));
  }
}

/** Same order as the server: open items in the order they were added, then done items, newest first. */
const sortItems = (items: TodoItem[]) =>
  [...items].sort((a, b) =>
    a.done !== b.done ? (a.done ? 1 : -1) : a.done ? (b.doneAt ?? 0) - (a.doneAt ?? 0) : a.id - b.id,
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

export function editItem(item: TodoItem, text: string) {
  patchItems(item.listId, (items) => items.map((i) => (i.id === item.id ? { ...i, text } : i)));
  void attempt(item.listId, () => api.updateItem(item.id, { text }));
}

export function assignItem(item: TodoItem, assignedTo: number | null) {
  patchItems(item.listId, (items) => items.map((i) => (i.id === item.id ? { ...i, assignedTo } : i)));
  void attempt(item.listId, () => api.updateItem(item.id, { assignedTo }));
}

export function deleteItem(item: TodoItem) {
  patchItems(item.listId, (items) => items.filter((i) => i.id !== item.id));
  void attempt(item.listId, () => api.deleteItem(item.id));
}

export function clearDone(listId: number) {
  patchItems(listId, (items) => items.filter((i) => !i.done));
  void attempt(listId, () => api.clearDone(listId));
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

export const clearError = () => set({ error: null });
