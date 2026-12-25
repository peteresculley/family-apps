import { ApiError, goToLogin, signOut, type User } from '../../shared/api';
import { startLive } from '../../shared/live';
import { createStore } from '../../shared/store';
import { api, type Daily, type DailyEvent, type DailyItem, type Member } from './api';

interface State {
  phase: 'loading' | 'ready';
  me: User | null;
  /** Everyone with a sign-in, to say who checked something off. */
  people: User[];
  members: Member[];
  daily: Daily | null;
  /** Goes up with every change someone makes, so the Calendar and History tabs know to reload. */
  changes: number;
  connected: boolean;
  error: string | null;
}

export const store = createStore<State>({ phase: 'loading', me: null, people: [], members: [], daily: null, changes: 0, connected: false, error: null });
export const useStore = store.use;
const set = store.set;

let stopLive: (() => void) | null = null;
let dayTimer: ReturnType<typeof setTimeout> | undefined;

export async function boot() {
  try {
    const { user } = await api.me();
    const [{ users }] = await Promise.all([api.users(), loadMembers(), loadDaily()]);
    set({ phase: 'ready', me: user, people: users.filter((u) => !u.isBot) });
    stopLive?.();
    stopLive = startLive({
      onEvent: (evt) => {
        if (evt.type === 'daily.changed') void loadDaily().catch(() => {});
        if (evt.type === 'family.changed') void Promise.all([loadMembers(), loadDaily()]).catch(() => {});
        if (evt.type === 'daily.changed' || evt.type === 'family.changed') set((s) => ({ changes: s.changes + 1 }));
      },
      onReconnect: () => {
        void Promise.all([loadMembers(), loadDaily()]).catch(() => {});
        set((s) => ({ changes: s.changes + 1 }));
      },
      onStatus: (connected) => set({ connected }),
      onUnauthorized: () => void boot(),
    });
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) goToLogin();
    else setTimeout(boot, 3000); // offline or server down: keep trying
  }
}

// A phone that slept through midnight: show the new day as soon as it is looked at.
document.addEventListener('visibilitychange', () => {
  const d = store.get().daily;
  if (document.visibilityState === 'visible' && d && Date.now() >= d.nextDayAt) void loadDaily().catch(() => {});
});

export function logout() {
  stopLive?.();
  stopLive = null;
  void signOut();
}

export const showError = (e: unknown) => set({ error: e instanceof Error ? e.message : String(e) });
export const clearError = () => set({ error: null });

async function loadMembers() {
  set({ members: (await api.members()).members });
}

export async function loadDaily() {
  const daily = await api.daily();
  set({ daily });
  // At midnight the list starts over.
  clearTimeout(dayTimer);
  dayTimer = setTimeout(() => void loadDaily().catch(() => {}), Math.max(1000, daily.nextDayAt - Date.now() + 1000));
}

const putItem = (item: DailyItem) =>
  set((s) => (s.daily ? { daily: { ...s.daily, items: s.daily.items.map((i) => (i.id === item.id ? item : i)) } } : {}));

/** Checks an item off or not, showing it at once. */
export async function toggle(item: DailyItem) {
  const d = store.get().daily!;
  const done = !item.done;
  putItem({
    ...item,
    done: done ? { by: store.get().me?.id ?? null, at: Date.now() } : null,
    doneDates: done ? [...item.doneDates, d.today] : item.doneDates.filter((x) => x !== d.today),
  });
  try {
    putItem((await api.setDone(item.id, done)).item);
  } catch (e) {
    showError(e);
    await loadDaily().catch(() => {});
  }
}

export async function saveItem(id: number | null, memberId: number, name: string) {
  if (id === null) await api.addItem(memberId, name);
  else await api.updateItem(id, { memberId, name });
  await loadDaily();
}

export async function removeItem(id: number) {
  await api.removeItem(id);
  await loadDaily();
}

// ---------- the calendar ----------

/** Reloads today's list, and has the Calendar tab reload. */
async function eventsChanged() {
  set((s) => ({ changes: s.changes + 1 }));
  await loadDaily();
}

export async function toggleEvent(event: DailyEvent) {
  const done = !event.done;
  // On today's list it shows at once.
  set((s) =>
    s.daily
      ? { daily: { ...s.daily, events: s.daily.events.map((e) => (e.id === event.id ? { ...e, done: done ? { by: s.me?.id ?? null, at: Date.now() } : null } : e)) } }
      : {},
  );
  try {
    await api.setEventDone(event.id, done);
  } catch (e) {
    showError(e);
  }
  await eventsChanged().catch(() => {});
}

export async function saveEvent(id: number | null, f: { memberId: number; name: string; date: string }) {
  if (id === null) await api.addEvent(f);
  else await api.updateEvent(id, f);
  await eventsChanged();
}

export async function removeEvent(id: number) {
  await api.removeEvent(id);
  await eventsChanged();
}
