import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import sharp from 'sharp';
import { buildApp } from '../src/app.js';
import type { Config } from '../src/config.js';
import { openDb, type DB } from '../src/db.js';
import {
  createApiToken,
  createConversation,
  createMessage,
  createUser,
  deleteUser,
  revokeCredentials,
  SESSION_IDLE_MS,
  setDisabled,
  setWebhook,
} from '../src/store.js';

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
    webDist: null,
    cookieSecure: false,
    maxUploadBytes: 1024 * 1024,
  };
  app = await buildApp(db, config, { logger: false });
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
  it('serves index.html for client routes and 404s everything else', async () => {
    const web = path.join(dir, 'web');
    fs.mkdirSync(web);
    fs.writeFileSync(path.join(web, 'index.html'), '<!doctype html><title>app</title>');
    const config: Config = { port: 0, host: '127.0.0.1', dataDir: dir, webDist: web, cookieSecure: false, maxUploadBytes: 1024 };
    const webApp = await buildApp(db, config, { logger: false });
    try {
      for (const url of ['/', '/c/12']) {
        const res = await webApp.inject({ url });
        expect(res.statusCode, url).toBe(200);
        expect(res.body).toContain('<title>app</title>');
      }
      for (const url of ['/key.json', '/c/abc', '/c/12/x', '/assets/missing.js'])
        expect((await webApp.inject({ url })).statusCode, url).toBe(404);
    } finally {
      await webApp.close();
    }
  });
});
