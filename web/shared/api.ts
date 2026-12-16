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
  users: () => request<{ users: User[] }>('GET', '/api/users'),
};

/** Cloudflare Access signs people in at /login (outside the apps), which then brings them back here. */
export function goToLogin(next = location.pathname) {
  location.replace(`/login?next=${encodeURIComponent(next)}`);
}

/** Sign out on this device: all apps, and anything else this family's Access guards. */
export async function signOut() {
  if ('caches' in window) await caches.delete('attachments').catch(() => {});
  location.replace('/cdn-cgi/access/logout');
}
