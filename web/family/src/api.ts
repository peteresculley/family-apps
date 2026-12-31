import { authApi, request } from '../../shared/api';
import type { LightStateLike } from '../../../server/src/lightText';
import type { MealItem, MealTime, MealTotal, Nutrition } from '../../../server/src/nutrition';
import type { Relationship } from '../../../server/src/relationships';

export type { Relationship };

export interface Member {
  id: number;
  name: string;
  /** Seen from our children; 'child' = one of our children, whom Sleep tracks. */
  relationship: Relationship;
  birthDate: string | null;
  /** The sign-in of this person, else null. */
  userId: number | null;
  createdAt: number;
}

export type MemberFields = Pick<Member, 'name' | 'relationship' | 'birthDate' | 'userId'>;

export interface Camera {
  slot: 1 | 2;
  name: string;
  /** The camera's IP address on the home network, or '' if not set up. */
  host: string;
}

/** The cameras, and the Tapo account's password as the cameras check it (SHA-256), which they are played with. */
export interface CameraSetup {
  cameras: Camera[];
  tapoHash: string | null;
}

export type LightState = LightStateLike;
export type LightChange = Partial<{ on: boolean; brightness: number; hue: number; saturation: number; colorTemp: number }>;

export interface Light {
  id: number;
  name: string;
  model: string;
  hubId: number | null;
  hubName: string | null;
  /** Its home helper is connected now, so what we know is current. */
  watched: boolean;
  /** It answered the latest reading. */
  reachable: boolean;
  state: LightState | null;
  seenAt: number | null;
  createdAt: number;
}

export interface LightEvent {
  id: number;
  at: number;
  /** unreachable: it didn't answer its helper; unwatched: the helper was offline. */
  kind: 'state' | 'unreachable' | 'unwatched';
  state: LightState | null;
  /** 'app': someone in the apps, 'wake': a child's wake light, '': outside the apps. */
  cause: '' | 'app' | 'wake';
  byName: string | null;
  childName: string | null;
}

/** A computer at home running the home devices helper. */
export interface Hub {
  id: number;
  name: string;
  online: boolean;
  lastSeenAt: number | null;
  addedBy: number | null;
  devices: number;
  createdAt: number;
}

/** One person on the Map, as their phone last said (worker/src/location.ts). */
export interface PersonLocation {
  userId: number;
  name: string;
  paused: boolean;
  /** The Family app on a phone reports for them. */
  phone: boolean;
  /** Their phone can be asked for a fresh fix. */
  askable: boolean;
  /** When their phone last reported anything (fix or heartbeat). */
  contactAt: number | null;
  fix: { lat: number; lng: number; accuracy: number; at: number } | null;
  battery: number | null;
  charging: boolean | null;
  moving: boolean | null;
}

export type LocationView =
  | { allowed: false }
  | { allowed: true; now: number; people: PersonLocation[]; myPhone: { createdAt: number; lastUsedAt: number | null } | null };

export interface Song {
  id: string;
  title: string;
  artist: string;
  /** Where it is in the device's music folder, '' at the top. */
  folder: string;
  /** Seconds; 0 when unknown. */
  duration: number;
}

/** A device that plays its own songs (worker/src/music.ts). */
export interface Player {
  id: number;
  name: string;
  online: boolean;
  lastSeenAt: number | null;
  songs: number;
  /** When its songs last changed. */
  songsAt: number | null;
  /** The song playing or paused. */
  song: Song | null;
  playing: boolean;
  /** Seconds into the song when the server answered. */
  position: number;
  /** 0–100 */
  volume: number | null;
  /** When a song ends: on to the next one. */
  autoplay: boolean;
  /** When a song ends: play it again (goes before autoplay). */
  repeat: boolean;
  error: string | null;
}

/** What one person ate at one meal (worker/src/meals.ts). */
export interface Meal {
  id: number;
  memberId: number;
  /** Local date (YYYY-MM-DD). */
  date: string;
  meal: MealTime;
  /** When they started eating, local time (HH:MM); null: not known. */
  time: string | null;
  description: string;
  items: MealItem[];
}

export interface MealList {
  today: string;
  /** When the next day starts. */
  nextDayAt: number;
  from: string;
  to: string;
  /** Whether there is anything from before `from`. */
  earlier: boolean;
  meals: Meal[];
}

export interface DishVersion {
  version: number;
  /** The first local date it was made this way; null: from the start. */
  since: string | null;
  change: string;
  portion: string;
  /** What is in one portion. */
  items: MealItem[];
  nutrition: Nutrition;
  times: number;
  lastDate: string | null;
}

/** A dish in the catalog (worker/src/dishes.ts). */
export interface Dish {
  id: number;
  name: string;
  aliases: string[];
  notes: string;
  /** No longer in the catalog, but still in old meals. */
  removed: boolean;
  /** The newest first; that is how we make it now. */
  versions: DishVersion[];
  times: number;
  lastDate: string | null;
}

interface DishAbout {
  name: string;
  aliases: string[];
  notes: string;
}
interface DishContent {
  portion: string;
  items: MealItem[];
}

export type PlayerCommand =
  | { action: 'play'; song: string; queue: string[] }
  | { action: 'pause' | 'resume' | 'refresh' }
  | { action: 'autoplay' | 'repeat'; on: boolean }
  | { action: 'seek'; position: number }
  | { action: 'volume'; volume: number };

const query = (q: Record<string, string | number | undefined>) => {
  const given = Object.entries(q).filter(([, v]) => v !== undefined) as [string, string | number][];
  return given.length ? `?${new URLSearchParams(given.map(([k, v]) => [k, String(v)]))}` : '';
};

export const api = {
  ...authApi,
  members: () => request<{ members: Member[] }>('GET', '/api/family/members'),
  addMember: (f: MemberFields) => request<{ member: Member }>('POST', '/api/family/members', f),
  updateMember: (id: number, f: Partial<MemberFields>) => request<{ member: Member }>('PATCH', `/api/family/members/${id}`, f),
  removeMember: (id: number) => request('DELETE', `/api/family/members/${id}`),
  cameras: () => request<CameraSetup>('GET', '/api/devices/cameras'),
  setCamera: (slot: 1 | 2, body: { name: string; host: string }) => request<CameraSetup>('PUT', `/api/devices/cameras/${slot}`, body),
  /** The Tapo account's password, hashed here ('' removes it). */
  setTapoHash: (hash: string) => request<CameraSetup>('PUT', '/api/devices/tapo', { hash }),
  lights: () => request<{ lights: Light[] }>('GET', '/api/devices/lights'),
  setLight: (id: number, change: LightChange) => request<{ light: Light }>('POST', `/api/devices/lights/${id}`, change),
  forgetLight: (id: number) => request('DELETE', `/api/devices/lights/${id}`),
  lightEvents: (id: number, from: number, to: number) =>
    request<{ events: LightEvent[]; before: LightEvent | null }>('GET', `/api/devices/lights/${id}/events?from=${from}&to=${to}`),
  hubs: () => request<{ hubs: Hub[] }>('GET', '/api/devices/hubs'),
  addHub: (name: string) => request<{ hub: Hub; token: string }>('POST', '/api/devices/hubs', { name }),
  renameHub: (id: number, name: string) => request<{ hub: Hub }>('PATCH', `/api/devices/hubs/${id}`, { name }),
  newHubToken: (id: number) => request<{ hub: Hub; token: string }>('POST', `/api/devices/hubs/${id}/token`),
  removeHub: (id: number) => request('DELETE', `/api/devices/hubs/${id}`),
  players: () => request<{ players: Player[] }>('GET', '/api/music/players'),
  songs: (id: number) => request<{ songs: Song[]; songsAt: number | null }>('GET', `/api/music/players/${id}/songs`),
  control: (id: number, command: PlayerCommand) => request<{ player: Player }>('POST', `/api/music/players/${id}/do`, command),
  addPlayer: (name: string) => request<{ player: Player; token: string }>('POST', '/api/music/players', { name }),
  renamePlayer: (id: number, name: string) => request<{ player: Player }>('PATCH', `/api/music/players/${id}`, { name }),
  newPlayerToken: (id: number) => request<{ player: Player; token: string }>('POST', `/api/music/players/${id}/token`),
  removePlayer: (id: number) => request('DELETE', `/api/music/players/${id}`),
  /** From one local date to another, both included; without them, today. Of one person, or of everyone. */
  meals: (q: { from?: string; to?: string; member?: number }) => request<MealList>('GET', `/api/meals${query(q)}`),
  mealTotals: (q: { from: string; to?: string; member?: number }) =>
    request<{ today: string; from: string; to: string; totals: MealTotal[] }>('GET', `/api/meals/totals${query(q)}`),
  dishes: () => request<{ dishes: Dish[] }>('GET', '/api/dishes'),
  dish: (id: number) => request<{ dish: Dish }>('GET', `/api/dishes/${id}`),
  addDish: (d: DishAbout & DishContent) => request<{ dish: Dish }>('POST', '/api/dishes', d),
  /** Counts for every meal that had this version. */
  correctDish: (id: number, d: DishAbout & DishContent & { version: number }) => request<{ dish: Dish }>('PATCH', `/api/dishes/${id}`, d),
  newDishVersion: (id: number, d: DishContent & { change: string }) => request<{ dish: Dish }>('POST', `/api/dishes/${id}/versions`, d),
  removeDish: (id: number) => request('DELETE', `/api/dishes/${id}`),
  removeDishVersion: (id: number, version: number) => request('DELETE', `/api/dishes/${id}/versions/${version}`),
  location: () => request<LocationView>('GET', '/api/location'),
  pauseLocation: (paused: boolean) => request<{ people: PersonLocation[] }>('POST', '/api/location/pause', { paused }),
  refreshLocation: () => request<{ asked: number }>('POST', '/api/location/refresh'),
  newPhone: () => request<{ secret: string }>('POST', '/api/location/phone'),
  removePhone: () => request('DELETE', '/api/location/phone'),
};
