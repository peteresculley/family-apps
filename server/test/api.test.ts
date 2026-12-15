import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import sharp from 'sharp';
import { buildApp } from '../src/app.js';
import type { Config } from '../src/config.js';
import { openDb, type DB } from '../src/db.js';
import { downloadImage } from '../src/recipes.js';
import { parseAmount, recipeWarnings, renderStep, type Ingredient } from '../src/recipeText.js';
import {
  createApiToken,
  createConversation,
  createMessage,
  createUser,
  deleteUser,
  deletionPlan,
  revokeCredentials,
  SESSION_IDLE_MS,
  setDisabled,
  setWebhook,
  HttpError,
} from '../src/store.js';
import { addDueRepeats, localToday, occurrence } from '../src/todoRepeats.js';
import { matchCamera } from '../src/cries.js';
import { pressDueWakeLights } from '../src/wakeLight.js';

/** Stands in for downloading recipe pictures: links ending in missing.png fail, others give an 800×600 picture. */
async function fakeDownload(url: string) {
  if (url.endsWith('missing.png')) throw new HttpError(400, "Couldn't download the picture (HTTP 404)");
  return sharp({ create: { width: 800, height: 600, channels: 3, background: '#e80' } }).png().toBuffer();
}

/**
 * A stand-in for gigatron.rs (VTEX): login by emailed code (123456), the hand-off that logs in to the site too,
 * product search, one cart, and the site's record of which cart is the account's. `attachments` records any change
 * to the cart's delivery or payment data, which the tools leave to the shop.
 */
function fakeGigatron() {
  const jwt = `h.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 86_400 })).toString('base64url')}.s`;
  const products: Record<string, { name: string; price: number; slug: string }> = {
    '111': { name: 'USB kabl 2m', price: 149_900, slug: 'usb-kabl-2m' },
    '222': { name: 'Miš bežični', price: 299_900, slug: 'mis-bezicni' },
  };
  const state = {
    sentTo: [] as string[],
    /** The cart gigatron.rs shows for the account. */
    savedCart: null as string | null,
    /** The site refuses the hand-off (as if the shop changed how login works). */
    siteRefuses: false,
    items: [] as { id: string; quantity: number }[],
    attachments: [] as string[],
  };
  const orderForm = (loggedIn: boolean) => ({
    orderFormId: 'of1',
    loggedIn,
    value: state.items.reduce((n, i) => n + products[i.id].price * i.quantity, 0),
    items: state.items.map((i) => ({ id: i.id, name: products[i.id].name, quantity: i.quantity, price: products[i.id].price, sellingPrice: products[i.id].price, detailUrl: `/${products[i.id].slug}/p`, availability: 'available' })),
    totalizers: [{ id: 'Items', value: state.items.reduce((n, i) => n + products[i.id].price * i.quantity, 0) }],
    messages: [],
  });
  const json = (body: unknown, setCookie?: string) =>
    new Response(JSON.stringify(body), { headers: [['content-type', 'application/json'], ...(setCookie ? [['set-cookie', setCookie]] : [])] as [string, string][] });

  const fetch = async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const cookie = String((init.headers as any)?.cookie ?? '');
    const loggedIn = cookie.includes(`VtexIdclientAutCookie_gigatron=${jwt}`);
    const onSite = cookie.includes('site_auth=yes');
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body instanceof FormData ? Object.fromEntries(init.body) : {};
    const p = url.pathname;
    const redirect = (location: string, setCookie?: string) =>
      new Response(null, { status: 302, headers: [['location', location], ...(setCookie ? [['set-cookie', setCookie]] : [])] as [string, string][] });
    if (url.hostname === 'gigatron.rs') {
      if (p === '/api/auth/handoff') return url.searchParams.get('t') === 'ok' && !state.siteRefuses ? redirect('/', 'site_auth=yes; Path=/; Domain=.gigatron.rs') : redirect('/');
      if (p === '/') return new Response('<html></html>');
      if (p === '/api/auth/bootstrap') return json({ status: 'ok' });
      if (p === '/api/session') return json({ user: { status: 'ok', data: { authenticated: onSite } } });
      if (p === '/api/cart/saved') {
        if (!onSite) return json({ orderFormId: null });
        if (init.method === 'POST') state.savedCart = body.orderFormId;
        return json({ orderFormId: state.savedCart });
      }
      return new Response('{}', { status: 404 });
    }
    if (p === '/headless-login/complete') return redirect(`https://gigatron.rs/api/auth/handoff?t=${loggedIn ? 'ok' : 'no'}`);
    if (p === '/api/vtexid/pub/authentication/start') return json({ authenticationToken: 'tok1' }, '_vss=v1; Path=/');
    if (p === '/api/vtexid/pub/authentication/accesskey/send') {
      if (body.authenticationToken !== 'tok1' || !cookie.includes('_vss=v1')) return json({ error: 'bad' });
      state.sentTo.push(body.email);
      return json({});
    }
    if (p === '/api/vtexid/pub/authentication/accesskey/validate') {
      if (body.accessKey !== '123456' || body.authenticationToken !== 'tok1' || !cookie.includes('_vss=v1')) return json({ authStatus: 'WrongCredentials' });
      return json({ authStatus: 'Success', authCookie: { Name: 'VtexIdclientAutCookie_gigatron', Value: jwt } });
    }
    if (p.startsWith('/api/io/_v/api/intelligent-search/product_search')) {
      const q = url.searchParams.get('query')!;
      const hits = Object.entries(products).filter(([, v]) => v.name.toLowerCase().includes(q.toLowerCase()));
      return json({
        recordsFiltered: hits.length,
        products: hits.map(([id, v]) => ({
          productName: v.name,
          brand: 'X',
          linkText: v.slug,
          items: [{ itemId: id, name: v.name, sellers: [{ sellerId: '1', sellerDefault: true, commertialOffer: { Price: v.price / 100, ListPrice: v.price / 100, AvailableQuantity: 5 } }] }],
        })),
      });
    }
    if (p === '/api/catalog_system/pub/products/search') {
      const id = url.searchParams.get('fq')!.replace('skuId:', '');
      return json(products[id] ? [{ items: [{ itemId: id, sellers: [{ sellerId: '1', sellerDefault: true }] }] }] : []);
    }
    if (p === '/api/checkout/pub/orderForm' || p === '/api/checkout/pub/orderForm/of1') return json(orderForm(loggedIn));
    if (p === '/api/checkout/pub/orderForm/of1/items') {
      for (const o of body.orderItems) state.items.push({ id: o.id, quantity: o.quantity });
      return json(orderForm(loggedIn));
    }
    if (p === '/api/checkout/pub/orderForm/of1/items/update') {
      for (const o of body.orderItems) state.items[o.index].quantity = o.quantity;
      state.items = state.items.filter((i) => i.quantity > 0);
      return json(orderForm(loggedIn));
    }
    if (p.startsWith('/api/checkout/pub/orderForm/of1/attachments/')) {
      state.attachments.push(p.split('/').pop()!);
      return json(orderForm(loggedIn));
    }
    return new Response('{}', { status: 404 });
  };
  return { fetch: fetch as typeof globalThis.fetch, state };
}

let gigatron: ReturnType<typeof fakeGigatron>;
let dir: string;
let db: DB;
let app: Awaited<ReturnType<typeof buildApp>>;
let ids: { peter: number; wife: number; stranger: number; bot: number; us: number; botChat: number };

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-test-'));
  db = openDb(path.join(dir, 'test.db'));
  const config: Config = {
    port: 0,
    host: '127.0.0.1',
    dataDir: dir,
    webRoot: null,
    cookieSecure: false,
    maxUploadBytes: 1024 * 1024,
  };
  gigatron = fakeGigatron();
  app = await buildApp(db, config, { logger: false, recipes: { download: fakeDownload }, gigatronFetch: gigatron.fetch });
  const peter = await createUser(db, { username: 'peter', displayName: 'Peter', password: 'password-1' });
  const wife = await createUser(db, { username: 'wife', displayName: 'Wife', password: 'password-2' });
  const stranger = await createUser(db, { username: 'stranger', displayName: 'S', password: 'password-3' });
  const bot = await createUser(db, { username: 'openclaw', displayName: 'OpenClaw', isBot: true });
  ids = {
    peter: peter.id,
    wife: wife.id,
    stranger: stranger.id,
    bot: bot.id,
    us: createConversation(db, { kind: 'direct', title: null, memberIds: [peter.id, wife.id] }),
    botChat: createConversation(db, { kind: 'direct', title: null, memberIds: [peter.id, bot.id] }),
  };
});

afterEach(async () => {
  await app.close();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function login(username: string, password: string) {
  const res = await app.inject({ method: 'POST', url: '/api/login', payload: { username, password } });
  expect(res.statusCode).toBe(200);
  const sid = res.cookies.find((c) => c.name === 'sid')!.value;
  return { cookie: `sid=${sid}` };
}

describe('auth', () => {
  it('rejects bad passwords and unauthenticated requests', async () => {
    const bad = await app.inject({ method: 'POST', url: '/api/login', payload: { username: 'peter', password: 'nope' } });
    expect(bad.statusCode).toBe(401);
    expect((await app.inject({ url: '/api/conversations' })).statusCode).toBe(401);
  });

  it('bots cannot log in with a password', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/login', payload: { username: 'openclaw', password: '' } });
    expect(res.statusCode).toBe(401);
  });

  it('logout invalidates the session', async () => {
    const h = await login('peter', 'password-1');
    await app.inject({ method: 'POST', url: '/api/logout', headers: h });
    expect((await app.inject({ url: '/api/me', headers: h })).statusCode).toBe(401);
  });

  it('blocks cookie-authenticated writes from a foreign origin', async () => {
    const h = await login('peter', 'password-1');
    const res = await app.inject({
      method: 'POST',
      url: `/api/conversations/${ids.us}/messages`,
      headers: { ...h, origin: 'https://evil.example', host: 'chat.example' },
      payload: { body: 'hi' },
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('account admin', () => {
  const me = (h: { cookie?: string; authorization?: string }) => app.inject({ url: '/api/me', headers: h });

  it('sessions expire after a year without use, and use keeps them alive', async () => {
    const h = await login('peter', 'password-1');
    const age = (ms: number) => db.prepare('UPDATE sessions SET last_seen_at = ?').run(Date.now() - ms);
    age(SESSION_IDLE_MS - 24 * 3600_000); // 364 days idle: still fine, and this use resets the clock
    const res = await me(h);
    expect(res.statusCode).toBe(200);
    expect(res.cookies.find((c) => c.name === 'sid')?.maxAge).toBe(365 * 24 * 3600); // cookie re-issued
    const seen = (db.prepare('SELECT last_seen_at FROM sessions').get() as { last_seen_at: number }).last_seen_at;
    expect(Date.now() - seen).toBeLessThan(60_000);
    age(SESSION_IDLE_MS + 1000);
    expect((await me(h)).statusCode).toBe(401);
    expect(db.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 0 });
  });

  it('disable signs the user out and blocks sign-in; enable restores sign-in', async () => {
    const h = await login('wife', 'password-2');
    setDisabled(db, ids.wife, true);
    expect((await me(h)).statusCode).toBe(401);
    const res = await app.inject({ method: 'POST', url: '/api/login', payload: { username: 'wife', password: 'password-2' } });
    expect(res.statusCode).toBe(401);
    setDisabled(db, ids.wife, false);
    await login('wife', 'password-2');
  });

  it('disabling a bot blocks its tokens until re-enabled', async () => {
    const authorization = `Bearer ${createApiToken(db, ids.bot, 'test')}`;
    setDisabled(db, ids.bot, true);
    expect((await me({ authorization })).statusCode).toBe(401);
    setDisabled(db, ids.bot, false);
    expect((await me({ authorization })).statusCode).toBe(200);
  });

  it('revokes one session by id prefix, leaving the others', async () => {
    const phone = await login('peter', 'password-1');
    const laptop = await login('peter', 'password-1');
    const hash = (db.prepare('SELECT token_hash FROM sessions ORDER BY rowid LIMIT 1').get() as { token_hash: string }).token_hash;
    expect(revokeCredentials(db, 'sessions', ids.peter, hash.slice(0, 8))).toBe(1);
    expect((await me(phone)).statusCode).toBe(401);
    expect((await me(laptop)).statusCode).toBe(200);
    expect(revokeCredentials(db, 'sessions', ids.wife, null)).toBe(0); // other users untouched
  });

  it('revokes bot tokens', async () => {
    const authorization = `Bearer ${createApiToken(db, ids.bot, 'test')}`;
    expect(revokeCredentials(db, 'api_tokens', ids.bot, null)).toBe(1);
    expect((await me({ authorization })).statusCode).toBe(401);
  });

  it('delete removes the user, their 1:1 chats and their group messages, keeping the group', async () => {
    const group = createConversation(db, { kind: 'group', title: 'Fam', memberIds: [ids.peter, ids.wife, ids.stranger] });
    createMessage(db, { conversationId: ids.us, senderId: ids.wife, body: 'in 1:1' });
    createMessage(db, { conversationId: group, senderId: ids.wife, body: 'wife in group' });
    createMessage(db, { conversationId: group, senderId: ids.peter, body: 'peter in group' });
    const h = await login('wife', 'password-2');
    deleteUser(db, ids.wife);
    expect((await me(h)).statusCode).toBe(401);
    expect(db.prepare('SELECT id FROM conversations WHERE id = ?').get(ids.us)).toBeUndefined();
    const left = db.prepare('SELECT body FROM messages WHERE conversation_id = ?').all(group);
    expect(left).toEqual([{ body: 'peter in group' }]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM members WHERE conversation_id = ?').get(group)).toEqual({ n: 2 });
  });

  it('deleting the last member of a group removes the group', async () => {
    const group = createConversation(db, { kind: 'group', title: 'Solo', memberIds: [ids.peter, ids.wife] });
    createMessage(db, { conversationId: group, senderId: ids.wife, body: 'bye' });
    deleteUser(db, ids.wife);
    expect(db.prepare('SELECT id FROM conversations WHERE id = ?').get(group)).toBeDefined();
    deleteUser(db, ids.peter);
    expect(db.prepare('SELECT id FROM conversations WHERE id = ?').get(group)).toBeUndefined();
  });
});

describe('conversations & messages', () => {
  it('lists only my conversations, including notes-to-self', async () => {
    const h = await login('wife', 'password-2');
    const res = await app.inject({ url: '/api/conversations', headers: h });
    const kinds = res.json().conversations.map((c: any) => c.kind).sort();
    expect(kinds).toEqual(['direct', 'self']);
  });

  it('non-members cannot read or post', async () => {
    const h = await login('stranger', 'password-3');
    expect((await app.inject({ url: `/api/conversations/${ids.us}/messages`, headers: h })).statusCode).toBe(404);
    const post = await app.inject({
      method: 'POST',
      url: `/api/conversations/${ids.us}/messages`,
      headers: h,
      payload: { body: 'sneaky' },
    });
    expect(post.statusCode).toBe(404);
  });

  it('paginates with before/after and tracks unread', async () => {
    const p = await login('peter', 'password-1');
    for (let i = 1; i <= 5; i++) {
      await app.inject({ method: 'POST', url: `/api/conversations/${ids.us}/messages`, headers: p, payload: { body: `m${i}` } });
    }
    const w = await login('wife', 'password-2');
    const latest = (await app.inject({ url: `/api/conversations/${ids.us}/messages?limit=2`, headers: w })).json().messages;
    expect(latest.map((m: any) => m.body)).toEqual(['m4', 'm5']);
    const older = (
      await app.inject({ url: `/api/conversations/${ids.us}/messages?limit=2&before=${latest[0].id}`, headers: w })
    ).json().messages;
    expect(older.map((m: any) => m.body)).toEqual(['m2', 'm3']);
    const newer = (
      await app.inject({ url: `/api/conversations/${ids.us}/messages?after=${older[1].id}`, headers: w })
    ).json().messages;
    expect(newer.map((m: any) => m.body)).toEqual(['m4', 'm5']);

    const unread = () =>
      app.inject({ url: '/api/conversations', headers: w }).then((r) => r.json().conversations.find((c: any) => c.id === ids.us).unread);
    expect(await unread()).toBe(5);
    await app.inject({ method: 'POST', url: `/api/conversations/${ids.us}/read`, headers: w, payload: { messageId: latest[1].id } });
    expect(await unread()).toBe(0);
  });
});

describe('uploads', () => {
  async function upload(headers: Record<string, string>, content: Buffer, filename: string, mime: string) {
    const boundary = '----test' + crypto.randomBytes(4).toString('hex');
    const payload = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`,
      ),
      content,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    return app.inject({
      method: 'POST',
      url: '/api/uploads',
      headers: { ...headers, 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload,
    });
  }

  it('makes thumbnails and restricts access to conversation members', async () => {
    const png = await sharp({ create: { width: 1200, height: 800, channels: 3, background: '#3a7' } }).png().toBuffer();
    const p = await login('peter', 'password-1');
    const up = await upload(p, png, 'photo.png', 'image/png');
    expect(up.statusCode).toBe(200);
    const att = up.json();
    expect(att).toMatchObject({ width: 1200, height: 800, hasThumb: true, mime: 'image/png' });

    const w = await login('wife', 'password-2');
    // Not visible to wife until it's posted into a shared conversation
    expect((await app.inject({ url: `/api/uploads/${att.id}`, headers: w })).statusCode).toBe(404);
    await app.inject({
      method: 'POST',
      url: `/api/conversations/${ids.us}/messages`,
      headers: p,
      payload: { attachmentId: att.id },
    });
    const thumb = await app.inject({ url: `/api/uploads/${att.id}?thumb=1`, headers: w });
    expect(thumb.statusCode).toBe(200);
    expect(thumb.headers['content-type']).toBe('image/webp');
    expect((await sharp(thumb.rawPayload).metadata()).width).toBe(640);

    const s = await login('stranger', 'password-3');
    expect((await app.inject({ url: `/api/uploads/${att.id}`, headers: s })).statusCode).toBe(404);

    // Can't reuse someone else's attachment
    const reuse = await app.inject({
      method: 'POST',
      url: `/api/conversations/${ids.us}/messages`,
      headers: w,
      payload: { attachmentId: att.id },
    });
    expect(reuse.statusCode).toBe(400);
  });

  it('forces non-media files to download and enforces the size cap', async () => {
    const p = await login('peter', 'password-1');
    const html = await upload(p, Buffer.from('<script>alert(1)</script>'), 'x.html', 'text/html');
    const res = await app.inject({ url: `/api/uploads/${html.json().id}`, headers: p });
    expect(res.headers['content-type']).toBe('application/octet-stream');
    expect(res.headers['content-disposition']).toMatch(/^attachment/);

    const big = await upload(p, Buffer.alloc(2 * 1024 * 1024), 'big.bin', 'application/octet-stream');
    expect(big.statusCode).toBe(413);
  });
});

describe('bot API', () => {
  it('bot posts with a bearer token and receives signed webhooks', async () => {
    const received: { body: string; sig: string }[] = [];
    const hook = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        received.push({ body, sig: String(req.headers['x-signature-256']) });
        res.end('ok');
      });
    });
    await new Promise<void>((r) => hook.listen(0, '127.0.0.1', r));
    const port = (hook.address() as any).port;
    setWebhook(db, ids.bot, `http://127.0.0.1:${port}/hook`, 'shh');

    const p = await login('peter', 'password-1');
    await app.inject({ method: 'POST', url: `/api/conversations/${ids.botChat}/messages`, headers: p, payload: { body: 'hey bot' } });
    // A message in a chat without the bot must not be delivered
    await app.inject({ method: 'POST', url: `/api/conversations/${ids.us}/messages`, headers: p, payload: { body: 'private' } });

    await expect.poll(() => received.length).toBe(1);
    const evt = JSON.parse(received[0].body);
    expect(evt.message.body).toBe('hey bot');
    expect(evt.sender.username).toBe('peter');
    expect(received[0].sig).toBe('sha256=' + crypto.createHmac('sha256', 'shh').update(received[0].body).digest('hex'));

    const token = createApiToken(db, ids.bot, 'test');
    const auth = { authorization: `Bearer ${token}` };
    const reply = await app.inject({
      method: 'POST',
      url: `/api/conversations/${ids.botChat}/messages`,
      headers: auth,
      payload: { body: 'hello human' },
    });
    expect(reply.statusCode).toBe(201);
    expect((await app.inject({ url: `/api/conversations/${ids.us}/messages`, headers: auth })).statusCode).toBe(404);
    await new Promise((r) => setTimeout(r, 100));
    expect(received.length).toBe(1); // bot's own message is not echoed back to it
    hook.close();
  });
});

describe('websocket', () => {
  it('pushes new messages to other members only', async () => {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as any).port;
    const connect = async (user: string, pw: string) => {
      const { cookie } = await login(user, pw);
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie } });
      const events: any[] = [];
      ws.on('message', (d) => events.push(JSON.parse(String(d))));
      await expect.poll(() => events.some((e) => e.type === 'hello')).toBe(true);
      return { ws, events, cookie };
    };
    const wife = await connect('wife', 'password-2');
    const stranger = await connect('stranger', 'password-3');
    const p = await login('peter', 'password-1');
    await app.inject({
      method: 'POST',
      url: `/api/conversations/${ids.us}/messages`,
      headers: p,
      payload: { body: 'live!', clientId: 'abc' },
    });
    await expect.poll(() => wife.events.find((e) => e.type === 'message.created')?.message.body).toBe('live!');
    expect(wife.events.find((e) => e.type === 'message.created').message.clientId).toBe('abc');
    expect(stranger.events.some((e) => e.type === 'message.created')).toBe(false);

    const bad = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie: wife.cookie, origin: 'https://evil.example' } });
    const code = await new Promise((r) => bad.on('close', (c) => r(c)));
    expect(code).toBe(4401);
    wife.ws.close();
    stranger.ws.close();
  });
});

describe('unknown routes', () => {
  const rows = () => db.prepare('SELECT method, path, count FROM unknown_routes ORDER BY path').all();

  it('returns 404 and counts hits per day, method and path, without the query string', async () => {
    for (const url of ['/key.json', '/key.json?x=1', '/.env'])
      expect((await app.inject({ url, headers: { 'x-forwarded-for': '1.2.3.4' } })).statusCode).toBe(404);
    await app.inject({ method: 'POST', url: '/.env' });
    expect(rows()).toEqual([
      { method: 'GET', path: '/.env', count: 1 },
      { method: 'POST', path: '/.env', count: 1 },
      { method: 'GET', path: '/key.json', count: 2 },
    ]);
    // Nothing about the caller is stored.
    expect(db.prepare("SELECT name FROM pragma_table_info('unknown_routes')").all().map((c: any) => c.name)).toEqual([
      'day',
      'method',
      'path',
      'count',
    ]);
  });

  it('does not count real routes', async () => {
    await app.inject({ url: '/api/health' });
    await app.inject({ url: '/api/conversations' }); // 401, but a known route
    expect(rows()).toEqual([]);
  });

  it('caps distinct paths per day and folds the rest into (other)', async () => {
    const { recordUnknownRoute } = await import('../src/unknownRoutes.js');
    for (let i = 0; i < 1005; i++) recordUnknownRoute(db, 'GET', `/p${i}`);
    recordUnknownRoute(db, 'GET', '/p0');
    const n = db.prepare('SELECT COUNT(*) AS n FROM unknown_routes').get() as { n: number };
    expect(n.n).toBe(1001);
    expect(db.prepare("SELECT count FROM unknown_routes WHERE path = '(other)'").get()).toEqual({ count: 5 });
    expect(db.prepare("SELECT count FROM unknown_routes WHERE path = '/p0'").get()).toEqual({ count: 2 });
  });
});

describe('web app routes', () => {
  it('serves each app under its own path, with index.html for client routes and 404 for the rest', async () => {
    const web = path.join(dir, 'web');
    for (const site of ['home', 'messages', 'todo', 'sleep', 'recipes', 'buttons']) {
      fs.mkdirSync(path.join(web, site, 'dist', 'assets'), { recursive: true });
      fs.writeFileSync(path.join(web, site, 'dist', 'index.html'), `<!doctype html><title>${site}</title>`);
      fs.writeFileSync(path.join(web, site, 'dist', 'assets', 'app-123.js'), `// ${site}`);
    }
    const config: Config = { port: 0, host: '127.0.0.1', dataDir: dir, webRoot: web, cookieSecure: false, maxUploadBytes: 1024 };
    const webApp = await buildApp(db, config, { logger: false });
    const get = (url: string) => webApp.inject({ url });
    try {
      // The pre-split Messages service worker at / is replaced by one that removes itself.
      const sw = await get('/sw.js');
      expect(sw.statusCode).toBe(200);
      expect(sw.headers['content-type']).toMatch(/javascript/);
      expect(sw.headers['cache-control']).toBe('no-cache');
      expect(sw.body).toContain('registration.unregister()');

      const cases: [string, string][] = [
        ['/', 'home'],
        ['/?next=/s/', 'home'],
        ['/c/', 'messages'],
        ['/c/12', 'messages'],
        ['/t/', 'todo'],
        ['/t/3', 'todo'],
        ['/t/lists', 'todo'],
        ['/t/3/repeating', 'todo'],
        ['/s/', 'sleep'],
        ['/s/trends', 'sleep'],
        ['/r/', 'recipes'],
        ['/r/new', 'recipes'],
        ['/r/7', 'recipes'],
        ['/r/7/cook', 'recipes'],
        ['/r/7/edit', 'recipes'],
        ['/b/', 'buttons'],
        ['/b/computers', 'buttons'],
      ];
      for (const [url, site] of cases) {
        const res = await get(url);
        expect(res.statusCode, url).toBe(200);
        expect(res.body).toContain(`<title>${site}</title>`);
        expect(res.headers['cache-control']).toBe('no-cache');
      }
      for (const [url, site] of [
        ['/assets/app-123.js', 'home'],
        ['/s/assets/app-123.js', 'sleep'],
        ['/c/assets/app-123.js', 'messages'],
        ['/r/assets/app-123.js', 'recipes'],
      ]) {
        const asset = await get(url);
        expect(asset.body, url).toBe(`// ${site}`);
        expect(asset.headers['cache-control']).toContain('immutable');
      }
      for (const p of ['/c', '/t', '/s', '/r', '/b']) {
        const r = await get(p);
        expect(r.statusCode).toBe(302);
        expect(r.headers.location).toBe(`${p}/`);
      }
      for (const url of ['/key.json', '/c/abc', '/c/12/x', '/t/x', '/s/foo', '/r/7/x', '/r/abc', '/b/x', '/b/1', '/x/', '/c/assets/missing.js', '/c/../todo/dist/index.html'])
        expect((await get(url)).statusCode, url).toBe(404);
    } finally {
      await webApp.close();
    }
  });
});

describe('android apps', () => {
  it('lists and serves the APKs in <data>/apks to people only', async () => {
    const headers = await login('peter', 'password-1');
    const list = async () => (await app.inject({ url: '/api/apks', headers })).json().apks;
    expect(await list()).toEqual([]);

    fs.mkdirSync(path.join(dir, 'apks'));
    fs.writeFileSync(path.join(dir, 'apks', 'sleep.apk'), 'PK-sleep');
    fs.writeFileSync(path.join(dir, 'apks', 'other.apk'), 'PK-other');
    expect(await list()).toEqual([{ app: 'sleep', size: 8, updatedAt: expect.any(Number) }]);

    const res = await app.inject({ url: '/apk/sleep.apk', headers });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('PK-sleep');
    expect(res.headers['content-type']).toBe('application/vnd.android.package-archive');
    expect(res.headers['content-disposition']).toBe('attachment; filename="family-sleep.apk"');

    for (const url of ['/apk/todo.apk', '/apk/other.apk', '/apk/..%2Fapks%2Fsleep.apk'])
      expect((await app.inject({ url, headers })).statusCode, url).toBe(404);
    expect((await app.inject({ url: '/apk/sleep.apk' })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/apks' })).statusCode).toBe(401);
    const bot = { authorization: `Bearer ${createApiToken(db, ids.bot, 'test')}` };
    expect((await app.inject({ url: '/apk/sleep.apk', headers: bot })).statusCode).toBe(403);
  });
});

describe('todo', () => {
  const asPeter = () => login('peter', 'password-1');
  const create = (headers: object, payload: object) => app.inject({ method: 'POST', url: '/api/todo/lists', headers, payload });

  it('keeps personal lists private and shows shared lists to every person', async () => {
    const p = await asPeter();
    const w = await login('wife', 'password-2');
    const mine = (await create(p, { title: 'Presents' })).json().list;
    const ours = (await create(p, { title: 'Shopping', shared: true })).json().list;
    expect(mine).toMatchObject({ title: 'Presents', shared: false, openCount: 0 });
    expect(ours).toMatchObject({ title: 'Shopping', shared: true });

    const titles = async (h: object) => (await app.inject({ url: '/api/todo/lists', headers: h })).json().lists.map((l: any) => l.title);
    expect(await titles(p)).toEqual(['Presents', 'Shopping']);
    expect(await titles(w)).toEqual(['Shopping']);
    expect((await app.inject({ url: `/api/todo/lists/${mine.id}/items`, headers: w })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/todo/lists/${mine.id}/items`, headers: w, payload: { text: 'x' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `/api/todo/lists/${mine.id}`, headers: w })).statusCode).toBe(404);

    // Sharing a personal list, and taking a shared one back as yours.
    await app.inject({ method: 'PATCH', url: `/api/todo/lists/${mine.id}`, headers: p, payload: { shared: true } });
    expect(await titles(w)).toEqual(['Presents', 'Shopping']);
    await app.inject({ method: 'PATCH', url: `/api/todo/lists/${ours.id}`, headers: w, payload: { shared: false } });
    expect(await titles(p)).toEqual(['Presents']);
    expect(await titles(w)).toEqual(['Presents', 'Shopping']);

    // Bots can't use the todo API.
    const token = createApiToken(db, ids.bot, null);
    expect((await app.inject({ url: '/api/todo/lists', headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(403);
  });

  it('adds, checks off, edits, deletes and clears items', async () => {
    const p = await asPeter();
    const w = await login('wife', 'password-2');
    const list = (await create(p, { title: 'Shopping' })).json().list;
    const add = (text: string) => app.inject({ method: 'POST', url: `/api/todo/lists/${list.id}/items`, headers: p, payload: { text } });
    const milk = (await add(' Milk ')).json().item;
    const eggs = (await add('Eggs')).json().item;
    const bread = (await add('Bread')).json().item;
    expect(milk).toMatchObject({ text: 'Milk', done: false, createdBy: ids.peter });
    expect((await add('   ')).statusCode).toBe(400);

    const patch = (id: number, payload: object, headers = p) =>
      app.inject({ method: 'PATCH', url: `/api/todo/items/${id}`, headers, payload });
    expect((await patch(milk.id, { done: true })).json().item.done).toBe(true);
    expect((await patch(milk.id, { done: true }, w)).statusCode).toBe(404); // personal list
    await patch(eggs.id, { text: 'Free-range eggs' });
    const items = (await app.inject({ url: `/api/todo/lists/${list.id}/items`, headers: p })).json().items;
    expect(items.map((i: any) => i.text)).toEqual(['Free-range eggs', 'Bread', 'Milk']); // open first, then done
    const lists = (await app.inject({ url: '/api/todo/lists', headers: p })).json().lists;
    expect(lists[0]).toMatchObject({ openCount: 2, doneCount: 1 });

    expect((await patch(milk.id, { done: false })).json().item.done).toBe(false);
    await patch(bread.id, { done: true });
    expect((await app.inject({ method: 'POST', url: `/api/todo/lists/${list.id}/clear-done`, headers: p })).json()).toEqual({ removed: 1 });
    expect((await app.inject({ method: 'DELETE', url: `/api/todo/items/${eggs.id}`, headers: w })).statusCode).toBe(404);
    await app.inject({ method: 'DELETE', url: `/api/todo/items/${eggs.id}`, headers: p });
    const left = (await app.inject({ url: `/api/todo/lists/${list.id}/items`, headers: p })).json().items;
    expect(left.map((i: any) => i.text)).toEqual(['Milk']);

    // Reordering
    const a = (await add('A')).json().item;
    const b = (await add('B')).json().item;
    const move = (id: number, afterId: number | null, headers = p) =>
      app.inject({ method: 'POST', url: `/api/todo/items/${id}/move`, headers, payload: { afterId } });
    const order = async () =>
      (await app.inject({ url: `/api/todo/lists/${list.id}/items`, headers: p })).json().items.map((i: any) => i.text);
    expect(await order()).toEqual(['Milk', 'A', 'B']);
    expect((await move(b.id, null)).statusCode).toBe(200);
    expect(await order()).toEqual(['B', 'Milk', 'A']);
    await move(b.id, milk.id);
    expect(await order()).toEqual(['Milk', 'B', 'A']);
    expect((await move(b.id, a.id, w)).statusCode).toBe(404); // personal list
    expect((await move(b.id, 99999)).statusCode).toBe(400);
    // Many moves into the same gap still keep the order (renumbering when positions get too close).
    for (let n = 0; n < 60; n++) await move(n % 2 ? b.id : a.id, milk.id);
    expect(await order()).toEqual(['Milk', 'B', 'A']);
    expect((await add('C')).json().item.position).toBeGreaterThan(
      Math.max(...(await app.inject({ url: `/api/todo/lists/${list.id}/items`, headers: p })).json().items.filter((i: any) => i.text !== 'C').map((i: any) => i.position)),
    );
    // Unchecking puts an item back in its place.
    await patch(milk.id, { done: true });
    await patch(milk.id, { done: false });
    expect((await order()).slice(0, 3)).toEqual(['Milk', 'B', 'A']);
    for (const i of [a, b]) await app.inject({ method: 'DELETE', url: `/api/todo/items/${i.id}`, headers: p });

    await app.inject({ method: 'DELETE', url: `/api/todo/lists/${list.id}`, headers: p });
    expect((await app.inject({ url: '/api/todo/lists', headers: p })).json().lists).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM todo_items').get()).toEqual({ n: 0 });
  });

  it('optionally assigns items to a person who can see the list', async () => {
    const p = await asPeter();
    const w = await login('wife', 'password-2');
    const ours = (await create(p, { title: 'Chores', shared: true })).json().list;
    const item = (await app.inject({ method: 'POST', url: `/api/todo/lists/${ours.id}/items`, headers: p, payload: { text: 'Bins' } })).json().item;
    expect(item.assignedTo).toBeNull();
    const patch = (payload: object, headers = p) => app.inject({ method: 'PATCH', url: `/api/todo/items/${item.id}`, headers, payload });

    expect((await patch({ assignedTo: ids.wife })).json().item.assignedTo).toBe(ids.wife);
    expect((await patch({ assignedTo: ids.bot, text: 'Changed' })).statusCode).toBe(400); // bots can't be assigned
    expect((await patch({ assignedTo: 'x' })).statusCode).toBe(400);
    expect((await patch({ done: true }, w)).json().item).toMatchObject({ text: 'Bins', assignedTo: ids.wife, done: true });
    expect((await patch({ assignedTo: null }, w)).json().item.assignedTo).toBeNull();

    // On a personal list only the owner can be assigned; making a list personal drops other assignees.
    await patch({ assignedTo: ids.wife });
    await app.inject({ method: 'PATCH', url: `/api/todo/lists/${ours.id}`, headers: p, payload: { shared: false } });
    const items = (await app.inject({ url: `/api/todo/lists/${ours.id}/items`, headers: p })).json().items;
    expect(items[0].assignedTo).toBeNull();
    expect((await patch({ assignedTo: ids.wife })).statusCode).toBe(400);
    expect((await patch({ assignedTo: ids.peter })).json().item.assignedTo).toBe(ids.peter);

    // Deleting the assignee leaves the item unassigned.
    deleteUser(db, ids.wife);
    await app.inject({ method: 'PATCH', url: `/api/todo/lists/${ours.id}`, headers: p, payload: { shared: true } });
    await patch({ assignedTo: ids.stranger });
    expect(db.prepare('SELECT assigned_to FROM todo_items').get()).toEqual({ assigned_to: ids.stranger });
    deleteUser(db, ids.stranger);
    expect(db.prepare('SELECT assigned_to FROM todo_items').get()).toEqual({ assigned_to: null });
  });

  it('repeating items add an item on schedule, unless the last one is still open', async () => {
    const p = await asPeter();
    const w = await login('wife', 'password-2');
    const list = (await create(p, { title: 'Chores', shared: true })).json().list;
    const items = async () => (await app.inject({ url: `/api/todo/lists/${list.id}/items`, headers: p })).json().items;
    const repeats = async (h = p) => (await app.inject({ url: `/api/todo/lists/${list.id}/repeats`, headers: h })).json().repeats;
    const addRepeat = (payload: object, headers = p) =>
      app.inject({ method: 'POST', url: `/api/todo/lists/${list.id}/repeats`, headers, payload });
    const today = localToday();
    const later = (days: number) => occurrence(today, days, 'day', 1);

    // Starting today adds the first item at once, with the assignee.
    const r = (await addRepeat({ text: 'Call about ID card', every: 1, unit: 'week', assignedTo: ids.wife })).json().repeat;
    expect(r).toMatchObject({ text: 'Call about ID card', every: 1, unit: 'week', startDate: today, nextDate: later(7) });
    let all = await items();
    expect(all).toMatchObject([{ text: 'Call about ID card', assignedTo: ids.wife, repeatId: r.id, done: false }]);
    expect((await app.inject({ url: '/api/todo/lists', headers: p })).json().lists[0].repeatCount).toBe(1);
    expect(await repeats(w)).toHaveLength(1);

    // Nothing more until next week, and not then either while the item is still open.
    expect(addDueRepeats(db, later(3))).toEqual([]);
    expect(addDueRepeats(db, later(7))).toEqual([]);
    expect(await items()).toHaveLength(1);
    // Done this week: the week after adds it again.
    await app.inject({ method: 'PATCH', url: `/api/todo/items/${all[0].id}`, headers: p, payload: { done: true } });
    expect(addDueRepeats(db, later(10))).toEqual([]);
    expect(addDueRepeats(db, later(14))).toHaveLength(1);
    all = await items();
    expect(all.map((i: any) => [i.text, i.done])).toEqual([['Call about ID card', false], ['Call about ID card', true]]);
    // Deleting the item leaves the rule.
    await app.inject({ method: 'DELETE', url: `/api/todo/items/${all[0].id}`, headers: p });
    expect(addDueRepeats(db, later(21))).toHaveLength(1);
    expect(addDueRepeats(db, later(21))).toEqual([]); // once per occurrence

    // Editing the rule updates its open item (unless changed by hand); a future start adds nothing yet.
    const patch = (payload: object) => app.inject({ method: 'PATCH', url: `/api/todo/repeats/${r.id}`, headers: p, payload });
    expect((await patch({ text: 'Call the town hall', assignedTo: null })).json().repeat).toMatchObject({ text: 'Call the town hall', assignedTo: null });
    expect((await items()).filter((i: any) => !i.done)).toMatchObject([{ text: 'Call the town hall', assignedTo: null }]);
    const bins = (await addRepeat({ text: 'Bins', every: 2, unit: 'day', startDate: later(1) })).json().repeat;
    expect(bins.nextDate).toBe(later(1));
    expect((await items()).filter((i: any) => i.text === 'Bins')).toHaveLength(0);

    // Validation and access.
    expect((await addRepeat({ text: ' ' })).statusCode).toBe(400);
    expect((await addRepeat({ text: 'x', unit: 'fortnight' })).statusCode).toBe(400);
    expect((await addRepeat({ text: 'x', every: 0 })).statusCode).toBe(400);
    expect((await addRepeat({ text: 'x', startDate: '2026-02-30' })).statusCode).toBe(400);
    expect((await addRepeat({ text: 'x', assignedTo: ids.bot })).statusCode).toBe(400);
    await app.inject({ method: 'PATCH', url: `/api/todo/lists/${list.id}`, headers: p, payload: { shared: false } });
    expect((await app.inject({ url: `/api/todo/lists/${list.id}/repeats`, headers: w })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `/api/todo/repeats/${r.id}`, headers: w })).statusCode).toBe(404);

    // Deleting the rule keeps its items; deleting the list deletes the rules.
    expect((await app.inject({ method: 'DELETE', url: `/api/todo/repeats/${r.id}`, headers: p })).statusCode).toBe(200);
    expect((await repeats()).map((x: any) => x.text)).toEqual(['Bins']);
    expect((await items()).some((i: any) => i.text === 'Call the town hall')).toBe(true);
    await app.inject({ method: 'DELETE', url: `/api/todo/lists/${list.id}`, headers: p });
    expect(db.prepare('SELECT COUNT(*) AS n FROM todo_repeats').get()).toEqual({ n: 0 });
  });

  it('repeating items can count from when the last one was done', async () => {
    const p = await asPeter();
    const list = (await create(p, { title: 'House', shared: true })).json().list;
    const items = async () => (await app.inject({ url: `/api/todo/lists/${list.id}/items`, headers: p })).json().items;
    const openItem = async () => (await items()).find((i: any) => !i.done);
    const repeat = async () => (await app.inject({ url: `/api/todo/lists/${list.id}/repeats`, headers: p })).json().repeats[0];
    const today = localToday();
    const later = (days: number) => occurrence(today, days, 'day', 1);
    const at = (day: string) => vi.setSystemTime(new Date(`${day}T12:00:00`));

    const r = (
      await app.inject({ method: 'POST', url: `/api/todo/lists/${list.id}/repeats`, headers: p, payload: { text: 'Clean filter', afterDone: true } })
    ).json().repeat;
    expect(r).toMatchObject({ afterDone: true, nextDate: null }); // its first item is on the list now
    expect(await items()).toHaveLength(1);

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // Done 3 days late: the next one comes a week after that, not on the weekly schedule.
      at(later(10));
      await app.inject({ method: 'PATCH', url: `/api/todo/items/${(await openItem()).id}`, headers: p, payload: { done: true } });
      expect((await repeat()).nextDate).toBe(later(17));
      expect(addDueRepeats(db, later(14))).toEqual([]);
      expect(addDueRepeats(db, later(17))).toHaveLength(1);
      expect(addDueRepeats(db, later(17))).toEqual([]);
      // Deleting the open item counts as done too; clearing done items doesn't.
      at(later(20));
      await app.inject({ method: 'DELETE', url: `/api/todo/items/${(await openItem()).id}`, headers: p });
      at(later(22));
      await app.inject({ method: 'POST', url: `/api/todo/lists/${list.id}/clear-done`, headers: p });
      expect((await repeat()).nextDate).toBe(later(27));
      expect(addDueRepeats(db, later(26))).toEqual([]);
      expect(addDueRepeats(db, later(27))).toHaveLength(1);
      // Switching back to the fixed schedule (weekly from today).
      at(later(30));
      await app.inject({ method: 'PATCH', url: `/api/todo/items/${(await openItem()).id}`, headers: p, payload: { done: true } });
      const patched = await app.inject({ method: 'PATCH', url: `/api/todo/repeats/${r.id}`, headers: p, payload: { afterDone: false } });
      expect(patched.json().repeat).toMatchObject({ afterDone: false, nextDate: later(35) });
      expect((await app.inject({ method: 'PATCH', url: `/api/todo/repeats/${r.id}`, headers: p, payload: { afterDone: 'yes' } })).statusCode).toBe(400);
    } finally {
      vi.useRealTimers();
    }
  });

  it('works out repeat dates, keeping month ends', () => {
    expect([0, 1, 2, 3].map((k) => occurrence('2026-01-31', 1, 'month', k))).toEqual(['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30']);
    expect(occurrence('2024-02-29', 1, 'year', 1)).toBe('2025-02-28');
    expect(occurrence('2026-03-27', 2, 'week', 1)).toBe('2026-04-10');
    expect(occurrence('2026-12-30', 3, 'day', 1)).toBe('2027-01-02');
  });

  it('sends live updates for shared lists to everyone and for personal lists to the owner only', async () => {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as any).port;
    const { cookie } = await login('wife', 'password-2');
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie } });
    const events: any[] = [];
    ws.on('message', (d) => events.push(JSON.parse(String(d))));
    await expect.poll(() => events.some((e) => e.type === 'hello')).toBe(true);
    const p = await asPeter();
    const mine = (await create(p, { title: 'Mine' })).json().list;
    const ours = (await create(p, { title: 'Ours', shared: true })).json().list;
    await expect.poll(() => events.filter((e) => e.type === 'todo.changed').map((e) => e.listId)).toEqual([ours.id]);
    expect(mine.id).not.toBe(ours.id);
    ws.close();
  });

  it('deleting a user removes their personal lists and keeps shared ones', async () => {
    const p = await asPeter();
    await create(p, { title: 'Mine' });
    await create(p, { title: 'Ours', shared: true });
    expect(deletionPlan(db, ids.peter).removedLists.map((l) => l.name)).toEqual(['Mine']);
    deleteUser(db, ids.peter);
    expect(db.prepare('SELECT title FROM todo_lists').all()).toEqual([{ title: 'Ours' }]);
  });
});

describe('shopping', () => {
  const asPeter = () => login('peter', 'password-1');
  const add = (headers: object, payload: object) => app.inject({ method: 'POST', url: '/api/shopping/items', headers, payload });
  const patch = (headers: object, id: number, payload: object) =>
    app.inject({ method: 'PATCH', url: `/api/shopping/items/${id}`, headers, payload });
  const list = async (headers: object) => (await app.inject({ url: '/api/shopping/items', headers })).json().items;

  it('is one list shared by every person, and not for bots', async () => {
    const p = await asPeter();
    const w = await login('wife', 'password-2');
    const milk = (await add(p, { text: '  Milk ' })).json().item;
    expect(milk).toMatchObject({ text: 'Milk', labels: [], quantity: '', bought: false, createdBy: ids.peter });
    // Quantity: optional free text.
    expect((await add(p, { text: 'Flour', quantity: ' 2 x 1 kg ' })).json().item.quantity).toBe('2 x 1 kg');
    expect((await patch(w, milk.id, { quantity: '3' })).json().item.quantity).toBe('3');
    expect((await patch(w, milk.id, { quantity: '' })).json().item.quantity).toBe('');
    expect((await patch(w, milk.id, { quantity: 2 })).statusCode).toBe(400);
    expect((await patch(w, milk.id, { quantity: 'x'.repeat(31) })).statusCode).toBe(400);
    expect((await list(w)).map((i: any) => i.text)).toEqual(['Milk', 'Flour']);
    expect((await add(p, { text: '  ' })).statusCode).toBe(400);
    expect((await add(p, { text: 'x', labels: 'dairy' })).statusCode).toBe(400);
    const token = createApiToken(db, ids.bot, null);
    expect((await app.inject({ url: '/api/shopping/items', headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(403);
  });

  it('keeps a manual order that everyone shares', async () => {
    const p = await asPeter();
    const w = await login('wife', 'password-2');
    const shopIds = [];
    for (const t of ['A', 'B', 'C']) shopIds.push((await add(p, { text: t })).json().item.id);
    const move = (id: number, afterId: number | null, headers = p) =>
      app.inject({ method: 'POST', url: `/api/shopping/items/${id}/move`, headers, payload: { afterId } });
    const order = async () => (await list(p)).filter((i: any) => !i.bought).map((i: any) => i.text);
    expect((await move(shopIds[2], null, w)).statusCode).toBe(200);
    expect(await order()).toEqual(['C', 'A', 'B']);
    await move(shopIds[2], shopIds[0]);
    expect(await order()).toEqual(['A', 'C', 'B']);
    expect((await move(shopIds[0], 99999)).statusCode).toBe(400);
    expect((await move(99999, null)).statusCode).toBe(404);
    // A bought item isn't a valid neighbour; buying and un-buying keeps the place.
    await patch(p, shopIds[1], { bought: true });
    expect((await move(shopIds[0], shopIds[1])).statusCode).toBe(400);
    await patch(p, shopIds[1], { bought: false });
    for (let n = 0; n < 60; n++) await move(n % 2 ? shopIds[2] : shopIds[1], shopIds[0]);
    expect(await order()).toEqual(['A', 'C', 'B']);
    expect((await add(p, { text: 'D' })).json().item.text).toBe('D');
    expect(await order()).toEqual(['A', 'C', 'B', 'D']);
  });

  it('lists high priority first, then medium, then low, each in the manual order', async () => {
    const p = await asPeter();
    const item = async (text: string, extra = {}) => (await add(p, { text, ...extra })).json().item;
    const a = await item('A');
    expect(a.priority).toBe('medium');
    const b = await item('B', { priority: 'low' });
    const c = await item('C', { priority: 'high' });
    const d = await item('D', { priority: 'high' });
    const order = async () => (await list(p)).filter((i: any) => !i.bought).map((i: any) => i.text);
    expect(await order()).toEqual(['C', 'D', 'A', 'B']);
    await app.inject({ method: 'POST', url: `/api/shopping/items/${d.id}/move`, headers: p, payload: { afterId: null } });
    expect(await order()).toEqual(['D', 'C', 'A', 'B']);
    expect((await patch(p, b.id, { priority: 'high' })).json().item.priority).toBe('high');
    expect(await order()).toEqual(['D', 'B', 'C', 'A']);
    await patch(p, c.id, { priority: 'low' });
    expect(await order()).toEqual(['D', 'B', 'A', 'C']);
    expect((await patch(p, a.id, { priority: 'urgent' })).statusCode).toBe(400);
    expect((await add(p, { text: 'x', priority: 2 })).statusCode).toBe(400);
    // Adding what's already on the list with a priority updates it.
    expect((await add(p, { text: 'a', priority: 'low' })).json()).toMatchObject({ existing: true, item: { id: a.id, priority: 'low' } });
    // Bought items keep their priority but are listed by when they were bought.
    await patch(p, d.id, { bought: true });
    expect((await list(p)).map((i: any) => i.text)).toEqual(['B', 'A', 'C', 'D']);
  });

  it('labels, buys, clears and remembers labels from the buying history', async () => {
    const p = await asPeter();
    const w = await login('wife', 'password-2');
    const milk = (await add(p, { text: 'Milk', labels: [' Dairy ', 'dairy', '', 'Aldi'] })).json().item;
    expect(milk.labels).toEqual(['Dairy', 'Aldi']);
    const bread = (await add(p, { text: 'Bread' })).json().item;

    // The same thing again, while it's still on the list: no duplicate.
    const again = await add(w, { text: 'milk' });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ existing: true, item: { id: milk.id, quantity: '' } });
    expect((await add(w, { text: 'Milk', quantity: '2' })).json()).toMatchObject({ existing: true, item: { id: milk.id, quantity: '2' } });

    // Bought, then cleared: off the list, but in the history.
    expect((await patch(w, milk.id, { bought: true })).json().item).toMatchObject({ bought: true });
    expect((await list(p)).map((i: any) => [i.text, i.bought])).toEqual([['Bread', false], ['Milk', true]]);
    expect((await app.inject({ method: 'POST', url: '/api/shopping/clear-bought', headers: p })).json()).toEqual({ cleared: 1 });
    expect((await list(p)).map((i: any) => i.text)).toEqual(['Bread']);

    // Added again: it gets the labels it had last time.
    const res = await add(w, { text: ' MILK ' });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ matched: true, item: { text: 'MILK', labels: ['Dairy', 'Aldi'] } });
    // Relabelling it teaches the next match; labels given explicitly win.
    await patch(p, res.json().item.id, { labels: ['Lidl'], bought: true });
    await app.inject({ method: 'POST', url: '/api/shopping/clear-bought', headers: p });
    expect((await add(p, { text: 'milk' })).json()).toMatchObject({ matched: true, item: { labels: ['Lidl'] } });
    expect((await add(p, { text: 'Eggs', labels: ['Dairy'] })).json()).toMatchObject({ matched: false, item: { labels: ['Dairy'] } });

    const history = (await app.inject({ url: '/api/shopping/history', headers: p })).json().items;
    expect(history.map((h: any) => [h.text, h.count, h.labels])).toEqual([
      ['milk', 3, ['Lidl']],
      ['Eggs', 1, ['Dairy']],
      ['Bread', 1, []],
    ]);

    // Forgetting a name removes its cleared history, not what's on the list.
    const forget = await app.inject({ method: 'POST', url: '/api/shopping/history/forget', headers: p, payload: { text: 'Milk' } });
    expect(forget.json()).toEqual({ removed: 2 });
    expect((await list(p)).map((i: any) => i.text)).toEqual(['Bread', 'milk', 'Eggs']);

    // Deleting is for mistakes: the item goes, history included.
    expect((await app.inject({ method: 'DELETE', url: `/api/shopping/items/${bread.id}`, headers: w })).statusCode).toBe(200);
    expect((await app.inject({ method: 'DELETE', url: `/api/shopping/items/${bread.id}`, headers: w })).statusCode).toBe(404);
    expect((await app.inject({ url: '/api/shopping/history', headers: p })).json().items.map((h: any) => h.text)).toEqual(['Eggs', 'milk']);
  });
});

describe('sleep', () => {
  const H = 3_600_000;

  async function setup() {
    const p = await login('peter', 'password-1');
    const res = await app.inject({
      method: 'POST',
      url: '/api/sleep/children',
      headers: p,
      payload: { name: 'Ada', birthDate: '2025-03-01' },
    });
    expect(res.statusCode).toBe(201);
    return { p, child: res.json().child };
  }

  it('shows every child to every person, but not to bots', async () => {
    const { child } = await setup();
    expect(child).toMatchObject({ name: 'Ada', birthDate: '2025-03-01' });
    const w = await login('wife', 'password-2');
    expect((await app.inject({ url: '/api/sleep/children', headers: w })).json().children).toHaveLength(1);
    const token = createApiToken(db, ids.bot, null);
    expect((await app.inject({ url: '/api/sleep/children', headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(403);
    const bad = await app.inject({ method: 'POST', url: '/api/sleep/children', headers: w, payload: { name: 'X', birthDate: '1st May' } });
    expect(bad.statusCode).toBe(400);
    expect((await app.inject({ url: '/api/sleep/children/999/sleeps', headers: w })).statusCode).toBe(404);
  });

  it('logs falling asleep and waking up, and rejects overlaps and impossible times', async () => {
    const { p, child } = await setup();
    const url = `/api/sleep/children/${child.id}/sleeps`;
    const t = Date.now();
    const post = (payload: object) => app.inject({ method: 'POST', url, headers: p, payload });

    // A finished nap, entered afterwards.
    const nap = await post({ startAt: t - 5 * H, endAt: t - 4 * H, note: 'pram' });
    expect(nap.statusCode).toBe(201);
    expect((await post({ startAt: t - 4.5 * H, endAt: t - 3.5 * H })).statusCode).toBe(409);
    expect((await post({ startAt: t - 3 * H, endAt: t - 3.5 * H })).statusCode).toBe(400);
    expect((await post({ startAt: t + H })).statusCode).toBe(400);
    expect((await post({ startAt: t - 30 * H, endAt: t - 5.5 * H })).statusCode).toBe(400); // > 24h

    // Fell asleep now; can't fall asleep again until woken.
    const night = (await post({ startAt: t - 60_000 })).json().sleep;
    expect(night.endAt).toBeNull();
    const again = await post({ startAt: t });
    expect(again.statusCode).toBe(409);
    expect(again.json().error).toMatch(/Already asleep/);

    // The other parent logs the wake-up.
    const w = await login('wife', 'password-2');
    const woke = await app.inject({ method: 'PATCH', url: `/api/sleep/sleeps/${night.id}`, headers: w, payload: { endAt: t } });
    expect(woke.json().sleep).toMatchObject({ startAt: t - 60_000, endAt: t });

    const list = (await app.inject({ url: `${url}?from=${t - 6 * H}&to=${t + H}`, headers: p })).json().sleeps;
    expect(list.map((x: any) => x.note)).toEqual(['pram', '']);
    // Ranges include sleeps that only partly overlap them.
    expect((await app.inject({ url: `${url}?from=${t - 4.5 * H}&to=${t - 4.2 * H}`, headers: p })).json().sleeps).toHaveLength(1);

    await app.inject({ method: 'DELETE', url: `/api/sleep/sleeps/${night.id}`, headers: p });
    expect((await app.inject({ url, headers: p })).json().sleeps).toHaveLength(1);

    await app.inject({ method: 'DELETE', url: `/api/sleep/children/${child.id}`, headers: p });
    expect(db.prepare('SELECT COUNT(*) AS n FROM sleeps').get()).toEqual({ n: 0 });
  });

  it('shares the two camera addresses between people, but not with bots', async () => {
    const p = await login('peter', 'password-1');
    const w = await login('wife', 'password-2');
    const cams = async (h: object) => (await app.inject({ url: '/api/sleep/cameras', headers: h })).json().cameras;
    expect(await cams(w)).toEqual([
      { slot: 1, name: 'Camera 1', url: '' },
      { slot: 2, name: 'Camera 2', url: '' },
    ]);
    const put = (slot: number, payload: object) => app.inject({ method: 'PUT', url: `/api/sleep/cameras/${slot}`, headers: p, payload });
    expect((await put(2, { name: ' Ada ', url: 'rtsp://u:pw@192.168.1.20:554/s1 ' })).statusCode).toBe(200);
    expect((await cams(w))[1]).toEqual({ slot: 2, name: 'Ada', url: 'rtsp://u:pw@192.168.1.20:554/s1' });
    expect((await put(2, { name: 'Ada', url: 'http://x' })).statusCode).toBe(400);
    expect((await put(2, { name: '', url: '' })).statusCode).toBe(400);
    expect((await put(3, { name: 'X', url: '' })).statusCode).toBe(404);
    expect((await put(2, { name: 'Ada', url: '' })).json().cameras[1]).toEqual({ slot: 2, name: 'Ada', url: '' });
    const bot = { authorization: `Bearer ${createApiToken(db, ids.bot, null)}` };
    expect((await app.inject({ url: '/api/sleep/cameras', headers: bot })).statusCode).toBe(403);
  });

  it('tells the other parent live when something changes', async () => {
    const { p, child } = await setup();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as any).port;
    const { cookie } = await login('wife', 'password-2');
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie } });
    const events: any[] = [];
    ws.on('message', (d) => events.push(JSON.parse(String(d))));
    await expect.poll(() => events.some((e) => e.type === 'hello')).toBe(true);
    await app.inject({ method: 'POST', url: `/api/sleep/children/${child.id}/sleeps`, headers: p, payload: { startAt: Date.now() } });
    await expect.poll(() => events.find((e) => e.type === 'sleep.changed')).toEqual({ type: 'sleep.changed', childId: child.id });
    ws.close();
  });
});

describe('cries', () => {
  async function setup() {
    const p = await login('peter', 'password-1');
    await app.inject({ method: 'PUT', url: '/api/sleep/cameras/1', headers: p, payload: { name: 'Room', url: '' } });
    await app.inject({ method: 'PUT', url: '/api/sleep/cameras/2', headers: p, payload: { name: "Ada's room", url: '' } });
    const made = await app.inject({ method: 'POST', url: '/api/sleep/cry-token', headers: p });
    expect(made.statusCode).toBe(201);
    const cry = { authorization: `Bearer ${made.json().secret}` };
    const report = (payload: object, headers: object = cry) => app.inject({ method: 'POST', url: '/api/sleep/cries', headers, payload });
    return { p, cry, report };
  }

  it('records cries forwarded with a cry token, matching the camera by name, once per camera', async () => {
    const { p, cry, report } = await setup();
    const first = await report({ title: "Ada's Room", text: 'Baby crying detected' });
    expect(first.statusCode).toBe(201);
    expect(first.json().cry).toMatchObject({ cameraSlot: 2, cameraName: "Ada's room", reportedBy: ids.peter });
    // The other phone forwards the same notification: kept once.
    const again = await report({ title: "Ada's room", text: 'Baby crying detected' });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ duplicate: true, cry: { id: first.json().cry.id } });
    expect((await report({ title: 'Room', text: 'crying' })).json().cry.cameraSlot).toBe(1);
    expect((await report({ title: 'Tapo', text: 'crying' })).json().cry.cameraSlot).toBe(null);
    // Plain text works too (whatever quotes the notification holds); a duplicate of the one above.
    const plain = await app.inject({
      method: 'POST',
      url: '/api/sleep/cries',
      headers: { ...cry, 'content-type': 'text/plain' },
      payload: 'Baby Crying Detected\n"ROOM": Baby Crying was detected at 2:14:05am.',
    });
    expect(plain.json()).toMatchObject({ duplicate: true, cry: { cameraSlot: 1 } });

    const list = (q = '') => app.inject({ url: `/api/sleep/cries${q}`, headers: p });
    expect((await list()).json().cries.map((c: any) => c.cameraSlot)).toEqual([2, 1, null]);
    const since = first.json().cry.at;
    db.prepare('UPDATE cries SET at = at - 10 WHERE id = ?').run(first.json().cry.id);
    expect((await list(`?since=${since - 5}`)).json().cries.map((c: any) => c.cameraSlot)).toEqual([1, null]);
    expect((await list('?since=x')).statusCode).toBe(400);

    expect((await app.inject({ method: 'DELETE', url: `/api/sleep/cries/${first.json().cry.id}`, headers: p })).statusCode).toBe(200);
    expect((await list()).json().cries).toHaveLength(2);
    expect((await app.inject({ method: 'DELETE', url: '/api/sleep/cries/999', headers: p })).statusCode).toBe(404);
  });

  it("tells the camera player since when the chosen child is asleep", async () => {
    const p = await login('peter', 'password-1');
    const child = (await app.inject({ method: 'POST', url: '/api/sleep/children', headers: p, payload: { name: 'Ada' } })).json().child;
    const poll = async (q: string) => (await app.inject({ url: `/api/sleep/cries?since=0${q}`, headers: p })).json();
    expect(await poll('')).not.toHaveProperty('asleepSince');
    expect((await poll(`&child=${child.id}`)).asleepSince).toBe(null);
    const startAt = Date.now() - 42 * 60_000;
    const made = await app.inject({ method: 'POST', url: `/api/sleep/children/${child.id}/sleeps`, headers: p, payload: { startAt, endAt: null } });
    expect(made.statusCode).toBe(201);
    expect((await poll(`&child=${child.id}`)).asleepSince).toBe(startAt);
    await app.inject({ method: 'PATCH', url: `/api/sleep/sleeps/${made.json().sleep.id}`, headers: p, payload: { endAt: Date.now() } });
    expect((await poll(`&child=${child.id}`)).asleepSince).toBe(null);
  });

  it("finds the camera in Tapo's notification, even one named like the alert", () => {
    const cams = [
      { slot: 1 as const, name: 'Baby' },
      { slot: 2 as const, name: 'Bedroom' },
    ];
    const tapo = (name: string) => `Baby Crying Detected\n"${name}": Baby Crying was detected at 02:14:05am.`;
    expect(matchCamera(cams, tapo('Bedroom'))).toBe(2);
    expect(matchCamera(cams, tapo('Baby'))).toBe(1);
    expect(matchCamera(cams, tapo('Kitchen'))).toBe(null); // another camera: not guessed from "Baby Crying"
    expect(matchCamera(cams, 'Bedroom: crying')).toBe(2); // no quotes: whole words
    expect(matchCamera([{ slot: 1, name: 'Ada' }, { slot: 2, name: 'Room' }], 'Baby Crying Detected\n"Garden": crying')).toBe(null);
    expect(matchCamera([{ slot: 1, name: 'Room' }, { slot: 2, name: 'Room 2' }], 'crying in room 2')).toBe(2);
    expect(matchCamera([{ slot: 1, name: 'Room' }, { slot: 2, name: 'Ada' }], 'crying in the bedroom')).toBe(null);
  });

  it('a cry token only reports cries, and only a cry token does', async () => {
    const { p, cry, report } = await setup();
    expect((await app.inject({ url: '/api/sleep/children', headers: cry })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/sleep/cries', headers: cry })).statusCode).toBe(401);
    expect((await report({}, p)).statusCode).toBe(401);
    const bot = { authorization: `Bearer ${createApiToken(db, ids.bot, null)}` };
    expect((await report({}, bot)).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/sleep/cries', headers: bot })).statusCode).toBe(403);
    expect((await report({}, { authorization: 'Bearer pmc_nope' })).statusCode).toBe(401);

    // A new token replaces the old one; deleting it turns reporting off.
    const info = (await app.inject({ url: '/api/sleep/cry-token', headers: p })).json().token;
    expect(info).toEqual({ createdAt: expect.any(Number), lastUsedAt: null });
    expect((await report({})).statusCode).toBe(201);
    expect((await app.inject({ url: '/api/sleep/cry-token', headers: p })).json().token.lastUsedAt).toEqual(expect.any(Number));
    const second = (await app.inject({ method: 'POST', url: '/api/sleep/cry-token', headers: p })).json().secret;
    expect((await report({})).statusCode).toBe(401);
    expect((await report({}, { authorization: `Bearer ${second}` })).statusCode).toBe(200);
    await app.inject({ method: 'DELETE', url: '/api/sleep/cry-token', headers: p });
    expect((await report({}, { authorization: `Bearer ${second}` })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/sleep/cry-token', headers: p })).json().token).toBe(null);

    // A disabled person's token stops working.
    const third = (await app.inject({ method: 'POST', url: '/api/sleep/cry-token', headers: p })).json().secret;
    setDisabled(db, ids.peter, true);
    expect((await report({}, { authorization: `Bearer ${third}` })).statusCode).toBe(401);
  });
});

describe('AI assistants (OAuth + MCP)', () => {
  const ORIGIN = 'http://localhost:80';
  const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
  const form = (o: Record<string, string>) => new URLSearchParams(o).toString();
  const FORM = { 'content-type': 'application/x-www-form-urlencoded' };

  /**
   * Opens the consent page and submits its form the way a browser does: the page's own hidden fields, and
   * "Origin: null", which is what browsers send for form posts under our Referrer-Policy: no-referrer.
   */
  async function consent(cookie: string, params: Record<string, string>, decision: 'allow' | 'deny', origin = 'null') {
    const pageRes = await app.inject({ url: `/oauth/authorize?${form(params)}`, headers: { cookie } });
    expect(pageRes.statusCode).toBe(200);
    expect(pageRes.body).toContain('Allow');
    const fields = Object.fromEntries(
      [...pageRes.body.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((m) => [m[1], m[2].replace(/&amp;/g, '&')]),
    );
    expect(fields.csrf).toBeTruthy();
    return app.inject({
      method: 'POST',
      url: '/oauth/authorize',
      headers: { cookie, origin, ...FORM },
      payload: form({ ...fields, decision }),
    });
  }

  async function register(redirect = CALLBACK) {
    return app.inject({ method: 'POST', url: '/oauth/register', payload: { redirect_uris: [redirect], client_name: 'Claude' } });
  }

  /** The whole browser + token dance, as the given signed-in person. Returns the token response. */
  async function connect(who = ['peter', 'password-1'] as const) {
    const clientId = (await register()).json().client_id;
    const verifier = crypto.randomBytes(32).toString('base64url');
    const params = {
      response_type: 'code',
      client_id: clientId,
      redirect_uri: CALLBACK,
      code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      state: 'xyz',
      resource: `${ORIGIN}/mcp`,
    };
    const { cookie } = await login(who[0], who[1]);
    const allowed = await consent(cookie, params, 'allow');
    expect(allowed.statusCode).toBe(302);
    const back = new URL(allowed.headers.location as string);
    expect(back.origin + back.pathname).toBe(CALLBACK);
    expect(back.searchParams.get('state')).toBe('xyz');
    expect(back.searchParams.get('iss')).toBe(ORIGIN);
    const code = back.searchParams.get('code')!;
    const tokenReq = (extra: Record<string, string>) =>
      app.inject({
        method: 'POST',
        url: '/oauth/token',
        headers: FORM,
        payload: form({ grant_type: 'authorization_code', client_id: clientId, redirect_uri: CALLBACK, code, ...extra }),
      });
    expect((await tokenReq({ code_verifier: 'wrong'.repeat(10) })).statusCode).toBe(400);
    // A failed attempt spends the code too.
    expect((await tokenReq({ code_verifier: verifier })).json().error).toBe('invalid_grant');
    return { clientId, cookie, params, verifier };
  }

  /** connect() but finishing with a fresh, correctly verified code. */
  async function tokensFor(who = ['peter', 'password-1'] as const) {
    const { clientId, cookie, params, verifier } = await connect(who);
    const allowed = await consent(cookie, params, 'allow', ORIGIN); // browsers that do send Origin work too
    const code = new URL(allowed.headers.location as string).searchParams.get('code')!;
    const res = await app.inject({
      method: 'POST',
      url: '/oauth/token',
      headers: FORM,
      payload: form({ grant_type: 'authorization_code', client_id: clientId, redirect_uri: CALLBACK, code, code_verifier: verifier }),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ token_type: 'Bearer', expires_in: 3600 });
    return { ...res.json(), clientId, cookie } as { access_token: string; refresh_token: string; clientId: string; cookie: string };
  }

  let rpcId = 0;
  async function mcp(token: string, method: string, params: object = {}) {
    const res = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
      payload: { jsonrpc: '2.0', id: ++rpcId, method, params },
    });
    expect(res.statusCode).toBe(200);
    return res.json();
  }
  async function call(token: string, name: string, args: object = {}) {
    const { result } = await mcp(token, 'tools/call', { name, arguments: args });
    const text = result.content[0].text;
    return result.isError ? { error: text } : JSON.parse(text);
  }

  it('publishes discovery metadata and asks for sign-in at /mcp', async () => {
    const res = await app.inject({ method: 'POST', url: '/mcp', payload: {} });
    expect(res.statusCode).toBe(401);
    expect(res.headers['www-authenticate']).toBe(`Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
    const prm = (await app.inject({ url: '/.well-known/oauth-protected-resource/mcp' })).json();
    expect(prm).toMatchObject({ resource: `${ORIGIN}/mcp`, authorization_servers: [ORIGIN] });
    const as = (await app.inject({ url: '/.well-known/oauth-authorization-server' })).json();
    expect(as).toMatchObject({ issuer: ORIGIN, code_challenge_methods_supported: ['S256'], token_endpoint: `${ORIGIN}/oauth/token` });
    expect((await app.inject({ url: '/mcp' })).statusCode).toBe(405);
  });

  it('only lets Claude, ChatGPT and local apps register, and checks the authorize request', async () => {
    expect((await register('https://evil.example/cb')).statusCode).toBe(400);
    expect((await register('https://chatgpt.com/connector_platform_oauth_redirect')).statusCode).toBe(201);
    expect((await register('http://localhost:6274/oauth/callback')).statusCode).toBe(201);

    const clientId = (await register()).json().client_id;
    const { cookie } = await login('peter', 'password-1');
    const base = { response_type: 'code', client_id: clientId, code_challenge: 'abc', code_challenge_method: 'S256' };
    // Unknown redirect: shown as a page, never redirected to.
    const bad = await app.inject({ url: `/oauth/authorize?${form({ ...base, redirect_uri: 'https://claude.ai/other' })}`, headers: { cookie } });
    expect(bad.statusCode).toBe(400);
    // No PKCE: sent back to the client with an error.
    const noPkce = await app.inject({ url: `/oauth/authorize?${form({ ...base, code_challenge_method: 'plain', redirect_uri: CALLBACK })}`, headers: { cookie } });
    expect(new URL(noPkce.headers.location as string).searchParams.get('error')).toBe('invalid_request');
    // Signed out: off to the sign-in page, which comes back here.
    const signedOut = await app.inject({ url: `/oauth/authorize?${form({ ...base, redirect_uri: CALLBACK })}` });
    expect(signedOut.headers.location).toMatch(/^\/\?next=%2Foauth%2Fauthorize%3F/);
    // The consent form only accepts posts from our own page: a forged form has no valid csrf token,
    // and another site's Origin is refused even with one.
    const forged = (payload: Record<string, string>, origin = 'null') =>
      app.inject({ method: 'POST', url: '/oauth/authorize', headers: { cookie, origin, ...FORM }, payload: form(payload) });
    const params = { ...base, redirect_uri: CALLBACK };
    expect((await forged({ ...params, decision: 'allow' })).statusCode).toBe(403);
    expect((await forged({ ...params, decision: 'allow', csrf: 'x'.repeat(64) })).statusCode).toBe(403);
    const pageBody = (await app.inject({ url: `/oauth/authorize?${form(params)}`, headers: { cookie } })).body;
    const token = /name="csrf" value="([^"]+)"/.exec(pageBody)![1];
    expect((await forged({ ...params, decision: 'allow', csrf: token }, 'https://evil.example')).statusCode).toBe(403);
    // Another person's session can't use this token.
    const other = await login('wife', 'password-2');
    const crossUser = await app.inject({
      method: 'POST',
      url: '/oauth/authorize',
      headers: { cookie: other.cookie, origin: 'null', ...FORM },
      payload: form({ ...params, decision: 'allow', csrf: token }),
    });
    expect(crossUser.statusCode).toBe(403);
    // Cancel goes back with access_denied.
    const deny = await consent(cookie, params, 'deny');
    expect(new URL(deny.headers.location as string).searchParams.get('error')).toBe('access_denied');
  });

  it('issues tokens that act as the person, refresh, and can be disconnected', async () => {
    const t = await tokensFor();
    expect((await app.inject({ url: '/api/me', headers: { authorization: `Bearer ${t.access_token}` } })).json().user.username).toBe('peter');
    // Camera addresses hold the cameras' passwords: not for AI assistants.
    expect((await app.inject({ url: '/api/sleep/cameras', headers: { authorization: `Bearer ${t.access_token}` } })).statusCode).toBe(403);
    // Nor can they make a cry token (it would outlive the connection), but they can read the cries.
    expect((await app.inject({ method: 'POST', url: '/api/sleep/cry-token', headers: { authorization: `Bearer ${t.access_token}` } })).statusCode).toBe(403);
    expect((await app.inject({ url: '/api/sleep/cries', headers: { authorization: `Bearer ${t.access_token}` } })).statusCode).toBe(200);

    const refresh = (token: string) =>
      app.inject({
        method: 'POST',
        url: '/oauth/token',
        headers: FORM,
        payload: form({ grant_type: 'refresh_token', client_id: t.clientId, refresh_token: token }),
      });
    const r1 = await refresh(t.refresh_token);
    expect(r1.statusCode).toBe(200);
    expect((await refresh(t.refresh_token)).statusCode).toBe(400); // rotated: the old one is spent

    const conns = (await app.inject({ url: '/api/oauth/connections', headers: { cookie: t.cookie } })).json().connections;
    expect(conns).toEqual([expect.objectContaining({ name: 'Claude' })]);
    await app.inject({ method: 'DELETE', url: `/api/oauth/connections/${conns[0].id}`, headers: { cookie: t.cookie } });
    expect((await app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${r1.json().access_token}` }, payload: {} })).statusCode).toBe(401);
    expect((await refresh(r1.json().refresh_token)).statusCode).toBe(400);

    // Disabling the person cuts off their assistants too.
    const t2 = await tokensFor();
    setDisabled(db, ids.peter, true);
    expect((await app.inject({ url: '/api/me', headers: { authorization: `Bearer ${t2.access_token}` } })).statusCode).toBe(401);
  });

  it('runs to-do, sleep and messages tools as the connected person', async () => {
    const { access_token: peter } = await tokensFor();
    const { access_token: wife } = await tokensFor(['wife', 'password-2']);
    const { result } = await mcp(peter, 'tools/list');
    expect(result.tools.map((t: any) => t.name)).toEqual(expect.arrayContaining(['add_todo_items', 'log_fell_asleep', 'send_message']));
    // ChatGPT silently leaves out tools it doesn't accept: keep descriptions within 1024 characters and schemas free of null.
    for (const t of result.tools) {
      expect(t.description.length, t.name).toBeLessThanOrEqual(1024);
      expect(JSON.stringify(t.inputSchema), t.name).not.toMatch(/anyOf|"null"/);
    }

    // To-do: personal lists stay private; names work instead of ids.
    await call(peter, 'create_todo_list', { title: 'Shopping', shared: true });
    await call(peter, 'create_todo_list', { title: 'Presents', shared: false });
    const added = await call(wife, 'add_todo_items', { list: 'shopping', items: ['Milk', 'Eggs'], assign_to: 'peter' });
    expect(added.added).toEqual([
      { id: expect.any(Number), text: 'Milk', done: false, assignedTo: 'Peter' },
      { id: expect.any(Number), text: 'Eggs', done: false, assignedTo: 'Peter' },
    ]);
    expect((await call(wife, 'get_todo_items', { list: 'Presents' })).error).toMatch(/No list matches/);
    expect((await call(peter, 'update_todo_item', { list: 'Shopping', item: 'milk', done: true })).item.done).toBe(true);
    expect((await call(peter, 'get_todo_items', { list: 'Shopping' })).items.map((i: any) => i.text)).toEqual(['Eggs']);
    await call(peter, 'add_todo_items', { list: 'Shopping', items: ['Bread', 'Jam'] });
    await call(peter, 'move_todo_item', { list: 'Shopping', item: 'jam', to: 'first' });
    const moved = await call(peter, 'move_todo_item', { list: 'Shopping', item: 'eggs', to: 'after', after_item: 'bread' });
    expect(moved.items.map((i: any) => i.text)).toEqual(['Jam', 'Bread', 'Eggs']);
    expect((await call(peter, 'move_todo_item', { list: 'Shopping', item: 'jam', to: 'last' })).items.map((i: any) => i.text)).toEqual(['Bread', 'Eggs', 'Jam']);
    const row = db.prepare("SELECT created_by FROM todo_items WHERE text = 'Eggs'").get() as any;
    expect(row.created_by).toBe(ids.wife);

    // Repeating items.
    const rep = await call(peter, 'add_repeating_todo_item', { list: 'Shopping', text: 'Water plants', unit: 'week', assign_to: 'wife' });
    expect(rep.repeating).toMatchObject({ text: 'Water plants', every: '1 week', assignedTo: 'Wife' });
    expect((await call(peter, 'get_todo_items', { list: 'Shopping' })).items.at(-1)).toMatchObject({ text: 'Water plants', addedByRepeat: true });
    expect((await call(wife, 'update_repeating_todo_item', { list: 'Shopping', repeating_item: 'water', every: 2 })).repeating.every).toBe('2 weeks');
    expect((await call(wife, 'list_repeating_todo_items', { list: 'Shopping' })).repeating).toHaveLength(1);
    expect((await call(wife, 'update_repeating_todo_item', { list: 'Shopping', repeating_item: 'water', after_done: true })).repeating).toMatchObject({
      countsFrom: 'when the last item it added was done or deleted',
      nextDate: 'one step after the open item is done',
    });
    expect(await call(peter, 'delete_repeating_todo_item', { list: 'Shopping', repeating_item: 'water' })).toMatchObject({ stopped: 'Water plants' });
    await call(peter, 'delete_todo_item', { list: 'Shopping', item: 'water' });

    // Shopping: labels come back from the buying history.
    await call(peter, 'add_shopping_items', { items: [{ text: 'Coffee', labels: ['Aldi'] }] });
    await call(peter, 'update_shopping_item', { item: 'coff', bought: true });
    await call(peter, 'clear_bought_items');
    const again = await call(wife, 'add_shopping_items', { items: [{ text: 'coffee' }, { text: 'Coffee' }] });
    expect(again.added).toEqual([
      { id: expect.any(Number), text: 'coffee', labels: ['Aldi'], priority: 'medium', bought: false, labelsFromHistory: true },
      { id: expect.any(Number), text: 'coffee', labels: ['Aldi'], priority: 'medium', bought: false, alreadyOnList: true },
    ]);
    await call(peter, 'add_shopping_items', { items: [{ text: 'Tea' }, { text: 'Jam' }] });
    expect((await call(peter, 'move_shopping_item', { item: 'jam', to: 'first' })).items.map((i: any) => i.text)).toEqual(['Jam', 'coffee', 'Tea']);
    expect((await call(peter, 'move_shopping_item', { item: 'jam', to: 'after', after_item: 'tea' })).items.map((i: any) => i.text)).toEqual(['coffee', 'Tea', 'Jam']);
    // Priority: high first; "last" means last among its own priority.
    expect((await call(peter, 'update_shopping_item', { item: 'tea', priority: 'high' })).priority).toBe('high');
    expect((await call(peter, 'move_shopping_item', { item: 'tea', to: 'last' })).items.map((i: any) => i.text)).toEqual(['Tea', 'coffee', 'Jam']);
    expect((await call(peter, 'get_shopping_list', { priority: 'high' })).items.map((i: any) => i.text)).toEqual(['Tea']);
    await call(peter, 'add_shopping_items', { items: [{ text: 'Salt', priority: 'low' }] });
    expect((await call(peter, 'get_shopping_list', {})).items.map((i: any) => [i.text, i.priority])).toEqual([
      ['Tea', 'high'],
      ['coffee', 'medium'],
      ['Jam', 'medium'],
      ['Salt', 'low'],
    ]);
    for (const t of ['Tea', 'Jam', 'Salt']) await call(peter, 'delete_shopping_item', { item: t });
    const shop = await call(peter, 'get_shopping_list', { include_history: true });
    expect(shop.items.map((i: any) => i.text)).toEqual(['coffee']);
    expect(shop.history).toEqual([{ text: 'coffee', labels: ['Aldi'], times: 2 }]);

    // Sleep.
    db.prepare("INSERT INTO children (name, created_at) VALUES ('Ada', 0)").run();
    const asleep = await call(peter, 'log_fell_asleep', { minutes_ago: 30 });
    expect(asleep).toMatchObject({ child: 'Ada', state: 'asleep', for: '30m' });
    expect((await call(peter, 'log_fell_asleep', {})).error).toMatch(/Already asleep/);
    expect(await call(wife, 'log_woke_up', { minutes_ago: 5 })).toMatchObject({ state: 'awake', for: '5m' });
    const log = await call(peter, 'list_sleeps', { days: 1 });
    expect(log.days[0].sleeps).toEqual([expect.objectContaining({ duration: '25m' })]);
    db.prepare("INSERT INTO cameras (slot, name, url, updated_at) VALUES (1, 'Nursery', 'rtsp://secret', 0)").run();
    db.prepare('INSERT INTO cries (at, camera_slot, created_at) VALUES (?, 1, 0), (?, NULL, 0)').run(Date.now() - 60_000, Date.now());
    const cries = await call(wife, 'list_cries', { days: 2 });
    expect(cries).toMatchObject({ count: 2, cries: [{ camera: 'Nursery' }, { camera: 'unknown' }] });
    expect(JSON.stringify(cries)).not.toContain('secret');

    // Messages: find the chat by the other person's name.
    const sent = await call(peter, 'send_message', { chat: 'Wife', text: 'Running late' });
    expect(sent.sent.text).toBe('Running late');
    const read = await call(wife, 'read_messages', { chat: 'peter' });
    expect(read.messages.at(-1)).toMatchObject({ from: 'Peter', text: 'Running late' });
    expect((await call(wife, 'list_chats')).chats[0]).toMatchObject({ name: 'Peter', unread: 1 });
  });

  it('saves, finds, scales and edits recipes, but never deletes them', async () => {
    const { access_token: peter } = await tokensFor();
    const saved = await call(peter, 'add_recipe', {
      title: 'Pancakes',
      servings: 2,
      tags: ['Breakfast', 'quick'],
      image_url: 'https://img.example/pancakes.png',
      ingredients: [
        { key: 'flour', name: 'plain flour', amount: 120, unit: 'g' },
        { key: 'eggs', name: 'eggs', amount: 2 },
        { key: 'salt', name: 'salt', note: 'a pinch' },
      ],
      steps: [{ text: 'Whisk the {{eggs}} into the {{flour}}, then add {{salt}} and {{sugar}}.' }, { text: 'Rest the batter.', durationMin: 10, passive: true }],
    });
    expect(saved.saved).toMatchObject({ title: 'Pancakes', addedBy: 'Peter (me)', hasPicture: true, tags: ['breakfast', 'quick'] });
    expect(saved.warnings).toEqual(['Step 1 references {{sugar}}, but no ingredient has that key.']);

    const big = await call(peter, 'get_recipe', { recipe: 'pancak', servings: 3 });
    expect(big.readable.ingredients).toEqual(['180 g plain flour', '3 eggs', 'salt, a pinch']);
    expect(big.readable.steps).toEqual(['1. Whisk the 3 eggs into the 180 g plain flour, then add salt and sugar.', '2. Rest the batter. (10 min, waiting)']);

    expect((await call(peter, 'search_recipes', { query: 'flour' })).recipes.map((r: any) => r.title)).toEqual(['Pancakes']);
    expect((await call(peter, 'search_recipes', { tag: 'dinner' })).count).toBe(0);
    expect((await call(peter, 'search_recipes', { added_by: 'me' })).count).toBe(1);

    const edited = await call(peter, 'update_recipe', { recipe: 'Pancakes', notes: 'Kids loved it' });
    expect(edited.saved.notes).toBe('Kids loved it');
    expect(edited.warnings).toBeUndefined();
    expect(db.prepare('SELECT COUNT(*) AS n FROM recipe_versions').get()).toEqual({ n: 1 });

    const shop = await call(peter, 'add_recipe_to_shopping_list', { recipe: 'pancakes', servings: 4, skip: ['eggs'] });
    expect(shop.added).toEqual([{ text: 'plain flour', quantity: '240 g', alreadyOnList: false }]);

    const { result } = await mcp(peter, 'tools/list');
    expect(result.tools.map((t: any) => t.name)).not.toContain('delete_recipe');
    const del = await app.inject({ method: 'DELETE', url: `/api/recipes/${saved.saved.id}`, headers: { authorization: `Bearer ${peter}` } });
    expect(del.statusCode).toBe(403);
  });

  it('fills the Gigatron cart and links to it, leaving delivery and payment to the shop', async () => {
    const { access_token: peter } = await tokensFor();
    const { access_token: wife } = await tokensFor(['wife', 'password-2']);
    expect((await call(peter, 'gigatron_cart')).error).toMatch(/Not logged in/);

    // Log in by emailed code.
    expect((await call(peter, 'gigatron_login', { email: 'peter@example.com' })).codeSentTo).toBe('peter@example.com');
    expect(gigatron.state.sentTo).toEqual(['peter@example.com']);
    expect((await call(peter, 'gigatron_login', { code: '000000' })).error).toBe('That code is wrong or expired');
    gigatron.state.siteRefuses = true; // gigatron.rs itself must take the login too, or nothing claims success
    expect((await call(peter, 'gigatron_login', { code: '123456' })).error).toMatch(/gigatron\.rs didn't accept the login/);
    gigatron.state.siteRefuses = false;
    expect(await call(peter, 'gigatron_login', { code: '123 456' })).toMatchObject({ loggedIn: true, email: 'peter@example.com' });
    expect((await call(wife, 'gigatron_cart')).error).toMatch(/Not logged in/); // each person has their own login

    const found = await call(peter, 'gigatron_search', { query: 'kabl' });
    expect(found.products).toEqual([{ sku: '111', name: 'USB kabl 2m', brand: 'X', price: expect.stringMatching(/^1\.499,00 RSD$/), productPage: 'https://gigatron.rs/proizvod/usb-kabl-2m', available: true }]);

    // Every cart result links to the cart, which is the account's cart on gigatron.rs.
    let cart = (await call(peter, 'gigatron_add_to_cart', { sku: '111', quantity: 2 })).cart;
    expect(gigatron.state.savedCart).toBe('of1');
    expect(cart).toMatchObject({ link: 'https://gigatron.rs/korpa', total: expect.stringMatching(/^2\.998,00 RSD$/) });
    await call(peter, 'gigatron_add_to_cart', { sku: '111' });
    cart = (await call(peter, 'gigatron_add_to_cart', { sku: '222' })).cart;
    expect(cart.items.map((i: any) => [i.sku, i.quantity])).toEqual([['111', 3], ['222', 1]]);
    expect(cart.items.map((i: any) => i.productPage)).toEqual(['https://gigatron.rs/proizvod/usb-kabl-2m', 'https://gigatron.rs/proizvod/mis-bezicni']);
    expect((await call(peter, 'gigatron_cart')).cart.link).toBe('https://gigatron.rs/korpa');

    cart = (await call(peter, 'gigatron_set_cart_quantity', { sku: '222', quantity: 0 })).cart;
    expect(cart.items.map((i: any) => i.sku)).toEqual(['111']);
    expect((await call(peter, 'gigatron_set_cart_quantity', { sku: '222', quantity: 1 })).error).toBe('That product is not in the cart');
    expect(gigatron.state.attachments).toEqual([]); // delivery address and payment stay as the shop's profile sets them

    // Removing several at once (unknown ones are reported), then emptying the cart.
    await call(peter, 'gigatron_add_to_cart', { sku: '222', quantity: 2 });
    const removed = await call(peter, 'gigatron_remove_from_cart', { skus: ['111', '999'] });
    expect(removed).toMatchObject({ removed: [{ sku: '111', name: 'USB kabl 2m' }], notInCart: ['999'] });
    expect(removed.cart.items.map((i: any) => [i.sku, i.quantity])).toEqual([['222', 2]]);
    await call(peter, 'gigatron_add_to_cart', { sku: '111' });
    const emptied = await call(peter, 'gigatron_remove_from_cart', { all: true });
    expect(emptied.removed.map((r: any) => r.sku)).toEqual(['222', '111']);
    expect(emptied.cart).toMatchObject({ items: [], total: expect.stringMatching(/^0,00 RSD$/) });
    expect(emptied.cart.link).toBeUndefined();
    expect((await call(peter, 'gigatron_remove_from_cart', {})).error).toMatch(/Give the skus/);

    // Bots get nothing; logging out forgets the shop login.
    const bot = createApiToken(db, ids.bot, 'test');
    expect((await app.inject({ url: '/api/gigatron', headers: { authorization: `Bearer ${bot}` } })).statusCode).toBe(403);
    await app.inject({ method: 'DELETE', url: '/api/gigatron/login', headers: { authorization: `Bearer ${peter}` } });
    expect((await call(peter, 'gigatron_cart')).error).toMatch(/Not logged in/);
  });
});

describe('recipe text', () => {
  const ings: Ingredient[] = [
    { key: 'flour', name: 'plain flour', amount: 200, unit: 'g', note: '', scalable: true, group: '' },
    { key: 'eggs', name: 'eggs', amount: 2, unit: '', note: '', scalable: true, group: '' },
    { key: 'sugar', name: 'sugar', amount: 100, unit: 'g', note: '', scalable: true, group: '' },
    { key: 'tin', name: 'round tin', amount: 24, unit: 'cm', note: '', scalable: false, group: '' },
    { key: 'oil', name: 'oil', amount: 1.5, unit: 'tbsp', note: '', scalable: true, group: '' },
  ];

  it('fills in scaled, rounded amounts', () => {
    const text = 'Mix the {{flour}} and {{eggs}} with {{sugar|50 g}} in the {{tin}}, add {{oil}} and {{butter}}.';
    expect(renderStep(text, ings, 1)).toBe('Mix the 200 g plain flour and 2 eggs with 50 g sugar in the 24 cm round tin, add 1½ tbsp oil and butter.');
    expect(renderStep(text, ings, 4 / 3)).toBe('Mix the 270 g plain flour and 3 eggs with 65 g sugar in the 24 cm round tin, add 2 tbsp oil and butter.');
    expect(renderStep('{{eggs}}', ings, 0.25)).toBe('½ eggs');
  });

  it('reads amounts written in a step', () => {
    expect(parseAmount('100 g')).toEqual({ amount: 100, unit: 'g' });
    expect(parseAmount('1 1/2 tbsp')).toEqual({ amount: 1.5, unit: 'tbsp' });
    expect(parseAmount('½')).toEqual({ amount: 0.5, unit: '' });
    expect(parseAmount('half')).toBeNull();
  });

  it('warns about unknown and unused keys', () => {
    expect(recipeWarnings(ings.slice(0, 2), [{ text: 'Add {{flour}} and {{milk}}.', durationMin: null, passive: false }])).toEqual([
      'Step 1 references {{milk}}, but no ingredient has that key.',
      'Ingredient "eggs" ({{eggs}}) is not referenced in any step.',
    ]);
  });
});

describe('recipes (EatWell)', () => {
  const recipe = {
    title: 'Lentil soup',
    servings: 4,
    tags: ['Soup', 'vegan'],
    ingredients: [
      { key: 'lentils', name: 'red lentils', amount: 250, unit: 'g' },
      { name: 'Onion', amount: 1 },
      { key: 'salt', name: 'salt', amount: null, note: 'to taste' },
    ],
    steps: ['Fry the {{onion}}.', { text: 'Simmer the {{lentils}} with {{salt}}.', durationMin: 20, passive: true }],
  };

  it('saves recipes for everyone, records who added them and keeps every version', async () => {
    const p = await login('peter', 'password-1');
    const w = await login('wife', 'password-2');
    const res = await app.inject({ method: 'POST', url: '/api/recipes', headers: p, payload: recipe });
    expect(res.statusCode).toBe(201);
    const r = res.json().recipe;
    expect(r).toMatchObject({ addedBy: ids.peter, tags: ['soup', 'vegan'], image: null });
    expect(r.ingredients[1]).toEqual({ key: 'onion', name: 'Onion', amount: 1, unit: '', note: '', scalable: true, group: '' });
    expect(r.steps[0]).toEqual({ text: 'Fry the {{onion}}.', durationMin: null, passive: false });
    expect(res.json().warnings).toEqual([]);

    const bot = await app.inject({ url: '/api/recipes', headers: { authorization: `Bearer ${createApiToken(db, ids.bot, null)}` } });
    expect(bot.statusCode).toBe(403);
    expect((await app.inject({ url: '/api/recipes?q=lentil', headers: w })).json().recipes).toHaveLength(1);
    expect((await app.inject({ url: '/api/recipes?q=onion%20soup', headers: w })).json().recipes).toHaveLength(1);
    expect((await app.inject({ url: '/api/recipes?q=chicken', headers: w })).json().recipes).toHaveLength(0);

    const edit = await app.inject({ method: 'PATCH', url: `/api/recipes/${r.id}`, headers: w, payload: { title: 'Red lentil soup', servings: 0 } });
    expect(edit.statusCode).toBe(400);
    await app.inject({ method: 'PATCH', url: `/api/recipes/${r.id}`, headers: w, payload: { title: 'Red lentil soup' } });
    // Saving again without a change (the editor's Save) adds no version.
    const same = await app.inject({ method: 'PATCH', url: `/api/recipes/${r.id}`, headers: p, payload: { ...r, title: 'Red lentil soup' } });
    expect(same.statusCode).toBe(200);
    const after = (await app.inject({ url: `/api/recipes/${r.id}`, headers: p })).json().recipe;
    expect(after).toMatchObject({ title: 'Red lentil soup', addedBy: ids.peter, updatedBy: ids.wife });

    const versions = (await app.inject({ url: `/api/recipes/${r.id}/versions`, headers: p })).json().versions;
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({ replacedBy: ids.wife, recipe: { title: 'Lentil soup' } });
    await app.inject({ method: 'POST', url: `/api/recipes/${r.id}/versions/${versions[0].id}/restore`, headers: p });
    expect((await app.inject({ url: `/api/recipes/${r.id}`, headers: p })).json().recipe.title).toBe('Lentil soup');
    expect((await app.inject({ url: `/api/recipes/${r.id}/versions`, headers: p })).json().versions).toHaveLength(2);

    expect((await app.inject({ method: 'DELETE', url: `/api/recipes/${r.id}`, headers: p })).statusCode).toBe(200);
    expect((await app.inject({ url: `/api/recipes/${r.id}`, headers: p })).statusCode).toBe(404);
  });

  it('stores pictures from a link or an upload, and keeps the recipe when a link fails', async () => {
    const p = await login('peter', 'password-1');
    const bad = await app.inject({ method: 'POST', url: '/api/recipes', headers: p, payload: { ...recipe, imageUrl: 'https://img.example/missing.png' } });
    expect(bad.statusCode).toBe(201);
    expect(bad.json().recipe.image).toBeNull();
    expect(bad.json().warnings[0]).toMatch(/^Picture not saved/);

    const res = await app.inject({ method: 'PATCH', url: `/api/recipes/${bad.json().recipe.id}`, headers: p, payload: { imageUrl: 'https://img.example/soup.png' } });
    const image = res.json().recipe.image as string;
    expect(image).toMatch(/^[0-9a-f]{24}\.webp$/);
    const full = await app.inject({ url: `/api/recipes/images/${image}`, headers: p });
    expect(full.headers['content-type']).toBe('image/webp');
    expect((await sharp(full.rawPayload).metadata()).width).toBe(800);
    const thumb = await app.inject({ url: `/api/recipes/images/${image.replace('.webp', '.thumb.webp')}`, headers: p });
    expect((await sharp(thumb.rawPayload).metadata()).width).toBe(480);
    expect((await app.inject({ url: `/api/recipes/images/${image}` })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/recipes/images/..%2Ftest.db', headers: p })).statusCode).toBe(404);

    const boundary = 'x-boundary';
    const png = await sharp({ create: { width: 30, height: 20, channels: 3, background: '#c00' } }).png().toBuffer();
    const upload = await app.inject({
      method: 'POST',
      url: `/api/recipes/${bad.json().recipe.id}/image`,
      headers: { ...p, 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\nContent-Type: image/png\r\n\r\n`),
        png,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]),
    });
    expect(upload.statusCode).toBe(200);
    expect(upload.json().recipe.image).not.toBe(image);
  });

  it('refuses picture links into the server’s own network', async () => {
    await expect(downloadImage('http://127.0.0.1/x.png')).rejects.toThrow(/public internet/);
    await expect(downloadImage('http://[::1]/x.png')).rejects.toThrow(/public internet/);
    await expect(downloadImage('file:///etc/passwd')).rejects.toThrow(/https/);
  });

  it('puts ingredients on the shopping list at the chosen servings', async () => {
    const p = await login('peter', 'password-1');
    const r = (await app.inject({ method: 'POST', url: '/api/recipes', headers: p, payload: recipe })).json().recipe;
    await app.inject({ method: 'POST', url: '/api/shopping/items', headers: p, payload: { text: 'onion' } });
    const res = await app.inject({ method: 'POST', url: `/api/recipes/${r.id}/shopping`, headers: p, payload: { servings: 6 } });
    expect(res.json().added).toEqual([
      { text: 'red lentils', quantity: '380 g', alreadyOnList: false },
      { text: 'onion', quantity: '1½', alreadyOnList: true },
    ]);
    const list = (await app.inject({ url: '/api/shopping/items', headers: p })).json().items;
    expect(list.map((i: any) => [i.text, i.quantity])).toEqual([
      ['onion', '1½'],
      ['red lentils', '380 g'],
    ]);
  });
});

describe('buttons', () => {
  /** A stand-in for laptop-buttons/agent.mjs: connects with the token, reports scripts, records run requests. */
  async function fakeAgent(port: number, token: string, scripts: string[]) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/buttons/agent`);
    const got: any[] = [];
    const closed = new Promise<number>((r) => ws.on('close', (c) => r(c)));
    ws.on('message', (d) => got.push(JSON.parse(String(d))));
    await new Promise((r) => ws.on('open', r));
    ws.send(JSON.stringify({ type: 'hello', token, scripts }));
    return { ws, got, closed, send: (m: object) => ws.send(JSON.stringify(m)) };
  }

  async function setup() {
    const p = await login('peter', 'password-1');
    const w = await login('wife', 'password-2');
    const made = await app.inject({ method: 'POST', url: '/api/buttons/machines', headers: p, payload: { name: 'Laptop' } });
    expect(made.statusCode).toBe(201);
    const { machine, token } = made.json();
    expect(token).toMatch(/^pmb_/);
    expect(machine).toMatchObject({ name: 'Laptop', online: false, lastSeenAt: null, scripts: [] });
    const list = (h: object) => app.inject({ url: '/api/buttons', headers: h }).then((r) => r.json());
    const listen = async (port = 0) => {
      await app.listen({ port, host: '127.0.0.1' });
      return (app.server.address() as any).port as number;
    };
    return { p, w, machine, token, list, listen };
  }

  it('runs a script on the computer when its button is pressed, and only the owner sees it until shared', async () => {
    const { p, w, machine, token, list, listen } = await setup();
    const port = await listen();
    const agent = await fakeAgent(port, token, ['backup.sh', 'lights off.py', '../evil']);
    await expect.poll(() => agent.got.find((m) => m.type === 'welcome')?.name).toBe('Laptop');
    // A list with a bad name is refused whole; the computer counts as having none.
    expect((await list(p)).machines[0]).toMatchObject({ online: true, scripts: [] });
    agent.send({ type: 'scripts', scripts: ['lights off.py', 'backup.sh'] });
    await expect.poll(async () => (await list(p)).machines[0].scripts).toEqual(['backup.sh', 'lights off.py']);

    const add = (payload: object, h: object = p) => app.inject({ method: 'POST', url: '/api/buttons', headers: h, payload });
    expect((await add({ machineId: machine.id, script: 'backup.sh', label: '' })).statusCode).toBe(400);
    expect((await add({ machineId: machine.id, script: '../x', label: 'X' })).statusCode).toBe(400);
    expect((await add({ machineId: machine.id, script: 'backup.sh', label: 'X', color: 'red' })).statusCode).toBe(400);
    // Only on one's own computers.
    expect((await add({ machineId: machine.id, script: 'backup.sh', label: 'Mine now' }, w)).statusCode).toBe(400);
    const res = await add({ machineId: machine.id, script: 'backup.sh', label: 'Backup', icon: '💾', color: '#22aa66' });
    expect(res.statusCode).toBe(201);
    const button = res.json().button;
    expect(button).toMatchObject({ label: 'Backup', icon: '💾', color: '#22aa66', shared: false, mine: true, online: true, scriptFound: true, lastRun: null });

    // Private: the others neither see nor press it.
    expect((await list(w)).buttons).toEqual([]);
    const press = (h: object) => app.inject({ method: 'POST', url: `/api/buttons/${button.id}/run`, headers: h });
    expect((await press(w)).statusCode).toBe(404);

    const run = await press(p);
    expect(run.statusCode).toBe(202);
    const runId = run.json().run.id;
    await expect.poll(() => agent.got.find((m) => m.type === 'run')).toEqual({ type: 'run', runId, script: 'backup.sh' });
    expect((await press(p)).json().error).toBe('Already running');
    agent.send({ type: 'done', runId, exitCode: 0, output: 'all saved' });
    await expect.poll(async () => (await list(p)).buttons[0].lastRun?.status).toBe('ok');
    expect((await list(p)).buttons[0].lastRun).toMatchObject({ exitCode: 0, output: 'all saved', pressedBy: ids.peter });

    // Shared: everyone sees and presses it, but only the owner changes it or sees others' output.
    const patch = (payload: object, h: object = p) => app.inject({ method: 'PATCH', url: `/api/buttons/${button.id}`, headers: h, payload });
    expect((await patch({ shared: true })).json().button.shared).toBe(true);
    const seen = (await list(w)).buttons;
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ mine: false, ownerName: 'Peter', machineName: 'Laptop', lastRun: { status: 'ok', output: null } });
    expect((await patch({ label: 'Mine' }, w)).statusCode).toBe(403);
    expect((await app.inject({ method: 'DELETE', url: `/api/buttons/${button.id}`, headers: w })).statusCode).toBe(403);
    const wifeRun = (await press(w)).json().run.id;
    await expect.poll(() => agent.got.filter((m) => m.type === 'run').length).toBe(2);
    agent.send({ type: 'done', runId: wifeRun, exitCode: 3, output: 'disk full' });
    await expect.poll(async () => (await list(w)).buttons[0].lastRun?.status).toBe('failed');
    expect((await list(w)).buttons[0].lastRun).toMatchObject({ exitCode: 3, output: 'disk full' });
    expect((await list(p)).buttons[0].lastRun.output).toBe('disk full');
    const runs = (h: object) => app.inject({ url: `/api/buttons/${button.id}/runs`, headers: h }).then((r) => r.json().runs);
    expect(await runs(p)).toHaveLength(2);
    expect(await runs(w)).toHaveLength(1); // only her own

    // A script gone from the folder can't be pressed.
    agent.send({ type: 'scripts', scripts: ['lights off.py'] });
    await expect.poll(async () => (await list(p)).buttons[0].scriptFound).toBe(false);
    expect((await press(p)).statusCode).toBe(409);

    // The stranger, bots and AI assistants: no.
    const s = await login('stranger', 'password-3');
    expect((await list(s)).buttons).toHaveLength(1); // shared with every person
    const bot = { authorization: `Bearer ${createApiToken(db, ids.bot, 'test')}` };
    expect((await app.inject({ url: '/api/buttons', headers: bot })).statusCode).toBe(403);
    db.prepare(`INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES ('c1', 'Claude', '[]', 0)`).run();
    const grant = Number(db.prepare(`INSERT INTO oauth_grants (client_id, user_id, created_at, last_used_at) VALUES ('c1', ?, 0, 0)`).run(ids.peter).lastInsertRowid);
    const { issueOAuthTokens } = await import('../src/store.js');
    const ai = { authorization: `Bearer ${issueOAuthTokens(db, grant).access}` };
    expect((await app.inject({ url: '/api/buttons', headers: ai })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `/api/buttons/${button.id}/run`, headers: ai })).statusCode).toBe(403);

    // The computer going away: pending runs are lost, presses are refused.
    agent.send({ type: 'scripts', scripts: ['backup.sh'] });
    await expect.poll(async () => (await list(p)).buttons[0].scriptFound).toBe(true);
    await press(p);
    agent.ws.close();
    await expect.poll(async () => (await list(p)).buttons[0].lastRun.status).toBe('lost');
    expect((await list(p)).buttons[0].online).toBe(false);
    expect((await press(p)).json().error).toBe('Laptop is offline');
  });

  it('refuses unknown tokens, and a new token or removing the computer cuts the old connection', async () => {
    const { p, machine, token, list, listen } = await setup();
    const port = await listen();
    const bad = await fakeAgent(port, 'pmb_nope', []);
    expect(await bad.closed).toBe(4401);

    const agent = await fakeAgent(port, token, ['a.sh']);
    await expect.poll(() => agent.got.some((m) => m.type === 'welcome')).toBe(true);
    // A run for another computer's run id is ignored.
    agent.send({ type: 'done', runId: 999, exitCode: 0, output: '' });

    const fresh = await app.inject({ method: 'POST', url: `/api/buttons/machines/${machine.id}/token`, headers: p });
    expect(fresh.statusCode).toBe(201);
    expect(await agent.closed).toBe(4401);
    expect((await fakeAgent(port, token, []).then((a) => a.closed))).toBe(4401);

    const again = await fakeAgent(port, fresh.json().token, ['a.sh']);
    await expect.poll(() => again.got.some((m) => m.type === 'welcome')).toBe(true);
    // Someone else can't remove it.
    const w = await login('wife', 'password-2');
    expect((await app.inject({ method: 'DELETE', url: `/api/buttons/machines/${machine.id}`, headers: w })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `/api/buttons/machines/${machine.id}`, headers: p })).statusCode).toBe(200);
    expect(await again.closed).toBe(4401);
    expect((await list(p)).machines).toEqual([]);
  });

  it('works with the real helper (laptop-buttons/agent.mjs): set up from the page over localhost, then runs scripts', async () => {
    const { p, machine, token, list, listen } = await setup();
    const freePort = async () => {
      const free = http.createServer();
      await new Promise<void>((r) => free.listen(0, '127.0.0.1', r));
      const port = (free.address() as any).port as number;
      await new Promise((r) => free.close(r));
      return port;
    };
    // The site isn't up yet when the helper starts (as after a reboot).
    const port = await freePort();
    const helperPort = await freePort();
    const site = `http://127.0.0.1:${port}`;
    const scripts = path.join(dir, 'scripts');
    fs.mkdirSync(scripts);
    fs.writeFileSync(path.join(scripts, 'hello.js'), "console.log('hi from', require('path').basename(process.cwd())); process.exit(2);");
    fs.writeFileSync(path.join(scripts, 'notes.txt'), 'not a script');
    fs.writeFileSync(path.join(scripts, '.hidden.sh'), 'echo no');
    const envFile = path.join(dir, 'helper.env');
    fs.writeFileSync(envFile, `SITE=${site}\nBUTTONS_TOKEN=${token}\n`);

    /** A request to the helper's local port, as a page on `origin` would make it. */
    const local = (method: string, urlPath: string, o: { origin?: string; host?: string; body?: object } = {}) =>
      new Promise<{ status: number; body: any }>((resolve, reject) => {
        const data = o.body ? JSON.stringify(o.body) : undefined;
        const req = http.request(
          {
            host: '127.0.0.1',
            port: helperPort,
            method,
            path: urlPath,
            headers: {
              host: o.host ?? `127.0.0.1:${helperPort}`,
              ...(o.origin !== undefined ? { origin: o.origin } : {}),
              ...(data ? { 'content-type': 'application/json' } : {}),
            },
          },
          (res) => {
            let text = '';
            res.on('data', (d) => (text += d));
            res.on('end', () => resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : null }));
          },
        );
        req.on('error', reject);
        req.end(data);
      });

    const { spawn } = await import('node:child_process');
    const env = { ...process.env, BUTTONS_ENV: envFile, BUTTONS_PORT: String(helperPort), BUTTONS_DIR: scripts };
    delete env.SITE;
    delete env.BUTTONS_TOKEN;
    const helper = spawn(process.execPath, [path.resolve(__dirname, '../../laptop-buttons/agent.mjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      await expect.poll(() => local('GET', '/', { origin: site }).then((r) => r.body?.state).catch(() => null)).toBe('connecting');
      await listen(port);
      await expect.poll(async () => (await list(p)).machines[0].scripts, { timeout: 10_000 }).toEqual(['hello.js']);
      expect((await local('GET', '/', { origin: site })).body).toMatchObject({
        app: 'family-buttons',
        site,
        state: 'connected',
        machine: { id: machine.id, name: 'Laptop' },
        scripts: 1,
      });

      // Only the site's own pages, addressed to this computer, may talk to it.
      expect((await local('GET', '/', { origin: 'https://evil.example' })).status).toBe(403);
      expect((await local('GET', '/')).status).toBe(403);
      expect((await local('GET', '/', { origin: site, host: `evil.example:${helperPort}` })).status).toBe(403);
      expect((await local('POST', '/setup', { origin: 'https://evil.example', body: { token: 'pmb_' + 'x'.repeat(40) } })).status).toBe(403);
      const pre = await local('OPTIONS', '/setup', { origin: site });
      expect(pre.status).toBe(204);

      // Revoked: the helper notices; the page then makes a new token and hands it over.
      await app.inject({ method: 'POST', url: `/api/buttons/machines/${machine.id}/token`, headers: p });
      await expect.poll(() => local('GET', '/', { origin: site }).then((r) => r.body.state)).toBe('rejected');
      expect((await local('POST', '/setup', { origin: site, body: { token: 'nope' } })).status).toBe(400);
      const fresh = (await app.inject({ method: 'POST', url: `/api/buttons/machines/${machine.id}/token`, headers: p })).json().token;
      const set = await local('POST', '/setup', { origin: site, body: { token: fresh } });
      expect(set.status).toBe(200);
      expect(set.body).toMatchObject({ state: 'connected', machine: { id: machine.id, name: 'Laptop' } });
      // Kept for the next start, in place of the old one.
      expect(fs.readFileSync(envFile, 'utf8')).toBe(`SITE=${site}\nBUTTONS_TOKEN=${fresh}\n`);

      const b = (
        await app.inject({ method: 'POST', url: '/api/buttons', headers: p, payload: { machineId: machine.id, script: 'hello.js', label: 'Hi' } })
      ).json().button;
      expect((await app.inject({ method: 'POST', url: `/api/buttons/${b.id}/run`, headers: p })).statusCode).toBe(202);
      await expect.poll(async () => (await list(p)).buttons[0].lastRun.status, { timeout: 10_000 }).toBe('failed');
      expect((await list(p)).buttons[0].lastRun).toMatchObject({ exitCode: 2, output: 'hi from scripts' });

      // A new script shows up by itself.
      fs.writeFileSync(path.join(scripts, 'two.mjs'), 'console.log(2)');
      await expect.poll(async () => (await list(p)).machines[0].scripts, { timeout: 10_000 }).toEqual(['hello.js', 'two.mjs']);
    } finally {
      helper.kill();
    }
  });

  it("presses a child's wake light button once a nap has lasted long enough, unless they woke up first", async () => {
    const { p, w, machine, token, listen } = await setup();
    const port = await listen();
    const agent = await fakeAgent(port, token, ['Wake light.mjs']);
    await expect.poll(() => agent.got.find((m) => m.type === 'welcome')).toBeTruthy();
    const button = (
      await app.inject({ method: 'POST', url: '/api/buttons', headers: p, payload: { machineId: machine.id, script: 'Wake light.mjs', label: 'Wake light' } })
    ).json().button;
    const child = (await app.inject({ method: 'POST', url: '/api/sleep/children', headers: p, payload: { name: 'Christina' } })).json().child;

    // Only a button the person can see; the wife sees none (it isn't shared).
    const lights = (h: object) => app.inject({ url: '/api/sleep/wake-lights', headers: h }).then((r) => r.json());
    expect((await lights(w)).buttons).toEqual([]);
    expect((await lights(p)).buttons).toEqual([{ id: button.id, label: 'Wake light', machineName: 'Laptop' }]);
    const set = (payload: object, h: object = p) =>
      app.inject({ method: 'PUT', url: `/api/sleep/children/${child.id}/wake-light`, headers: h, payload });
    expect((await set({ buttonId: button.id, afterMin: 75 }, w)).statusCode).toBe(400);
    expect((await set({ buttonId: button.id, afterMin: 2 })).statusCode).toBe(400);
    expect((await set({ buttonId: button.id, afterMin: 75 })).json().lights).toEqual([
      { childId: child.id, buttonId: button.id, buttonLabel: 'Wake light', afterMin: 75, setBy: ids.peter },
    ]);

    const runs = () => agent.got.filter((m) => m.type === 'run');
    const at = (day: Date, h: number, m = 0) => new Date(day).setHours(h, m, 0, 0);
    const yesterday = new Date(Date.now() - 86_400_000);
    const MIN = 60_000;
    const sleep = async (startAt: number, endAt: number | null = null) =>
      (await app.inject({ method: 'POST', url: `/api/sleep/children/${child.id}/sleeps`, headers: p, payload: { startAt, endAt } })).json().sleep;
    const wake = (s: any, endAt: number) => app.inject({ method: 'PATCH', url: `/api/sleep/sleeps/${s.id}`, headers: p, payload: { endAt } });
    const sleeps = async () =>
      (await app.inject({ url: `/api/sleep/children/${child.id}/sleeps?from=${at(yesterday, 0)}&to=${Date.now() + MIN}`, headers: p })).json().sleeps;

    // A nap: nothing while turned off, nor at 74 minutes; pressed at 75, and only once.
    const nap = await sleep(at(yesterday, 13));
    expect((await set({ buttonId: null })).json().lights).toEqual([]);
    pressDueWakeLights(app, nap.startAt + 75 * MIN);
    await set({ buttonId: button.id, afterMin: 75 });
    pressDueWakeLights(app, nap.startAt + 74 * MIN);
    pressDueWakeLights(app, nap.startAt + 75 * MIN);
    await expect.poll(() => runs().length).toBe(1);
    expect(runs()[0].script).toBe('Wake light.mjs');
    expect((await sleeps())[0].wakeLightAt).toBe(nap.startAt + 75 * MIN);
    agent.send({ type: 'done', runId: runs()[0].runId, exitCode: 0, output: '' });
    pressDueWakeLights(app, nap.startAt + 76 * MIN);
    await wake(nap, at(yesterday, 14, 30));

    // Woke up early: nothing.
    const early = await sleep(at(yesterday, 15), at(yesterday, 15, 40));
    pressDueWakeLights(app, early.startAt + 75 * MIN);
    // Long past the due time (the computer was offline, say): nothing.
    const late = await sleep(at(yesterday, 16));
    pressDueWakeLights(app, late.startAt + 91 * MIN);
    await wake(late, at(yesterday, 18));
    // Night sleep: nothing.
    const night = await sleep(at(yesterday, 20));
    pressDueWakeLights(app, night.startAt + 75 * MIN);
    await new Promise((r) => setTimeout(r, 200));
    expect(runs()).toHaveLength(1);
  });
});
