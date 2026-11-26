import { isNativeApp } from './native';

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
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error ?? res.statusText);
  return data as T;
}

/** Sign-in endpoints, the same for every app. */
export const authApi = {
  me: () => request<{ user: User }>('GET', '/api/me'),
  login: (username: string, password: string) =>
    request<{ user: User }>('POST', '/api/login', { username, password, device: navigator.userAgent }),
  logout: () => request('POST', '/api/logout'),
  users: () => request<{ users: User[] }>('GET', '/api/users'),
};

/**
 * Sign-in happens on the page at /, outside the apps. Send the user there and have it bring them
 * back here afterwards.
 */
export function goToLogin() {
  location.replace(`/?next=${encodeURIComponent(location.pathname)}`);
}

/**
 * Sign out on this device (all apps share the session) and land on the sign-in page. In an Android app,
 * which only shows its own app, signing in again comes back here.
 */
export async function signOut() {
  await authApi.logout().catch(() => {});
  if ('caches' in window) await caches.delete('attachments').catch(() => {});
  const base = import.meta.env.BASE_URL;
  location.replace(isNativeApp && base !== '/' ? `/?next=${encodeURIComponent(base)}` : '/');
}
