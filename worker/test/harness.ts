import { reset, runInDurableObject } from 'cloudflare:test';
import { env, exports } from 'cloudflare:workers';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { vi } from 'vitest';
import type { Env, FamilyServer } from '../src/server.js';
import * as store from '../src/store.js';
import * as repeats from '../src/todoRepeats.js';
import * as unknownRoutes from '../src/unknownRoutes.js';
import type { DB } from '../src/db.js';

// The whole Worker, with its Durable Object and file bucket, in the Workers runtime. Every test starts empty. What would go
// out to the internet (Access's keys, picture links, webhooks, the shop) is answered here: see `web`.

export const ORIGIN = 'https://family.test';
export const TZ = 'Europe/Berlin';
export const bindings = env as unknown as Env;
const worker = (exports as unknown as { default: Fetcher }).default;

export type Who = 'peter' | 'wife' | 'stranger';
export let ids: { peter: number; wife: number; stranger: number; bot: number; us: number; botChat: number };
/** Who answers requests to each host. */
export let web: Map<string, (url: URL, init: RequestInit) => Response | Promise<Response>>;

export const server = () => bindings.FAMILY.get(bindings.FAMILY.idFromName('family'));
export const inServer = <T>(fn: (s: FamilyServer, state: DurableObjectState) => T | Promise<T>) =>
  (runInDurableObject as any)(server(), fn) as Promise<T>;
const inDb = <T>(fn: (db: DB) => T) => inServer((s) => fn(s.db));

export const sql = {
  get: (q: string, ...params: unknown[]) => inDb((db) => db.prepare(q).get(...params)),
  all: (q: string, ...params: unknown[]) => inDb((db) => db.prepare(q).all(...params)),
  run: (q: string, ...params: unknown[]) => inDb((db) => db.prepare(q).run(...params)),
};

type WithDb<F> = F extends (db: DB, ...args: infer A) => infer R ? (...args: A) => Promise<Awaited<R>> : never;
type Functions = typeof store & typeof repeats & typeof unknownRoutes;
/** The functions of store.ts and others that take the database first, called inside the server: srv.createUser({…}). */
export const srv = new Proxy({} as { [K in keyof Functions]: WithDb<Functions[K]> }, {
  get: (_t, name: string) => (...args: unknown[]) => inDb((db) => ({ ...store, ...repeats, ...unknownRoutes } as any)[name](db, ...args)),
});

export const wakeLights = (t: number) => inServer((s) => s.parts.wakeLight.tick(t));

// ---------- signing in ----------

const keys = await generateKeyPair('RS256');
const foreignKeys = await generateKeyPair('RS256');

/** A token as Cloudflare Access makes them; `bad` ones must not work. */
export async function accessToken(email: string, o: { aud?: string; issuer?: string; foreign?: boolean; expires?: number; issued?: number } = {}) {
  return new SignJWT({ email })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(o.issuer ?? 'https://test-team.cloudflareaccess.com')
    .setAudience(o.aud ?? 'test-aud')
    .setIssuedAt(o.issued)
    .setExpirationTime(o.expires ?? Math.floor(Date.now() / 1000) + 365 * 86_400)
    .sign((o.foreign ? foreignKeys : keys).privateKey);
}

/** A signed-in browser: a session of ours, and Access's cookie (which /login and /oauth/authorize go by). */
export const login = async (who: Who) => {
  const session = await inDb((db) => store.createSession(db, store.getUserByName(db, who)!.id, 'test'));
  return { cookie: `CF_Authorization=${await accessToken(`${who}@family.test`)}; __Host-session=${session}` };
};

// ---------- requests ----------

interface Request_ {
  method?: string;
  url: string;
  headers?: Record<string, string | undefined> | object;
  payload?: object | string | Uint8Array | FormData;
}

export const app = {
  async inject({ method = 'GET', url, headers = {}, payload }: Request_) {
    const h = new Headers(Object.entries(headers).filter(([, v]) => v !== undefined) as [string, string][]);
    const raw = payload === undefined || typeof payload === 'string' || payload instanceof Uint8Array || payload instanceof FormData;
    if (!raw) h.set('content-type', 'application/json');
    const res = await worker.fetch(ORIGIN + url, { method, headers: h, body: (raw ? payload : JSON.stringify(payload)) as BodyInit, redirect: 'manual' });
    const rawPayload = new Uint8Array(await res.arrayBuffer());
    const body = new TextDecoder().decode(rawPayload);
    return { statusCode: res.status, headers: Object.fromEntries(res.headers) as Record<string, string>, body, rawPayload, json: () => JSON.parse(body) };
  },
};

export async function openSocket(path: string, headers: Record<string, string> = {}) {
  const res = await worker.fetch(ORIGIN + path, { headers: { ...headers, upgrade: 'websocket' } });
  const ws = res.webSocket!;
  const events: any[] = [];
  const closed = new Promise<number>((r) => ws.addEventListener('close', (e) => void r(e.code)));
  ws.addEventListener('message', (e) => void events.push(JSON.parse(String(e.data))));
  ws.accept();
  return { ws, events, closed };
}

export async function connect(who: Who) {
  const { cookie } = await login(who);
  const s = await openSocket('/ws', { cookie });
  await vi.waitFor(() => {
    if (!s.events.some((e) => e.type === 'hello')) throw new Error('no hello');
  });
  return { ...s, cookie };
}

// ---------- pictures ----------

/** Enough of a file for its type to be recognised (nothing here decodes pictures). */
export const picture = (kind: 'png' | 'webp', size = 64) => {
  const b = new Uint8Array(size);
  b.set(kind === 'png' ? [0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10] : [...new TextEncoder().encode('RIFF\0\0\0\0WEBP')]);
  return b;
};

// ---------- each test ----------

const realFetch = globalThis.fetch;

export async function start() {
  const jwks = { keys: [{ ...(await exportJWK(keys.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }] };
  web = new Map<string, (url: URL, init: RequestInit) => Response | Promise<Response>>([
    ['test-team.cloudflareaccess.com', () => Response.json(jwks)],
    ['img.example', (url) => (url.pathname.endsWith('missing.png') ? new Response('', { status: 404 }) : new Response(picture('png')))],
  ]);
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const answer = web.get(url.hostname);
    if (!answer) throw new Error(`Test tried to fetch ${url.hostname}`);
    return answer(url, init);
  }) as typeof fetch;

  ids = await inDb((db) => {
    const person = (username: Who, displayName: string) => store.createUser(db, { username, displayName, email: `${username}@family.test` }).id;
    const peter = person('peter', 'Peter');
    const wife = person('wife', 'Wife');
    const stranger = person('stranger', 'S');
    const bot = store.createUser(db, { username: 'openclaw', displayName: 'OpenClaw', isBot: true }).id;
    const direct = (a: number, b: number) => store.createConversation(db, { kind: 'direct', title: null, memberIds: [a, b] });
    return { peter, wife, stranger, bot, us: direct(peter, wife), botChat: direct(peter, bot) };
  });
}

export async function finish() {
  globalThis.fetch = realFetch;
  await reset();
}
