import { authApi, request } from '../../shared/api';
import type { Relationship } from '../../../server/src/relationships';

export interface Member {
  id: number;
  name: string;
  relationship: Relationship;
  birthDate: string | null;
  userId: number | null;
}

export interface DailyItem {
  id: number;
  memberId: number;
  name: string;
  /** Local date it was added (YYYY-MM-DD); days before it aren't missed. */
  since: string;
  /** Checked off today: by whom (user id) and when. */
  done: { by: number | null; at: number } | null;
  /** The days of `days` it was checked off. */
  doneDates: string[];
  createdAt: number;
}

export interface Daily {
  /** Today in the family's time zone. */
  today: string;
  /** The last days, oldest first, ending today. */
  days: string[];
  /** When the next day (and a fresh list) starts. */
  nextDayAt: number;
  items: DailyItem[];
}

export const api = {
  ...authApi,
  members: () => request<{ members: Member[] }>('GET', '/api/family/members'),
  daily: () => request<Daily>('GET', '/api/daily'),
  addItem: (memberId: number, name: string) => request<{ item: DailyItem }>('POST', '/api/daily/items', { memberId, name }),
  updateItem: (id: number, f: { memberId?: number; name?: string }) => request<{ item: DailyItem }>('PATCH', `/api/daily/items/${id}`, f),
  setDone: (id: number, done: boolean, date?: string) => request<{ item: DailyItem }>('PUT', `/api/daily/items/${id}/done`, { done, date }),
  removeItem: (id: number) => request('DELETE', `/api/daily/items/${id}`),
};
