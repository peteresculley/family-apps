import { ApiError, goToLogin, signOut, type User } from '../../shared/api';
import { startLive } from '../../shared/live';
import { createStore } from '../../shared/store';
import { api, type Camera, type Child, type Cry, type Sleep, type SleepInput, type WakeLight } from './api';
import { cacheCameras, cachedCameras, nativeCameras, oldApk } from './camera';
import { findRelay, relayRemembered } from './laptopPlayer';

/** How much history is loaded: enough for the History tab's longest range. */
export const HISTORY_DAYS = 31;
const DAY = 86_400_000;

interface State {
  phase: 'loading' | 'ready';
  me: User | null;
  children: Child[];
  childId: number | null;
  sleeps: Record<number, Sleep[]>;
  /** Crying heard by the cameras over the loaded history, oldest first (not per child). */
  cries: Cry[];
  /** When each camera slot (0: not known which) was last heard crying live, by this device's clock. For CameraView. */
  heard: Record<number, number>;
  /** Every child's wake light (at most one each). */
  wakeLights: WakeLight[];
  connected: boolean;
  /** Both cameras, from this phone's copy until the server's arrives. */
  cameras: Camera[];
  /** The Tapo account's password hash the cameras are played with; null if not set (in the Family app). */
  tapoHash: string | null;
  /** Cameras can be watched here: in the Android app, or in a browser with the camera relay running. */
  cameraAvailable: boolean;
  error: string | null;
}

export const store = createStore<State>({
  phase: 'loading',
  me: null,
  children: [],
  childId: null,
  sleeps: {},
  cries: [],
  heard: {},
  wakeLights: [],
  connected: false,
  ...cachedCameras(),
  // An old APK gets the button too, which says to install the new one.
  cameraAvailable: nativeCameras || oldApk,
  error: null,
});
export const useStore = store.use;
const set = store.set;

/** How the pages are shown. Shared by all children, so a swipe to another child keeps it. Not remembered. */
const view = createStore({ range: 7, asTable: false, showCries: false });
export const useView = view.use;
export const setView = view.set;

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
  const { children } = await api.children();
  set({ me, children });
  const id = pickChild(children, Number(localStorage.getItem('childId')));
  // Before the page shows, which is empty without them. If it fails, boot() tries again.
  if (id !== null) await loadSleeps(id);
  rememberChild(id);
  set({ phase: 'ready' });
  // The others too, so their pages are there to swipe to.
  for (const c of children) if (c.id !== store.get().childId) void loadSleeps(c.id).catch(() => {});
  void loadCameras().catch(() => {});
  void loadCries().catch(() => {});
  void loadWakeLights().catch(() => {});
  if (!nativeCameras && relayRemembered()) void connectRelay().catch(() => {});
  stopLive?.();
  stopLive = startLive({
    onEvent: (evt) => {
      if (evt.type === 'sleep.changed') void refresh(evt.childId);
      if (evt.type === 'family.changed') void refresh();
      if (evt.type === 'cameras.changed') void loadCameras().catch(() => {});
      if (evt.type === 'cries.changed') {
        if (evt.cry) hear([evt.cry]);
        void loadCries().catch(() => {});
      }
    },
    onReconnect: () => {
      void refresh();
      void loadCries().catch(() => {});
      void loadCameras().catch(() => {});
    },
    onStatus: (connected) => set({ connected }),
    onUnauthorized: () => void boot(),
  });
}

const pickChild = (children: Child[], preferred: number | null) =>
  children.find((c) => c.id === preferred)?.id ?? children[0]?.id ?? null;

export function selectChild(id: number | null) {
  rememberChild(id);
  if (id !== null) void loadSleeps(id).catch(() => {});
}

function rememberChild(id: number | null) {
  set({ childId: id });
  if (id === null) localStorage.removeItem('childId');
  else localStorage.setItem('childId', String(id));
}

async function loadSleeps(childId: number) {
  const to = Date.now() + DAY;
  try {
    const { sleeps } = await api.sleeps(childId, to - (HISTORY_DAYS + 1) * DAY, to);
    set((s) => ({ sleeps: { ...s.sleeps, [childId]: sleeps } }));
  } catch (e) {
    if (!(e instanceof ApiError && e.status === 404)) throw e;
  }
}

/** Refetch children, and the sleeps of one child (or of all of them). */
export async function refresh(childId?: number) {
  const { children } = await api.children();
  const cur = store.get().childId;
  set({ children });
  void loadWakeLights().catch(() => {});
  const next = pickChild(children, cur);
  if (next !== cur) selectChild(next);
  await Promise.all(children.filter((c) => childId === undefined || c.id === childId).map((c) => loadSleeps(c.id)));
}

async function attempt<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    set({ error: e instanceof Error ? e.message : 'Something went wrong' });
    throw e;
  } finally {
    void refresh().catch(() => {});
  }
}

async function loadCries() {
  const to = Date.now() + DAY;
  const { cries, now } = await api.cries(to - (HISTORY_DAYS + 1) * DAY, to);
  // New ones from just now were missed while disconnected (the first time, they are just the history).
  if (latestCry !== null) hear(cries.filter((c) => c.at > now - 60_000));
  latestCry = Math.max(latestCry ?? 0, ...cries.map((c) => c.id));
  set({ cries });
}

/** The newest cry we know of; null until the history is loaded. */
let latestCry: number | null = null;

function hear(cries: Cry[]) {
  for (const c of cries) {
    if (c.id <= (latestCry ?? 0)) continue;
    latestCry = c.id;
    set((s) => ({ heard: { ...s.heard, [c.cameraSlot ?? 0]: Date.now() } }));
  }
}

export async function deleteCry(id: number) {
  set((s) => ({ cries: s.cries.filter((c) => c.id !== id) }));
  try {
    await api.deleteCry(id);
  } catch (e) {
    set({ error: e instanceof Error ? e.message : 'Something went wrong' });
  } finally {
    void loadCries().catch(() => {});
  }
}

export const addSleep = (childId: number, body: SleepInput) => attempt(() => api.addSleep(childId, body));
export const updateSleep = (id: number, patch: Partial<SleepInput>) => attempt(() => api.updateSleep(id, patch));
export const deleteSleep = (id: number) => attempt(() => api.deleteSleep(id));
/** Woke up now (from the camera view). */
export const wokeUp = (sleepId: number) => attempt(() => api.wokeUp(sleepId));
/** They didn't really wake up: opens the sleep again, with its end as a resettling. */
export const wasResettled = (sleepId: number) => attempt(() => api.resettled(sleepId));
export const addResettle = (sleepId: number, at: number) => attempt(() => api.addResettle(sleepId, at));
export const updateResettle = (id: number, at: number) => attempt(() => api.updateResettle(id, at));
export const deleteResettle = (id: number) => attempt(() => api.deleteResettle(id));

export async function loadWakeLights() {
  const { lights, devices } = await api.wakeLights();
  set({ wakeLights: lights });
  return devices;
}

export async function setWakeLight(childId: number, light: { deviceId: number; afterMin: number } | null) {
  const { lights } = await api.setWakeLight(childId, light ?? { deviceId: null });
  set({ wakeLights: lights });
}

function useCameras(cameras: Camera[], tapoHash: string | null) {
  cacheCameras(cameras, tapoHash);
  set({ cameras, tapoHash });
}

/** Looks for the camera relay on this computer (see laptopPlayer.ts); if it's there, the cameras can be watched. */
export async function connectRelay() {
  if (!(await findRelay())) return false;
  set({ cameraAvailable: true });
  await loadCameras();
  return true;
}

/** Fetches the camera addresses and the Tapo password hash. */
export async function loadCameras() {
  if (!store.get().cameraAvailable) return;
  const { cameras, tapoHash } = await api.cameras();
  useCameras(cameras, tapoHash);
}

export const clearError = () => set({ error: null });
