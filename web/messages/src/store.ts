import { useSyncExternalStore } from 'react';
import { goToLogin, signOut } from '../../shared/api';
import { startLive } from '../../shared/live';
import { api, ApiError } from './api';
import { clearNotification, registerDevice } from './notifications';
import { navigate } from './router';
import type { Conversation, Message, PendingMessage, User } from './types';

interface Thread {
  items: Message[];
  hasMore: boolean;
  loading: boolean;
}

export interface State {
  phase: 'loading' | 'ready';
  me: User | null;
  users: Record<number, User>;
  conversations: Conversation[];
  threads: Record<number, Thread>;
  pending: PendingMessage[];
  connected: boolean;
  activeId: number | null;
  /** A new message in another chat than the open one, shown for a moment. */
  toast: Message | null;
}

const PAGE = 50;

let state: State = {
  phase: 'loading',
  me: null,
  users: {},
  conversations: [],
  threads: {},
  pending: [],
  connected: false,
  activeId: null,
  toast: null,
};
const listeners = new Set<() => void>();

function set(patch: Partial<State> | ((s: State) => Partial<State>)) {
  state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) };
  listeners.forEach((l) => l());
}

export function useStore<T>(selector: (s: State) => T): T {
  return useSyncExternalStore(
    (l) => (listeners.add(l), () => listeners.delete(l)),
    () => selector(state),
  );
}
export const getState = () => state;

// ---------- boot / auth ----------

export async function boot() {
  try {
    const { user } = await api.me();
    await enter(user);
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) goToLogin();
    else setTimeout(boot, 3000); // offline or server down: keep trying
  }
}

export function logout() {
  stopLive?.();
  stopLive = null;
  void signOut();
}

async function enter(me: User) {
  const [{ users }, { conversations }] = await Promise.all([api.users(), api.conversations()]);
  set({
    phase: 'ready',
    me,
    users: Object.fromEntries(users.map((u) => [u.id, u])),
    conversations,
  });
  stopLive?.();
  stopLive = startLive({
    onEvent: handleEvent,
    onReconnect: () => void resync(),
    onStatus: (connected) => set({ connected }),
    onUnauthorized: () => void boot(),
  });
  registerDevice().catch((e) => console.warn('notifications', e));
}

// ---------- live updates ----------

let stopLive: (() => void) | null = null;

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.phase === 'ready') markActiveRead();
});

// From the service worker (public/push-sw.js).
navigator.serviceWorker?.addEventListener('message', (e) => {
  if (e.data?.type === 'open') navigate(`/c/${e.data.conversationId}`);
  if (e.data?.type === 'pushed' && state.phase === 'ready') void onPushed(e.data.conversationId, e.data.messageId);
});

/** A push came while the app is on screen. Usually /ws brought the message already, but its connection may be dead. */
async function onPushed(conversationId: number, messageId: number) {
  const last = () => state.conversations.find((c) => c.id === conversationId)?.lastMessage;
  if ((last()?.id ?? 0) < messageId) await resync();
  const m = last();
  if (m) showToast(m);
}

const TOAST_MS = 6_000;
let toastTimer: ReturnType<typeof setTimeout> | undefined;
let lastToastId = 0;

/** Tells about a message in another chat than the open one. (The list of chats shows its new messages itself.) */
function showToast(m: Message) {
  if (m.senderId === state.me?.id || m.id <= lastToastId) return;
  if (state.activeId === null || state.activeId === m.conversationId || document.visibilityState !== 'visible') return;
  lastToastId = m.id;
  set({ toast: m });
  clearTimeout(toastTimer);
  toastTimer = setTimeout(dismissToast, TOAST_MS);
}

export function dismissToast() {
  set({ toast: null });
}

/** Fetch anything we missed while disconnected. */
async function resync() {
  const { conversations } = await api.conversations();
  set({ conversations });
  for (const [id, thread] of Object.entries(state.threads)) {
    const last = thread.items.at(-1)?.id ?? 0;
    const { messages } = await api.messages(Number(id), { after: last, limit: 200 });
    messages.forEach(addMessage);
  }
  markActiveRead();
}

function handleEvent(evt: any) {
  if (evt.type === 'message.created') {
    addMessage(evt.message);
    const isMine = evt.message.senderId === state.me?.id;
    if (!isMine && evt.message.conversationId === state.activeId && document.visibilityState === 'visible') {
      markActiveRead();
    }
    showToast(evt.message);
  } else if (evt.type === 'conversation.read') {
    void clearNotification(evt.conversationId);
    if (state.toast?.conversationId === evt.conversationId && evt.messageId >= state.toast!.id) dismissToast();
    set((s) => ({
      conversations: s.conversations.map((c) =>
        c.id === evt.conversationId && evt.messageId >= (c.lastMessage?.id ?? 0) ? { ...c, unread: 0 } : c,
      ),
    }));
  }
}

function addMessage(m: Message) {
  set((s) => {
    const thread = s.threads[m.conversationId];
    const already = thread?.items.some((x) => x.id === m.id);
    const threads =
      thread && !already
        ? { ...s.threads, [m.conversationId]: { ...thread, items: insertSorted(thread.items, m) } }
        : s.threads;
    const pending = m.clientId ? s.pending.filter((p) => p.clientId !== m.clientId) : s.pending;
    let conversations = s.conversations;
    if (!already) {
      const known = conversations.some((c) => c.id === m.conversationId);
      if (!known) void api.conversations().then(({ conversations }) => set({ conversations }));
      conversations = conversations
        .map((c) =>
          // Not when the list was fetched with this message already in it.
          c.id !== m.conversationId || (c.lastMessage?.id ?? 0) >= m.id
            ? c
            : {
                ...c,
                lastMessage: m,
                unread: m.senderId !== s.me?.id ? c.unread + 1 : c.unread,
              },
        )
        .sort((a, b) => (b.lastMessage?.createdAt ?? b.createdAt) - (a.lastMessage?.createdAt ?? a.createdAt));
    }
    return { threads, pending, conversations };
  });
}

function insertSorted(items: Message[], m: Message) {
  if (!items.length || items[items.length - 1].id < m.id) return [...items, m];
  return [...items, m].sort((a, b) => a.id - b.id);
}

// ---------- threads ----------

export function setActive(id: number | null) {
  set((s) => ({ activeId: id, toast: s.toast?.conversationId === id ? null : s.toast }));
  if (id !== null) {
    if (!state.threads[id]) void loadOlder(id);
    markActiveRead();
  }
}

export async function loadOlder(id: number) {
  const thread = state.threads[id];
  if (thread?.loading || (thread && !thread.hasMore)) return;
  set((s) => ({
    threads: { ...s.threads, [id]: { items: thread?.items ?? [], hasMore: true, loading: true } },
  }));
  try {
    const before = thread?.items[0]?.id;
    const { messages } = await api.messages(id, { before, limit: PAGE });
    set((s) => {
      const existing = s.threads[id]?.items ?? [];
      const ids = new Set(existing.map((m) => m.id));
      return {
        threads: {
          ...s.threads,
          [id]: {
            items: [...messages.filter((m) => !ids.has(m.id)), ...existing],
            hasMore: messages.length === PAGE,
            loading: false,
          },
        },
      };
    });
    markActiveRead();
  } catch {
    set((s) => ({ threads: { ...s.threads, [id]: { ...s.threads[id], loading: false } } }));
  }
}

function markActiveRead() {
  const id = state.activeId;
  if (id === null || document.visibilityState !== 'visible') return;
  void clearNotification(id);
  const conv = state.conversations.find((c) => c.id === id);
  const lastId = state.threads[id]?.items.at(-1)?.id ?? conv?.lastMessage?.id;
  if (!conv || !lastId || (conv.unread === 0 && conv.lastReadMessageId >= lastId)) return;
  set((s) => ({
    conversations: s.conversations.map((c) => (c.id === id ? { ...c, unread: 0, lastReadMessageId: lastId } : c)),
  }));
  void api.markRead(id, lastId).catch(() => {});
}

// ---------- sending ----------

export function send(conversationId: number, body: string, file: File | null) {
  const p: PendingMessage = {
    clientId: crypto.randomUUID(),
    conversationId,
    body,
    file,
    previewUrl: file && file.type.startsWith('image/') ? URL.createObjectURL(file) : null,
    progress: 0,
    status: 'sending',
    createdAt: Date.now(),
  };
  set((s) => ({ pending: [...s.pending, p] }));
  void deliver(p);
}

export function retrySend(clientId: string) {
  const p = state.pending.find((x) => x.clientId === clientId);
  if (!p) return;
  updatePending(clientId, { status: 'sending', error: undefined, progress: 0 });
  void deliver(p);
}

export function discardPending(clientId: string) {
  const p = state.pending.find((x) => x.clientId === clientId);
  if (p?.previewUrl) URL.revokeObjectURL(p.previewUrl);
  set((s) => ({ pending: s.pending.filter((x) => x.clientId !== clientId) }));
}

function updatePending(clientId: string, patch: Partial<PendingMessage>) {
  set((s) => ({ pending: s.pending.map((x) => (x.clientId === clientId ? { ...x, ...patch } : x)) }));
}

async function deliver(p: PendingMessage) {
  try {
    let attachmentId: string | undefined;
    if (p.file) {
      const att = await api.upload(p.file, (progress) => updatePending(p.clientId, { progress }));
      attachmentId = att.id;
    }
    const { message } = await api.send(p.conversationId, { body: p.body, attachmentId, clientId: p.clientId });
    addMessage(message);
    if (p.previewUrl) setTimeout(() => URL.revokeObjectURL(p.previewUrl!), 10_000);
  } catch (e) {
    updatePending(p.clientId, { status: 'failed', error: e instanceof Error ? e.message : 'Failed' });
  }
}

// ---------- helpers ----------

export function conversationTitle(c: Conversation, s: State = state): string {
  if (c.kind === 'self') return 'Notes to self';
  if (c.title) return c.title;
  const others = c.memberIds.filter((id) => id !== s.me?.id).map((id) => s.users[id]?.displayName ?? '?');
  return others.join(', ') || 'Chat';
}
