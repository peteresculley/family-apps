import { getCookie } from 'hono/cookie';
import { requireAuth, SESSION_COOKIE, setSessionCookie } from './auth.js';
import { notFound, readBody, type App, type Services } from './http.js';
import { pushMessage } from './push.js';
import { dispatchWebhooks } from './webhook.js';
import {
  createMessage,
  isMember,
  listConversations,
  listMessages,
  listUsers,
  markRead,
  memberIds,
  toPublicUser,
} from './store.js';

const MAX_BODY_CHARS = 20_000;

export function registerRoutes(app: App, s: Services) {
  const { db, hub } = s;
  const auth = requireAuth(s);

  // Every app asks this when it opens, so that is when the browser's cookie is renewed. (Not on just any request: the
  // Android apps' own requests, like the widget's, can't keep a new cookie.)
  app.get('/api/me', auth, (c) => {
    const session = getCookie(c, SESSION_COOKIE);
    if (session && c.var.authMethod === 'cookie') setSessionCookie(c, session);
    return c.json({ user: toPublicUser(c.var.user) }, 200, { 'cache-control': 'no-store' });
  });

  app.get('/api/users', auth, (c) => c.json({ users: listUsers(db).map(toPublicUser) }));

  app.get('/api/conversations', auth, (c) => c.json({
    conversations: listConversations(db, c.var.user.id),
  }));

  app.get(
    '/api/conversations/:id/messages',
    auth,
    (c) => {
      const id = Number(c.req.param('id'));
      if (!isMember(db, id, c.var.user.id)) return notFound(c);
      const limit = Math.min(Math.max(Number(c.req.query('limit')) || 50, 1), 200);
      const before = c.req.query('before') ? Number(c.req.query('before')) : undefined;
      const after = c.req.query('after') ? Number(c.req.query('after')) : undefined;
      return c.json({ messages: listMessages(db, id, { before, after, limit }) });
    },
  );

  app.post(
    '/api/conversations/:id/messages',
    auth,
    async (c) => {
      const input = await readBody<{ body?: string; attachmentId?: string; clientId?: string }>(c);
      const id = Number(c.req.param('id'));
      if (!isMember(db, id, c.var.user.id)) return notFound(c);
      const body = typeof input.body === 'string' ? input.body.trim() : '';
      const attachmentId = typeof input.attachmentId === 'string' ? input.attachmentId : null;
      if (!body && !attachmentId) return c.json({ error: 'Message is empty' }, 400);
      if (body.length > MAX_BODY_CHARS) return c.json({ error: 'Message too long' }, 400);

      const message = createMessage(db, { conversationId: id, senderId: c.var.user.id, body, attachmentId });
      const clientId = typeof input.clientId === 'string' ? input.clientId.slice(0, 64) : undefined;
      hub.publish(memberIds(db, id), { type: 'message.created', message: { ...message, clientId } });
      dispatchWebhooks(s, message);
      pushMessage(s, message, new URL(c.req.url).origin);
      return c.json({ message: { ...message, clientId } }, 201);
    },
  );

  app.post(
    '/api/conversations/:id/read',
    auth,
    async (c) => {
      const body = await readBody<{ messageId?: number }>(c);
      const id = Number(c.req.param('id'));
      if (!isMember(db, id, c.var.user.id)) return notFound(c);
      const messageId = Number(body.messageId);
      if (!Number.isInteger(messageId)) return c.json({ error: 'messageId required' }, 400);
      markRead(db, id, c.var.user.id, messageId);
      // Sync unread badges across this user's other devices.
      hub.publish([c.var.user.id], { type: 'conversation.read', conversationId: id, messageId });
      return c.json({ ok: true });
    },
  );
}
