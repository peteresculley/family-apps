import type { Attachment, Conversation, Message, User } from './types';

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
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

export const api = {
  me: () => request<{ user: User }>('GET', '/api/me'),
  login: (username: string, password: string) =>
    request<{ user: User }>('POST', '/api/login', { username, password, device: navigator.userAgent }),
  logout: () => request('POST', '/api/logout'),
  users: () => request<{ users: User[] }>('GET', '/api/users'),
  conversations: () => request<{ conversations: Conversation[] }>('GET', '/api/conversations'),
  messages: (id: number, q: { before?: number; after?: number; limit?: number }) => {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) if (v !== undefined) params.set(k, String(v));
    return request<{ messages: Message[] }>('GET', `/api/conversations/${id}/messages?${params}`);
  },
  send: (id: number, body: { body: string; attachmentId?: string; clientId: string }) =>
    request<{ message: Message }>('POST', `/api/conversations/${id}/messages`, body),
  markRead: (id: number, messageId: number) => request('POST', `/api/conversations/${id}/read`, { messageId }),

  /** XHR instead of fetch so we get upload progress. */
  upload(file: File, onProgress: (p: number) => void): Promise<Attachment> {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/uploads');
      xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
      xhr.onload = () => {
        let data: any = {};
        try {
          data = JSON.parse(xhr.responseText);
        } catch {}
        if (xhr.status >= 200 && xhr.status < 300) resolve(data);
        else reject(new ApiError(xhr.status, data.error ?? 'Upload failed'));
      };
      xhr.onerror = () => reject(new ApiError(0, 'Network error'));
      const form = new FormData();
      form.append('file', file, file.name);
      xhr.send(form);
    });
  },
};

export const uploadUrl = (a: { id: string }, opts: { thumb?: boolean; download?: boolean } = {}) =>
  `/api/uploads/${a.id}${opts.thumb ? '?thumb=1' : opts.download ? '?download=1' : ''}`;
