import { trackOffline } from './track';

export interface User {
  id: number;
  username: string;
  displayName: string;
  isBot: boolean;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/** The connection broke off halfway through an answer. */
class CutOff extends Error {}

/**
 * The JSON in an API answer, or the error it says. Every answer has JSON, so one that can't be read was cut off: that is a
 * failure, never an empty answer. What was sent did get there, though, so it may well be saved.
 */
export async function readAnswer<T>(res: Response): Promise<T> {
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, data?.error ?? res.statusText);
  if (data === null) throw new CutOff('The connection broke off. Check if it was saved before trying again.');
  return data as T;
}

export async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  // Only looking is safe to do again; anything else could be done twice.
  const again = method === 'GET';
  for (let left = again ? 1 : 0; ; left--) {
    try {
      return await ask<T>(method, url, body);
    } catch (e) {
      if (!(e instanceof CutOff)) throw e;
      if (left > 0) continue;
      trackOffline(method, url);
      throw again ? new CutOff('The connection broke off. Try again in a moment.') : e;
    }
  }
}

async function ask<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    credentials: 'same-origin',
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }).catch((e) => {
    trackOffline(method, url);
    throw e;
  });
  return readAnswer<T>(res);
}

/** Sign-in endpoints, the same for every app. */
export const authApi = {
  me: () => request<{ user: User }>('GET', '/api/me'),
  users: () => request<{ users: User[] }>('GET', '/api/users'),
};

/** Cloudflare Access signs people in at /login (outside the apps), which then brings them back here. */
export function goToLogin(next = location.pathname) {
  location.replace(`/login?next=${encodeURIComponent(next)}`);
}

/**
 * Signs this device out of all the apps, or with `everywhere` all of this person's devices. Access must forget them too,
 * or signing in again wouldn't ask who it is.
 */
export async function signOut(everywhere = false) {
  try {
    await request('POST', '/api/sign-out', { everywhere });
  } catch (e) {
    if (!(e instanceof ApiError && e.status === 401)) {
      alert('Couldn’t sign out. Check the connection and try again.');
      return location.reload();
    }
  }
  if ('caches' in window) await caches.delete('attachments').catch(() => {});
  location.replace(`/cdn-cgi/access/logout?returnTo=${encodeURIComponent(`${location.origin}/`)}`);
}
