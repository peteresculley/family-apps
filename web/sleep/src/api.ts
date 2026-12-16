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
}

/** A child's wake light: a Buttons button pressed once a nap has lasted afterMin minutes. */
export interface WakeLight {
  childId: number;
  buttonId: number;
  buttonLabel: string;
  afterMin: number;
  setBy: number;
}

export interface WakeLightButton {
  id: number;
  label: string;
  machineName: string;
}

export interface Camera {
  slot: 1 | 2;
  name: string;
  /** RTSP address with the camera's password, or '' if not set up. */
  url: string;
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
  createChild: (body: { name: string; birthDate: string | null }) =>
    request<{ child: Child }>('POST', '/api/sleep/children', body),
  updateChild: (id: number, patch: { name?: string; birthDate?: string | null }) =>
    request<{ child: Child }>('PATCH', `/api/sleep/children/${id}`, patch),
  deleteChild: (id: number) => request('DELETE', `/api/sleep/children/${id}`),
  sleeps: (childId: number, from: number, to: number) =>
    request<{ sleeps: Sleep[] }>('GET', `/api/sleep/children/${childId}/sleeps?from=${from}&to=${to}`),
  addSleep: (childId: number, body: SleepInput) => request<{ sleep: Sleep }>('POST', `/api/sleep/children/${childId}/sleeps`, body),
  updateSleep: (id: number, patch: Partial<SleepInput>) => request<{ sleep: Sleep }>('PATCH', `/api/sleep/sleeps/${id}`, patch),
  deleteSleep: (id: number) => request('DELETE', `/api/sleep/sleeps/${id}`),
  cries: (from: number, to: number) => request<{ cries: Cry[]; now: number }>('GET', `/api/sleep/cries?from=${from}&to=${to}`),
  deleteCry: (id: number) => request('DELETE', `/api/sleep/cries/${id}`),
  cryToken: () => request<{ token: CryTokenInfo | null }>('GET', '/api/sleep/cry-token'),
  newCryToken: () => request<{ secret: string; token: CryTokenInfo }>('POST', '/api/sleep/cry-token'),
  deleteCryToken: () => request('DELETE', '/api/sleep/cry-token'),
  wakeLights: () => request<{ lights: WakeLight[]; buttons: WakeLightButton[] }>('GET', '/api/sleep/wake-lights'),
  setWakeLight: (childId: number, body: { buttonId: number; afterMin: number } | { buttonId: null }) =>
    request<{ lights: WakeLight[] }>('PUT', `/api/sleep/children/${childId}/wake-light`, body),
  cameras: () => request<{ cameras: Camera[] }>('GET', '/api/sleep/cameras'),
  setCamera: (slot: 1 | 2, body: { name: string; url: string }) =>
    request<{ cameras: Camera[] }>('PUT', `/api/sleep/cameras/${slot}`, body),
};
