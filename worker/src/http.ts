import type { Context, Hono, MiddlewareHandler } from 'hono';
import type { VerifyAccess } from './access.js';
import type { AuthMethod } from './auth.js';
import type { DB } from './db.js';
import type { Fcm } from './fcm.js';
import type { Hub } from './hub.js';
import type { Transcribe } from './improve.js';
import { HttpError, type UserRow } from './store.js';

export type AppEnv = { Variables: { user: UserRow; authMethod: AuthMethod } };
export type App = Hono<AppEnv>;
export type Ctx = Context<AppEnv>;

/** What the apps' routes work with; one set per Durable Object (server.ts). */
export interface Services {
  db: DB;
  hub: Hub;
  /** The R2 bucket: uploads/, recipes/ and apks/. */
  files: R2Bucket;
  /** The family's time zone (IANA name), for local dates. Workers themselves run in UTC. */
  tz: string;
  verifyAccess: VerifyAccess;
  /** Local development only: everyone on localhost is this person. */
  devEmail: string | null;
  adminToken: string | null;
  /** Pushes to the Family app's phones; null without the FCM_SERVICE_ACCOUNT secret. */
  fcm: Fcm | null;
  /** Speech to text (Workers AI). */
  transcribe: Transcribe;
  ctx: DurableObjectState;
}

const MAX_JSON = 1024 * 1024;

/** The JSON body, {} when there is none. */
export async function readBody<T = any>(c: Ctx, max = MAX_JSON): Promise<T> {
  if (Number(c.req.header('content-length') ?? 0) > max) throw new HttpError(413, 'Too large');
  const text = await c.req.text();
  if (!text.trim()) return {} as T;
  if (text.length > max) throw new HttpError(413, 'Too large');
  try {
    return (JSON.parse(text) ?? {}) as T;
  } catch {
    throw new HttpError(400, 'Not valid JSON');
  }
}

/** A multipart form; `maxBytes` is for its file(s), with some room for the rest. */
export async function readForm(c: Ctx, maxBytes: number, tooLarge: string): Promise<FormData> {
  if (Number(c.req.header('content-length') ?? 0) > maxBytes + 1024 * 1024) throw new HttpError(413, tooLarge);
  try {
    return await c.req.formData();
  } catch {
    throw new HttpError(400, 'No file');
  }
}

export const notFound = (c: Ctx) => c.json({ error: 'Not found' }, 404);

const WINDOWS = { '1 minute': 60_000, '10 minutes': 600_000, '1 hour': 3_600_000 };

/** At most `max` requests per window from one person (or address, when used before or without sign-in). In memory. */
export function rateLimit(max: number, window: keyof typeof WINDOWS): MiddlewareHandler<AppEnv> {
  const hits = new Map<string, { n: number; until: number }>();
  return async (c, next) => {
    const t = Date.now();
    const who = c.var.user ? `user ${c.var.user.id}` : (c.req.header('cf-connecting-ip') ?? '');
    if (hits.size > 1000) for (const [k, h] of hits) if (h.until <= t) hits.delete(k);
    let h = hits.get(who);
    if (!h || h.until <= t) hits.set(who, (h = { n: 0, until: t + WINDOWS[window] }));
    if (++h.n > max) return c.json({ error: 'Too many requests, try again later' }, 429, { 'retry-after': String(Math.ceil((h.until - t) / 1000)) });
    await next();
  };
}
