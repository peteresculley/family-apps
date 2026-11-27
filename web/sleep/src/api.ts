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
}

export interface Camera {
  slot: 1 | 2;
  name: string;
  /** RTSP address with the camera's password, or '' if not set up. */
  url: string;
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
  cameras: () => request<{ cameras: Camera[] }>('GET', '/api/sleep/cameras'),
  setCamera: (slot: 1 | 2, body: { name: string; url: string }) =>
    request<{ cameras: Camera[] }>('PUT', `/api/sleep/cameras/${slot}`, body),
};
