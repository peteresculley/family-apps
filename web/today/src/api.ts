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

/** Something to do on one day, from the calendar. */
export interface DailyEvent {
  id: number;
  memberId: number;
  name: string;
  /** Local date (YYYY-MM-DD). */
  date: string;
  done: { by: number | null; at: number } | null;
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
  /** What the calendar has for today. */
  events: DailyEvent[];
}

export interface HistoryItem {
  id: number;
  memberId: number;
  name: string;
  /** First and last day it was on the list; until is null while it still is. */
  since: string;
  until: string | null;
  /** The days of the range it was checked off. */
  doneDates: string[];
  /** Days in a row up to today (or yesterday, while today is open); 0 once removed. */
  streak: number;
  bestStreak: number;
}

export interface History {
  today: string;
  /** The range, oldest first, ending today. */
  days: string[];
  items: HistoryItem[];
}

export const api = {
  ...authApi,
  members: () => request<{ members: Member[] }>('GET', '/api/family/members'),
  daily: () => request<Daily>('GET', '/api/daily'),
  addItem: (memberId: number, name: string) => request<{ item: DailyItem }>('POST', '/api/daily/items', { memberId, name }),
  updateItem: (id: number, f: { memberId?: number; name?: string }) => request<{ item: DailyItem }>('PATCH', `/api/daily/items/${id}`, f),
  setDone: (id: number, done: boolean, date?: string) => request<{ item: DailyItem }>('PUT', `/api/daily/items/${id}/done`, { done, date }),
  events: (from: string, to: string) => request<{ events: DailyEvent[] }>('GET', `/api/daily/events?from=${from}&to=${to}`),
  addEvent: (f: { memberId: number; name: string; date: string }) => request<{ event: DailyEvent }>('POST', '/api/daily/events', f),
  updateEvent: (id: number, f: { memberId?: number; name?: string; date?: string }) => request<{ event: DailyEvent }>('PATCH', `/api/daily/events/${id}`, f),
  setEventDone: (id: number, done: boolean) => request<{ event: DailyEvent }>('PUT', `/api/daily/events/${id}/done`, { done }),
  removeEvent: (id: number) => request('DELETE', `/api/daily/events/${id}`),
  history: (days: number) => request<History>('GET', `/api/daily/history?days=${days}`),
  removeItem: (id: number) => request('DELETE', `/api/daily/items/${id}`),
};
