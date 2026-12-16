import type { MiddlewareHandler } from 'hono';
import { getCookie } from 'hono/cookie';
import type { AccessIdentity } from './access.js';
import type { AppEnv, Ctx, Services } from './http.js';
import { OAUTH_TOKEN_PREFIX, sha256, userByEmail, userForApiTokenHash, userForOAuthTokenHash, type UserRow } from './store.js';

/** cookie: a person in a browser, signed in by Access. token: a bot's API token. oauth: a person's AI assistant (/mcp). */
export type AuthMethod = 'cookie' | 'token' | 'oauth';

export interface Resolved {
  user: UserRow;
  method: AuthMethod;
  /** sha256 of the token that was used. */
  credentialHash: string;
  /** When the sign-in runs out (epoch ms); null for tokens we keep ourselves. */
  expiresAt: number | null;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1']);
const isLocal = (c: Ctx) => LOOPBACK.has(new URL(c.req.url).hostname);

/** Who Access says is in this browser, whether or not that email belongs to a user here. */
export async function accessIdentity(s: Services, c: Ctx): Promise<(AccessIdentity & { credentialHash: string }) | null> {
  if (s.devEmail && isLocal(c)) return { email: s.devEmail.toLowerCase(), expiresAt: Date.now() + 86_400_000, credentialHash: sha256('dev') };
  const jwt = getCookie(c, 'CF_Authorization') ?? c.req.header('cf-access-jwt-assertion');
  const who = jwt ? await s.verifyAccess(jwt) : null;
  return who && { ...who, credentialHash: sha256(jwt!) };
}

export async function resolveUser(s: Services, c: Ctx): Promise<Resolved | null> {
  const header = c.req.header('authorization');
  if (header?.startsWith('Bearer ')) {
    const token = header.slice(7).trim();
    const credentialHash = sha256(token);
    const method = token.startsWith(OAUTH_TOKEN_PREFIX) ? 'oauth' : 'token';
    const user = (method === 'oauth' ? userForOAuthTokenHash : userForApiTokenHash)(s.db, credentialHash);
    return user ? { user, method, credentialHash, expiresAt: null } : null;
  }
  const who = await accessIdentity(s, c);
  const user = who && userByEmail(s.db, who.email);
  return user ? { user, method: 'cookie', credentialHash: who.credentialHash, expiresAt: who.expiresAt } : null;
}

/** Rejects cookie-authenticated requests coming from another site's page (CSRF / WS hijacking). */
export function originAllowed(s: Services, c: Ctx): boolean {
  const origin = c.req.header('origin');
  if (!origin) return true;
  try {
    const o = new URL(origin);
    // In development the page comes from a Vite dev server, on another port.
    if (s.devEmail && isLocal(c) && LOOPBACK.has(o.hostname)) return true;
    return o.host === new URL(c.req.url).host;
  } catch {
    return false;
  }
}

type Guard = MiddlewareHandler<AppEnv>;

const guard =
  (s: Services, refuse: (r: Resolved) => string | null): Guard =>
  async (c, next) => {
    const r = await resolveUser(s, c);
    if (!r) return c.json({ error: 'Not logged in' }, 401);
    if (r.method === 'cookie' && c.req.method !== 'GET' && !originAllowed(s, c)) return c.json({ error: 'Bad origin' }, 403);
    const no = refuse(r);
    if (no) return c.json({ error: no }, 403);
    c.set('user', r.user);
    c.set('authMethod', r.method);
    await next();
  };

const botsOut = (r: Resolved) => (r.user.is_bot ? 'Not available to bots' : null);

/** People, their AI assistants, and bots. */
export const requireAuth = (s: Services) => guard(s, () => null);

/** People and their AI assistants: bots can use the messages API, not the other apps. */
export const requirePerson = (s: Services) => guard(s, botsOut);

/** The person themselves, not their AI assistant. */
export const requireHuman = (s: Services) => guard(s, (r) => botsOut(r) ?? (r.method === 'oauth' ? 'Not available to AI assistants' : null));
