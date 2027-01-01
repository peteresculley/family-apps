import { ApiError, authApi, request } from '../../shared/api';
import { decode, shrink } from '../../shared/pictures';
import type { Attachment, Conversation, Message } from './types';

export { ApiError };

export const api = {
  ...authApi,
  conversations: () => request<{ conversations: Conversation[] }>('GET', '/api/conversations'),
  messages: (id: number, q: { before?: number; after?: number; limit?: number }) => {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) if (v !== undefined) params.set(k, String(v));
    return request<{ messages: Message[] }>('GET', `/api/conversations/${id}/messages?${params}`);
  },
  send: (id: number, body: { body: string; attachmentId?: string; clientId: string }) =>
    request<{ message: Message }>('POST', `/api/conversations/${id}/messages`, body),
  markRead: (id: number, messageId: number) => request('POST', `/api/conversations/${id}/read`, { messageId }),

  pushKey: () => request<{ key: string }>('GET', '/api/push/key'),
  subscribe: (sub: PushSubscriptionJSON) => request('POST', '/api/push/subscriptions', sub),

  /** XHR instead of fetch so we get upload progress. */
  async upload(file: File, onProgress: (p: number) => void): Promise<Attachment> {
    const form = new FormData();
    form.append('file', file, file.name);
    const picture = await decode(file);
    const thumb = picture && (await shrink(picture, 640, 'inside'));
    if (thumb) {
      form.append('thumb', thumb);
      form.append('width', String(picture.width));
      form.append('height', String(picture.height));
    }
    picture?.close();
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/uploads');
      xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
      xhr.onload = () => {
        let data: any = null;
        try {
          data = JSON.parse(xhr.responseText);
        } catch {}
        if (xhr.status >= 200 && xhr.status < 300 && data) resolve(data);
        else reject(new ApiError(xhr.status, data?.error ?? 'Upload failed'));
      };
      xhr.onerror = () => reject(new ApiError(0, 'Network error'));
      xhr.send(form);
    });
  },
};

export const uploadUrl = (a: { id: string }, opts: { thumb?: boolean; download?: boolean } = {}) =>
  `/api/uploads/${a.id}${opts.thumb ? '?thumb=1' : opts.download ? '?download=1' : ''}`;
