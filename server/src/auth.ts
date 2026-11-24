import type { FastifyReply, FastifyRequest } from 'fastify';
import type { DB } from './db.js';
import { sha256, userForApiTokenHash, userForSessionHash, type UserRow } from './store.js';

export const SESSION_COOKIE = 'sid';
export const SESSION_MAX_AGE_S = 60 * 60 * 24 * 365;

declare module 'fastify' {
  interface FastifyRequest {
    user: UserRow | null;
    authMethod: 'cookie' | 'token' | null;
  }
}

export interface Resolved {
  user: UserRow;
  method: 'cookie' | 'token';
  /** sha256 of the session/API token, so long-lived connections can re-check it. */
  credentialHash: string;
}

export function resolveUser(db: DB, req: FastifyRequest): Resolved | null {
  const header = req.headers.authorization;
  if (header?.startsWith('Bearer ')) {
    const h = sha256(header.slice(7).trim());
    const user = userForApiTokenHash(db, h);
    return user ? { user, method: 'token', credentialHash: h } : null;
  }
  const sid = req.cookies?.[SESSION_COOKIE];
  if (sid) {
    const h = sha256(sid);
    const user = userForSessionHash(db, h);
    if (user) return { user, method: 'cookie', credentialHash: h };
  }
  return null;
}

/** Still valid? (Not revoked, expired, or the user disabled/deleted.) */
export function credentialValid(db: DB, r: Resolved): boolean {
  const user = r.method === 'token' ? userForApiTokenHash(db, r.credentialHash) : userForSessionHash(db, r.credentialHash);
  return !!user;
}

/** Rejects cookie-authenticated requests coming from another site's page (CSRF / WS hijacking). */
export function originAllowed(req: FastifyRequest): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const host = req.headers['x-forwarded-host'] ?? req.headers.host;
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

export function requireAuth(db: DB) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const r = resolveUser(db, req);
    if (!r) return reply.code(401).send({ error: 'Not logged in' });
    if (r.method === 'cookie' && req.method !== 'GET' && !originAllowed(req))
      return reply.code(403).send({ error: 'Bad origin' });
    req.user = r.user;
    req.authMethod = r.method;
  };
}

/** Like requireAuth, but for people only: bots can use the messages API, not the todo or sleep apps. */
export function requirePerson(db: DB) {
  const auth = requireAuth(db);
  return async (req: FastifyRequest, reply: FastifyReply) => {
    await auth(req, reply);
    if (reply.sent) return;
    if (req.user!.is_bot) return reply.code(403).send({ error: 'Not available to bots' });
  };
}
