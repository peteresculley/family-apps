import type { MiddlewareHandler } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import type { AccessIdentity } from './access.js';
import type { AppEnv, Ctx, Services } from './http.js';
import { OAUTH_TOKEN_PREFIX, sha256, userByEmail, userForApiTokenHash, userForOAuthTokenHash, userForSessionHash, type UserRow } from './store.js';

/** cookie: a person in a browser (or an Android app), with a session. token: a bot's API token. oauth: a person's AI assistant (/mcp). */
export type AuthMethod = 'cookie' | 'token' | 'oauth';

export interface Resolved {
  user: UserRow;
  method: AuthMethod;
  /** sha256 of the token that was used. */
  credentialHash: string;
}

/** __Host-: browsers only take it over https, for exactly this hostname. */
export const SESSION_COOKIE = '__Host-session';
/** The longest browsers keep a cookie. The session itself ends after SESSION_IDLE_MS without use (store.ts). */
const COOKIE_SECONDS = 400 * 86_400;

/** Keeps `token` in this browser, or removes it (null). */
export function setSessionCookie(c: Ctx, token: string | null) {
  setCookie(c, SESSION_COOKIE, token ?? '', { path: '/', secure: true, httpOnly: true, sameSite: 'Lax', maxAge: token === null ? 0 : COOKIE_SECONDS });
}

const LOOPBACK = new Set(['localhost', '127.0.0.1']);
const isLocal = (c: Ctx) => LOOPBACK.has(new URL(c.req.url).hostname);

/** Who Access says is in this browser, whether or not that email belongs to a user here. Only for /login and /oauth/authorize. */
export async function accessIdentity(s: Services, c: Ctx): Promise<(AccessIdentity & { credentialHash: string }) | null> {
  if (s.devEmail && isLocal(c)) return { email: s.devEmail.toLowerCase(), issuedAt: Date.now(), credentialHash: sha256('dev') };
  const jwt = getCookie(c, 'CF_Authorization') ?? c.req.header('cf-access-jwt-assertion');
  const who = jwt ? await s.verifyAccess(jwt) : null;
  return who && { ...who, credentialHash: sha256(jwt!) };
}

/** The person Access signed in, unless they signed out everywhere since: tokens from before that no longer count. */
export function accessUser(s: Services, who: AccessIdentity): UserRow | undefined {
  const user = userByEmail(s.db, who.email);
  return user && who.issuedAt > (user.signed_out_at ?? 0) ? user : undefined;
}

export async function resolveUser(s: Services, c: Ctx): Promise<Resolved | null> {
  const header = c.req.header('authorization');
  if (header?.startsWith('Bearer ')) {
    const token = header.slice(7).trim();
    const credentialHash = sha256(token);
    const method = token.startsWith(OAUTH_TOKEN_PREFIX) ? 'oauth' : 'token';
    const user = (method === 'oauth' ? userForOAuthTokenHash : userForApiTokenHash)(s.db, credentialHash);
    return user ? { user, method, credentialHash } : null;
  }
  const session = getCookie(c, SESSION_COOKIE);
  if (session) {
    const credentialHash = sha256(session);
    const user = userForSessionHash(s.db, credentialHash);
    if (user) return { user, method: 'cookie', credentialHash };
  }
  // Development: no sign-in on localhost.
  const dev = s.devEmail && isLocal(c) ? userByEmail(s.db, s.devEmail) : undefined;
  return dev ? { user: dev, method: 'cookie', credentialHash: sha256('dev') } : null;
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
