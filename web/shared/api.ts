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

export async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    credentials: 'same-origin',
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }).catch((e) => {
    trackOffline(method, url);
    throw e;
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error ?? res.statusText);
  return data as T;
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
