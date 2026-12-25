import { authApi, request } from '../../shared/api';

export interface Child {
  id: number;
  name: string;
  birthDate: string | null;
  createdAt: number;
}

export interface Sleep {
  id: number;
  childId: number;
  startAt: number;
  /** null while asleep */
  endAt: number | null;
  note: string;
  createdBy: number | null;
  /** When the wake light was switched on for this sleep, else null. */
  wakeLightAt: number | null;
  /** When they half woke and were settled again, oldest first: the sleep went on. */
  resettles: Resettle[];
}

export interface Resettle {
  id: number;
  at: number;
}

/** A child's wake light: a light at home (Family app → Devices) turned on once a nap has lasted afterMin minutes. */
export interface WakeLight {
  childId: number;
  deviceId: number;
  deviceName: string;
  afterMin: number;
  setBy: number | null;
}

export interface WakeLightDevice {
  id: number;
  name: string;
  /** Its home helper is connected now. */
  watched: boolean;
}

export interface Camera {
  slot: 1 | 2;
  name: string;
  /** The camera's IP address on the home network, or '' if not set up. */
  host: string;
}

/** A camera heard crying (forwarded from a phone's camera-app notification). */
export interface Cry {
  id: number;
  at: number;
  cameraSlot: 1 | 2 | null;
  cameraName: string | null;
  reportedBy: number | null;
}

/** This person's cry token, without the token itself. */
export interface CryTokenInfo {
  createdAt: number;
  lastUsedAt: number | null;
}

export type SleepInput = { startAt: number; endAt: number | null; note?: string };

export const api = {
  ...authApi,
  children: () => request<{ children: Child[] }>('GET', '/api/sleep/children'),
  sleeps: (childId: number, from: number, to: number) =>
    request<{ sleeps: Sleep[] }>('GET', `/api/sleep/children/${childId}/sleeps?from=${from}&to=${to}`),
  addSleep: (childId: number, body: SleepInput) => request<{ sleep: Sleep }>('POST', `/api/sleep/children/${childId}/sleeps`, body),
  updateSleep: (id: number, patch: Partial<SleepInput>) => request<{ sleep: Sleep }>('PATCH', `/api/sleep/sleeps/${id}`, patch),
  deleteSleep: (id: number) => request('DELETE', `/api/sleep/sleeps/${id}`),
  wokeUp: (id: number) => request<{ sleep: Sleep }>('POST', `/api/sleep/sleeps/${id}/woke-up`),
  resettled: (id: number) => request<{ sleep: Sleep }>('POST', `/api/sleep/sleeps/${id}/resettled`),
  addResettle: (sleepId: number, at: number) => request<{ sleep: Sleep }>('POST', `/api/sleep/sleeps/${sleepId}/resettles`, { at }),
  updateResettle: (id: number, at: number) => request<{ sleep: Sleep }>('PATCH', `/api/sleep/resettles/${id}`, { at }),
  deleteResettle: (id: number) => request('DELETE', `/api/sleep/resettles/${id}`),
  cries: (from: number, to: number) => request<{ cries: Cry[]; now: number }>('GET', `/api/sleep/cries?from=${from}&to=${to}`),
  deleteCry: (id: number) => request('DELETE', `/api/sleep/cries/${id}`),
  cryToken: () => request<{ token: CryTokenInfo | null }>('GET', '/api/sleep/cry-token'),
  newCryToken: () => request<{ secret: string; token: CryTokenInfo }>('POST', '/api/sleep/cry-token'),
  deleteCryToken: () => request('DELETE', '/api/sleep/cry-token'),
  wakeLights: () => request<{ lights: WakeLight[]; devices: WakeLightDevice[] }>('GET', '/api/sleep/wake-lights'),
  setWakeLight: (childId: number, body: { deviceId: number; afterMin: number } | { deviceId: null }) =>
    request<{ lights: WakeLight[] }>('PUT', `/api/sleep/children/${childId}/wake-light`, body),
  // The cameras are set up in the Family app (Devices).
  // With the Tapo account's password as the cameras check it (SHA-256), which they are played with.
  cameras: () => request<{ cameras: Camera[]; tapoHash: string | null }>('GET', '/api/devices/cameras'),
};
