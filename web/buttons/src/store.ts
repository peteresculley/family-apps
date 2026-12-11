import { ApiError, goToLogin, signOut, type User } from '../../shared/api';
import { startLive } from '../../shared/live';
import { createStore } from '../../shared/store';
import { api, type Button, type ButtonFields, type Machine } from './api';

interface State {
  phase: 'loading' | 'ready';
  me: User | null;
  people: User[];
  /** Own buttons first (in their order), then the ones others shared. */
  buttons: Button[];
  /** This person's computers. */
  machines: Machine[];
  connected: boolean;
  error: string | null;
}

export const store = createStore<State>({ phase: 'loading', me: null, people: [], buttons: [], machines: [], connected: false, error: null });
export const useStore = store.use;
const set = store.set;

let stopLive: (() => void) | null = null;

export async function boot() {
  try {
    const { user } = await api.me();
    const [{ users }] = await Promise.all([api.users(), refresh()]);
    set({ phase: 'ready', me: user, people: users.filter((u) => !u.isBot) });
    stopLive?.();
    stopLive = startLive({
      onEvent: (evt) => evt.type === 'buttons.changed' && void refresh(),
      onReconnect: () => void refresh(),
      onStatus: (connected) => set({ connected }),
      onUnauthorized: () => void boot(),
    });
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

export async function refresh() {
  const { buttons, machines } = await api.all();
  set({ buttons, machines });
}

export const showError = (e: unknown) => set({ error: e instanceof Error ? e.message : String(e) });
export const clearError = () => set({ error: null });

/** Shows the press at once; the result comes back as a live update. */
export async function press(b: Button) {
  const startedAt = Date.now();
  set((s) => ({
    buttons: s.buttons.map((x) =>
      x.id === b.id
        ? { ...x, lastRun: { id: -1, buttonId: b.id, status: 'running', exitCode: null, output: null, pressedBy: s.me!.id, startedAt, finishedAt: null } }
        : x,
    ),
  }));
  try {
    await api.run(b.id);
  } catch (e) {
    showError(e);
  }
  await refresh();
}

export async function saveButton(id: number | null, f: ButtonFields) {
  if (id === null) await api.add(f);
  else await api.update(id, f);
  await refresh();
}

export async function deleteButton(id: number) {
  await api.remove(id);
  await refresh();
}

/** Moves one of my buttons one place earlier (-1) or later (+1) among mine. */
export async function shift(b: Button, dir: -1 | 1) {
  const mine = store.get().buttons.filter((x) => x.mine);
  const at = mine.findIndex((x) => x.id === b.id);
  const others = mine.filter((x) => x.id !== b.id);
  const to = at + dir;
  if (to < 0 || to >= mine.length) return;
  await api.move(b.id, to === 0 ? null : others[to - 1].id);
  await refresh();
}
