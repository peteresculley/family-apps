import { ApiError, goToLogin, signOut, type User } from '../../shared/api';
import { startLive } from '../../shared/live';
import { createStore } from '../../shared/store';
import { api, type Camera, type CameraSetup, type Hub, type Light, type LightChange, type LocationView, type Member, type MemberFields, type Player, type PlayerCommand } from './api';
import { keepReportAddress, locationPlugin } from './phone';

interface State {
  phase: 'loading' | 'ready';
  me: User | null;
  /** Everyone with a sign-in (not bots), to link family members to. */
  people: User[];
  members: Member[];
  lights: Light[];
  hubs: Hub[];
  cameras: Camera[];
  /** Whether the Tapo account's password is saved (the cameras can't play without it). */
  tapoSet: boolean;
  /** Lights waiting for their helper's answer. */
  busy: number[];
  /** The Map; { allowed: false } for people who don't share locations (no Map tab). */
  location: LocationView | null;
  /** The devices that play music, as they were at playersAt (performance.now()), from which the seconds count on. */
  players: Player[];
  playersAt: number;
  /** Counts up when a meal changed, or may have: what the Meals pages show is asked for again. */
  mealChanges: number;
  connected: boolean;
  error: string | null;
}

export const store = createStore<State>({
  phase: 'loading',
  me: null,
  people: [],
  members: [],
  lights: [],
  hubs: [],
  cameras: [],
  tapoSet: false,
  busy: [],
  location: null,
  players: [],
  playersAt: 0,
  mealChanges: 0,
  connected: false,
  error: null,
});
export const useStore = store.use;
const set = store.set;

let stopLive: (() => void) | null = null;

export async function boot() {
  try {
    const { user } = await api.me();
    const [{ users }] = await Promise.all([api.users(), loadMembers(), loadDevices(), loadCameras(), loadLocation(), loadPlayers()]);
    void keepReportAddress();
    void refreshSongs();
    set({ phase: 'ready', me: user, people: users.filter((u) => !u.isBot) });
    stopLive?.();
    stopLive = startLive({
      onEvent: (evt) => {
        if (evt.type === 'family.changed') void loadMembers().catch(() => {});
        if (evt.type === 'meals.changed') mealsMayHaveChanged();
        if (evt.type === 'devices.changed') void loadDevices().catch(() => {});
        if (evt.type === 'cameras.changed') void loadCameras().catch(() => {});
        if (evt.type === 'music.changed') void loadPlayers().catch(() => {});
        if (evt.type === 'location.changed') void loadLocation().catch(() => {});
      },
      onReconnect: () => {
        mealsMayHaveChanged();
        void Promise.all([loadMembers(), loadDevices(), loadCameras(), loadLocation(), loadPlayers()]).catch(() => {});
      },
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

export const showError = (e: unknown) => set({ error: e instanceof Error ? e.message : String(e) });
export const clearError = () => set({ error: null });

export const mealsMayHaveChanged = () => set((s) => ({ mealChanges: s.mealChanges + 1 }));

export async function loadMembers() {
  set({ members: (await api.members()).members });
}

export async function loadDevices() {
  const [{ lights }, { hubs }] = await Promise.all([api.lights(), api.hubs()]);
  set({ lights, hubs });
}

export async function loadCameras() {
  setCameras(await api.cameras());
}

export async function loadLocation() {
  set({ location: await api.location() });
}

let playersAsked = 0;
export async function loadPlayers() {
  const n = ++playersAsked;
  const { players } = await api.players();
  // Several can be on their way at once; only the latest one asked for counts.
  if (n === playersAsked) set({ players, playersAt: performance.now() });
}

/** Has the music devices look for new songs. They also look by themselves, but only once a minute. */
async function refreshSongs() {
  await loadPlayers().catch(() => {});
  // One that doesn't answer is nothing to bother anyone with.
  await Promise.all(store.get().players.map((p) => p.online && api.control(p.id, { action: 'refresh' }).then(loadPlayers).catch(() => {})));
}
// Each time the app is opened again (the first time: boot).
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && store.get().phase === 'ready') void refreshSongs();
});

/** Has a music device do something; what it does then comes back at once, and to everyone else as an event. */
export async function control(id: number, command: PlayerCommand) {
  try {
    await api.control(id, command);
  } catch (e) {
    showError(e);
  }
  await loadPlayers().catch(() => {});
}

/** Pauses or resumes sharing my location, on the server (which tells my phone) and on this phone at once. */
export async function setSharingPaused(paused: boolean) {
  const { people } = await api.pauseLocation(paused);
  set((s) => (s.location?.allowed ? { location: { ...s.location, people } } : {}));
  await locationPlugin?.setPaused({ paused }).catch(() => {});
}

export async function saveMember(id: number | null, f: MemberFields) {
  if (id === null) await api.addMember(f);
  else await api.updateMember(id, f);
  await loadMembers();
}

export async function removeMember(id: number) {
  await api.removeMember(id);
  await loadMembers();
}

const setCameras = ({ cameras, tapoHash }: CameraSetup) => set({ cameras, tapoSet: !!tapoHash });

export async function saveCamera(slot: 1 | 2, body: { name: string; host: string }) {
  setCameras(await api.setCamera(slot, body));
}

/** Saves the Tapo account's password, as the cameras check it: SHA-256, upper case hex. Only the hash is sent. */
export async function saveTapoPassword(password: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(password));
  const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
  setCameras(await api.setTapoHash(hash));
}

/** Changes a light, showing the change at once; the helper's answer (or why not) follows. */
export async function changeLight(l: Light, change: LightChange) {
  set((s) => ({
    busy: [...s.busy, l.id],
    lights: s.lights.map((x) => (x.id === l.id && x.state ? { ...x, state: { ...x.state, ...withMode(change) } } : x)),
  }));
  try {
    const { light } = await api.setLight(l.id, change);
    set((s) => ({ lights: s.lights.map((x) => (x.id === l.id ? light : x)) }));
  } catch (e) {
    showError(e);
    await loadDevices().catch(() => {});
  } finally {
    set((s) => ({ busy: s.busy.filter((id) => id !== l.id) }));
  }
}

/** A colour clears the white and the other way round, as on the bulb. */
const withMode = (c: LightChange) =>
  c.hue !== undefined ? { ...c, colorTemp: null } : c.colorTemp !== undefined ? { ...c, hue: null, saturation: null } : c;
