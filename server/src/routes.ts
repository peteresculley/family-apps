import type { FastifyInstance, FastifyReply } from 'fastify';
import { requireAuth, SESSION_COOKIE, SESSION_MAX_AGE_S } from './auth.js';
import type { Config } from './config.js';
import type { DB } from './db.js';
import type { Hub } from './hub.js';
import { dispatchWebhooks } from './webhook.js';
import {
  checkPassword,
  createMessage,
  createSession,
  deleteSession,
  HttpError,
  isMember,
  listConversations,
  listMessages,
  listUsers,
  markRead,
  memberIds,
  toPublicUser,
} from './store.js';

const MAX_BODY_CHARS = 20_000;

export function registerRoutes(app: FastifyInstance, db: DB, hub: Hub, config: Config) {
  const auth = requireAuth(db);
  const setSessionCookie = (reply: FastifyReply, token: string) =>
    reply.setCookie(SESSION_COOKIE, token, {
      httpOnly: true,
      secure: config.cookieSecure,
      sameSite: 'lax',
      path: '/',
      maxAge: SESSION_MAX_AGE_S,
    });

  app.post<{ Body: { username?: string; password?: string; device?: string } }>(
    '/api/login',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (req, reply) => {
      const { username, password, device } = req.body ?? {};
      if (typeof username !== 'string' || typeof password !== 'string')
        return reply.code(400).send({ error: 'username and password required' });
      const user = await checkPassword(db, username.trim(), password);
      if (!user) return reply.code(401).send({ error: 'Wrong username or password' });
      const token = createSession(db, user.id, typeof device === 'string' ? device.slice(0, 200) : null);
      setSessionCookie(reply, token);
      return { user: toPublicUser(user) };
    },
  );

  app.post('/api/logout', async (req, reply) => {
    const sid = req.cookies[SESSION_COOKIE];
    if (sid) deleteSession(db, sid);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  // The app calls this on every launch; re-issuing the cookie keeps its 1-year expiry rolling
  // in step with the server-side idle expiry, so a device in occasional use never gets logged out.
  app.get('/api/me', { preHandler: auth }, async (req, reply) => {
    const sid = req.authMethod === 'cookie' ? req.cookies[SESSION_COOKIE] : undefined;
    if (sid) setSessionCookie(reply, sid);
    return { user: toPublicUser(req.user!) };
  });

  app.get('/api/users', { preHandler: auth }, async () => ({ users: listUsers(db).map(toPublicUser) }));

  app.get('/api/conversations', { preHandler: auth }, async (req) => ({
    conversations: listConversations(db, req.user!.id),
  }));

  app.get<{ Params: { id: string }; Querystring: { before?: string; after?: string; limit?: string } }>(
    '/api/conversations/:id/messages',
    { preHandler: auth },
    async (req, reply) => {
      const id = Number(req.params.id);
      if (!isMember(db, id, req.user!.id)) return reply.code(404).send({ error: 'Not found' });
      const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
      const before = req.query.before ? Number(req.query.before) : undefined;
      const after = req.query.after ? Number(req.query.after) : undefined;
      return { messages: listMessages(db, id, { before, after, limit }) };
    },
  );

  app.post<{ Params: { id: string }; Body: { body?: string; attachmentId?: string; clientId?: string } }>(
    '/api/conversations/:id/messages',
    { preHandler: auth },
    async (req, reply) => {
      const id = Number(req.params.id);
      if (!isMember(db, id, req.user!.id)) return reply.code(404).send({ error: 'Not found' });
      const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
      const attachmentId = typeof req.body?.attachmentId === 'string' ? req.body.attachmentId : null;
      if (!body && !attachmentId) return reply.code(400).send({ error: 'Message is empty' });
      if (body.length > MAX_BODY_CHARS) return reply.code(400).send({ error: 'Message too long' });

      let message;
      try {
        message = createMessage(db, { conversationId: id, senderId: req.user!.id, body, attachmentId });
      } catch (err) {
        if (err instanceof HttpError) return reply.code(err.statusCode).send({ error: err.message });
        throw err;
      }
      const clientId = typeof req.body?.clientId === 'string' ? req.body.clientId.slice(0, 64) : undefined;
      hub.publish(memberIds(db, id), { type: 'message.created', message: { ...message, clientId } });
      dispatchWebhooks(db, req.log, message);
      return reply.code(201).send({ message: { ...message, clientId } });
    },
  );

  app.post<{ Params: { id: string }; Body: { messageId?: number } }>(
    '/api/conversations/:id/read',
    { preHandler: auth },
    async (req, reply) => {
      const id = Number(req.params.id);
      if (!isMember(db, id, req.user!.id)) return reply.code(404).send({ error: 'Not found' });
      const messageId = Number(req.body?.messageId);
      if (!Number.isInteger(messageId)) return reply.code(400).send({ error: 'messageId required' });
      markRead(db, id, req.user!.id, messageId);
      // Sync unread badges across this user's other devices.
      hub.publish([req.user!.id], { type: 'conversation.read', conversationId: id, messageId });
      return { ok: true };
    },
  );
}
