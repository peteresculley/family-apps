import { runDurableObjectAlarm } from 'cloudflare:test';
import crypto from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { fromLocal, localDate } from '../../server/src/localTime.js';
import { buildApp } from '../src/app.js';
import { Hub } from '../src/hub.js';
import { serveSite } from '../src/sites.js';
import { accessToken, app, bindings, connect, ids, inServer, login, openSocket, picture, server, sql, srv, TZ, web } from './harness.js';

const at = (email: string, o = {}) => accessToken(email, o).then((t) => ({ cookie: `CF_Authorization=${t}` }));

/** Signs in at /login with an Access cookie, and gives back the session cookie it sets. */
async function signIn(headers: { cookie: string }) {
  const res = await app.inject({ url: '/login', headers });
  return { res, cookie: res.headers['set-cookie']?.split(';')[0] ?? '' };
}
const status = async (headers: object) => (await app.inject({ url: '/api/me', headers })).statusCode;
const admin = (command: string, payload: object = {}, token = 'test-admin') =>
  app.inject({ method: 'POST', url: `/api/admin/${command}`, headers: { authorization: `Bearer ${token}` }, payload });
const DAY = 86_400_000;

describe('signing in (Cloudflare Access, then a session)', () => {
  it('swaps an Access sign-in of a linked person for a session, and refuses other tokens', async () => {
    expect((await app.inject({ url: '/api/me' })).statusCode).toBe(401);
    const { res, cookie } = await signIn(await at('Peter@Family.test'));
    expect(res.headers.location).toBe('/');
    expect(res.headers['set-cookie']).toMatch(/^__Host-session=[\w-]{43}; Max-Age=34560000; Path=\/; HttpOnly; Secure; SameSite=Lax$/);
    const me = await app.inject({ url: '/api/me', headers: { cookie } });
    expect(me.json().user.username).toBe('peter');
    expect(me.headers['set-cookie']).toMatch(new RegExp(`^${cookie}; Max-Age=34560000;`)); // renewed
    expect(JSON.stringify(await sql.all('SELECT * FROM sessions'))).not.toContain(cookie.split('=')[1]);

    // Access's own cookie is only for signing in.
    expect(await status(await at('peter@family.test'))).toBe(401);
    expect(await status({ cookie: '__Host-session=nonsense' })).toBe(401);
    for (const bad of [
      await at('someone@else.test'),
      await at('peter@family.test', { aud: 'other-app' }),
      await at('peter@family.test', { issuer: 'https://evil.cloudflareaccess.com' }),
      await at('peter@family.test', { foreign: true }),
      await at('peter@family.test', { expires: Math.floor(Date.now() / 1000) - 60 }),
      { cookie: 'CF_Authorization=nonsense' },
      { cookie }, // a session can't make another
    ]) {
      const { res } = await signIn(bad);
      expect([401, 403]).toContain(res.statusCode);
      expect(res.headers['set-cookie']).toBeUndefined();
    }
    expect(await sql.get('SELECT COUNT(*) AS n FROM sessions')).toEqual({ n: 1 });
    // Signing in again on the same device replaces its session.
    await signIn({ cookie: `${(await at('peter@family.test')).cookie}; ${cookie}` });
    expect(await sql.get('SELECT COUNT(*) AS n FROM sessions')).toEqual({ n: 1 });
    expect(await status({ cookie })).toBe(401);
  });

  it('stays signed in for as long as the device is used, and ends after half a year without', async () => {
    const { cookie } = await signIn(await at('peter@family.test'));
    const lastUsed = (ago: number) => sql.run('UPDATE sessions SET last_used_at = ?', Date.now() - ago);
    await lastUsed(179 * DAY);
    expect(await status({ cookie })).toBe(200);
    expect(((await sql.get('SELECT last_used_at AS t FROM sessions')) as { t: number }).t).toBeGreaterThan(Date.now() - DAY);
    await lastUsed(181 * DAY);
    expect(await status({ cookie })).toBe(401);
    await srv.pruneSessions();
    expect(await sql.all('SELECT * FROM sessions')).toEqual([]);
  });

  it('sends people on to where they were going, but never to another site', async () => {
    const headers = await login('peter');
    const go = async (next?: string) => (await app.inject({ url: `/login${next ? `?next=${encodeURIComponent(next)}` : ''}`, headers })).headers.location;
    for (const next of ['/t/3/repeating', '/f/map', '/d/']) expect(await go(next)).toBe(next);
    expect(await go('/oauth/authorize?client_id=x&state=y')).toBe('/oauth/authorize?client_id=x&state=y');
    for (const next of [undefined, 'https://evil.example', '//evil.example', '/\\evil.example', '/c/..//evil.example', '/api/me', '/oauth/authorize?x#y'])
      expect(await go(next), next).toBe('/');
    expect((await app.inject({ url: '/login' })).statusCode).toBe(401);
  });

  it('notes an email that is not linked yet, until it is linked to someone', async () => {
    const headers = await at('new@mail.test');
    const old = await login('peter');
    const page = await app.inject({ url: '/login?next=/s/', headers });
    expect(page.statusCode).toBe(403);
    expect(page.body).toContain('new@mail.test');
    expect((await admin('users')).json().unlinked).toEqual([{ email: 'new@mail.test', lastSeenAt: expect.any(Number) }]);
    expect((await admin('users', {}, 'wrong')).statusCode).toBe(404);
    expect((await admin('link', { user: 'peter', email: 'New@Mail.test' })).statusCode).toBe(200);
    expect((await admin('users')).json().unlinked).toEqual([]);
    expect((await app.inject({ url: '/login?next=/s/', headers })).headers.location).toBe('/s/');
    expect(await status({ cookie: (await signIn(headers)).cookie })).toBe(200);
    expect(await status(old)).toBe(401); // the old email's session
    expect((await signIn(await at('peter@family.test'))).res.statusCode).toBe(403);
    expect((await admin('link', { user: 'openclaw', email: 'bot@mail.test' })).statusCode).toBe(400);
  });

  it('blocks writes from a foreign origin, and disabled people', async () => {
    const h = await login('peter');
    const post = (origin: string) =>
      app.inject({ method: 'POST', url: `/api/conversations/${ids.us}/messages`, headers: { ...h, origin }, payload: { body: 'hi' } });
    expect((await post('https://evil.example')).statusCode).toBe(403);
    expect((await post('https://family.test')).statusCode).toBe(201);
    expect((await app.inject({ method: 'POST', url: '/api/sign-out', headers: { ...h, origin: 'https://evil.example' }, payload: {} })).statusCode).toBe(403);
    await srv.setDisabled(ids.peter, true);
    expect(await status(h)).toBe(401);
    expect((await signIn(h)).res.statusCode).toBe(403);
    await srv.setDisabled(ids.peter, false);
    expect(await status(h)).toBe(401); // has to sign in again
    expect(await status({ cookie: (await signIn(h)).cookie })).toBe(200);
  });

  it('signs out one device, and leaves the others', async () => {
    const phone = await connect('peter');
    const laptop = await connect('peter');
    const res = await app.inject({ method: 'POST', url: '/api/sign-out', headers: { cookie: phone.cookie }, payload: {} });
    expect(res.headers['set-cookie']).toMatch(/^__Host-session=; Max-Age=0;/);
    expect(await phone.closed).toBe(4401);
    expect(await status({ cookie: phone.cookie })).toBe(401);
    expect(await status({ cookie: laptop.cookie })).toBe(200);
    expect(laptop.ws.readyState).toBe(WebSocket.OPEN);
    laptop.ws.close();
  });

  it('signs out everywhere: every session of this person, and what Access still remembers', async () => {
    const before = await at('peter@family.test', { issued: Math.floor(Date.now() / 1000) - 60 });
    const phone = await connect('peter');
    const laptop = await login('peter');
    const wife = await login('wife');
    expect((await app.inject({ method: 'POST', url: '/api/sign-out', headers: laptop, payload: { everywhere: true } })).statusCode).toBe(200);
    expect(await phone.closed).toBe(4401);
    for (const h of [{ cookie: phone.cookie }, laptop]) expect(await status(h)).toBe(401);
    expect(await status(wife)).toBe(200);

    // A lost phone's Access cookie from before doesn't get it back in, nor lets it connect an assistant.
    const again = await app.inject({ url: '/login?next=/s/', headers: before });
    expect(again.headers['set-cookie']).toBeUndefined();
    expect(again.headers.location).toBe(`/cdn-cgi/access/logout?returnTo=${encodeURIComponent('https://family.test/login?next=%2Fs%2F')}`);
    const { cookie } = await signIn(await at('peter@family.test', { issued: Math.floor(Date.now() / 1000) + 5 }));
    expect(await status({ cookie })).toBe(200);
  });

  it('lists and signs out devices from the admin tool', async () => {
    const phone = await login('peter');
    const laptop = await login('peter');
    const { devices } = (await admin('devices', { user: 'peter' })).json();
    expect(devices).toHaveLength(2);
    expect(devices[0]).toEqual({ id: expect.any(Number), user_id: ids.peter, user_agent: 'test', created_at: expect.any(Number), last_used_at: expect.any(Number) });
    const first = Math.min(...devices.map((d: { id: number }) => d.id));
    expect((await admin('sign-out', { user: 'wife', id: first })).json()).toEqual({ signedOut: 0 });
    expect((await admin('sign-out', { user: 'peter', id: first })).json()).toEqual({ signedOut: 1 });
    expect([await status(phone), await status(laptop)]).toEqual([401, 200]);
    expect((await admin('sign-out', { user: 'peter' })).json()).toEqual({ signedOut: 1 });
    expect(await status(laptop)).toBe(401);
    expect(Object.keys((await admin('export')).json().tables)).not.toContain('sessions');
  });

  it('refuses every route without a sign-in, except the ones meant to be public', async () => {
    // Cloudflare Access guards only /login and /oauth/authorize, so nothing else stands in front of these. A new route that
    // shows up here must check who is asking (requireHuman and the like), or its own key.
    const routes = await inServer((s) => s.parts.app.routes.filter((r) => r.method !== 'ALL').map((r) => `${r.method} ${r.path}`));
    const open: string[] = [];
    for (const route of new Set(routes)) {
      const [method, path] = route.split(' ');
      const url = path.replace(/:\w+(\{[^}]*\})?/g, '1');
      for (const headers of [{}, { authorization: 'Bearer nonsense' }, await at('peter@family.test')]) {
        const { statusCode } = await app.inject({ method, url, headers, payload: method === 'GET' ? undefined : {} });
        if (statusCode !== 401 && !open.includes(route)) open.push(route);
      }
    }
    expect(routes.length).toBeGreaterThan(80);
    expect(open.sort()).toEqual([
      'DELETE /mcp', // 405
      'GET /.well-known/oauth-authorization-server',
      'GET /.well-known/oauth-protected-resource',
      'GET /.well-known/oauth-protected-resource/mcp',
      'GET /api/buttons/agent', // the helpers send their key once connected
      'GET /api/devices/agent',
      'GET /api/health',
      'GET /api/music/agent',
      'GET /login',
      'GET /mcp', // 405
      'GET /oauth/authorize',
      'GET /ws', // closes with 4401
      'POST /api/admin/:command', // 404 without the ADMIN_TOKEN
      'POST /oauth/authorize',
      'POST /oauth/register',
    ]);
  });

  it('needs a sign-in at Access itself to connect an assistant, not only a session', async () => {
    const reg = await app.inject({ method: 'POST', url: '/oauth/register', payload: { client_name: 'Claude', redirect_uris: ['https://claude.ai/cb'] } });
    const q = new URLSearchParams({ client_id: reg.json().client_id, response_type: 'code', redirect_uri: 'https://claude.ai/cb', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256' });
    const { cookie } = await login('peter');
    const ask = (cookie: string) => app.inject({ url: `/oauth/authorize?${q}`, headers: { cookie } });
    expect((await ask(cookie)).statusCode).toBe(200);
    expect((await ask(cookie.split('; ')[1])).headers.location).toMatch(/^\/login\?next=/);
  });
});

describe('uploads', () => {
  const upload = (headers: object, parts: Record<string, File | string>) => {
    const form = new FormData();
    for (const [k, v] of Object.entries(parts)) form.set(k, v);
    return app.inject({ method: 'POST', url: '/api/uploads', headers, payload: form });
  };
  const photo = { file: new File([picture('png', 5000)], 'photo.png', { type: 'image/png' }), width: '1200', height: '800' };

  it('keeps the thumbnail made by the app and restricts access to conversation members', async () => {
    const p = await login('peter');
    const up = await upload(p, { ...photo, thumb: new File([picture('webp')], 't.webp', { type: 'image/webp' }) });
    expect(up.statusCode).toBe(200);
    const att = up.json();
    expect(att).toMatchObject({ width: 1200, height: 800, hasThumb: true, mime: 'image/png', size: 5000 });

    const w = await login('wife');
    // Not visible to wife until it's posted into a shared conversation
    expect((await app.inject({ url: `/api/uploads/${att.id}`, headers: w })).statusCode).toBe(404);
    const post = (headers: object) =>
      app.inject({ method: 'POST', url: `/api/conversations/${ids.us}/messages`, headers, payload: { attachmentId: att.id } });
    await post(p);
    const thumb = await app.inject({ url: `/api/uploads/${att.id}?thumb=1`, headers: w });
    expect(thumb.statusCode).toBe(200);
    expect(thumb.headers['content-type']).toBe('image/webp');
    expect(thumb.rawPayload).toHaveLength(64);
    const part = await app.inject({ url: `/api/uploads/${att.id}`, headers: { ...w, range: 'bytes=4990-' } });
    expect(part.statusCode).toBe(206);
    expect(part.headers['content-range']).toBe('bytes 4990-4999/5000');
    expect(part.rawPayload).toHaveLength(10);

    expect((await app.inject({ url: `/api/uploads/${att.id}`, headers: await login('stranger') })).statusCode).toBe(404);
    expect((await post(w)).statusCode).toBe(400); // can't reuse someone else's attachment
  });

  it('takes a picture without a thumbnail, and ignores one that is not a WebP', async () => {
    const p = await login('peter');
    expect((await upload(p, photo)).json()).toMatchObject({ hasThumb: false, width: null });
    expect((await upload(p, { ...photo, thumb: new File(['<svg>'], 't.webp', { type: 'image/webp' }) })).json().hasThumb).toBe(false);
  });

  it('forces non-media files to download and enforces the size cap', async () => {
    const p = await login('peter');
    const html = await upload(p, { file: new File(['<script>alert(1)</script>'], 'x.html', { type: 'text/html' }) });
    const res = await app.inject({ url: `/api/uploads/${html.json().id}`, headers: p });
    expect(res.headers['content-type']).toBe('application/octet-stream');
    expect(res.headers['content-disposition']).toMatch(/^attachment/);
    expect((await upload(p, { file: new File([new Uint8Array(25 * 1024 * 1024 + 1)], 'big.bin') })).statusCode).toBe(413);
  });
});

describe('recipe pictures', () => {
  it('stores pictures from a link or an upload, and keeps the recipe when a link fails', async () => {
    const p = await login('peter');
    const recipe = { title: 'Soup', servings: 2, ingredients: [{ name: 'Water', amount: 1, unit: 'l' }], steps: ['Boil the {{water}}.'] };
    const bad = await app.inject({ method: 'POST', url: '/api/recipes', headers: p, payload: { ...recipe, imageUrl: 'https://img.example/missing.png' } });
    expect(bad.statusCode).toBe(201);
    expect(bad.json().recipe.image).toBeNull();
    expect(bad.json().warnings[0]).toMatch(/^Picture not saved/);
    const id = bad.json().recipe.id;

    const res = await app.inject({ method: 'PATCH', url: `/api/recipes/${id}`, headers: p, payload: { imageUrl: 'https://img.example/soup.png' } });
    const image = res.json().recipe.image as string;
    expect(image).toMatch(/^[0-9a-f]{24}\.webp$/);
    const get = (name: string, headers: object = p) => app.inject({ url: `/api/recipes/images/${name}`, headers });
    expect((await get(image)).headers['content-type']).toBe('image/png');
    expect((await get(image.replace('.webp', '.thumb.webp'))).statusCode).toBe(200); // the full one stands in
    expect((await get(image, {})).statusCode).toBe(401);
    expect((await get('..%2Ftest.db')).statusCode).toBe(404);

    const form = new FormData();
    form.set('file', new File([picture('webp', 900)], 'a.webp'));
    form.set('thumb', new File([picture('webp', 90)], 't.webp'));
    const upload = await app.inject({ method: 'POST', url: `/api/recipes/${id}/image`, headers: p, payload: form });
    expect(upload.statusCode).toBe(200);
    const own = upload.json().recipe.image;
    expect(own).not.toBe(image);
    expect((await get(own)).rawPayload).toHaveLength(900);
    expect((await get(own.replace('.webp', '.thumb.webp'))).rawPayload).toHaveLength(90);
  });
});

describe('bot API', () => {
  it('bot posts with a bearer token and receives signed webhooks', async () => {
    const received: { body: string; sig: string }[] = [];
    web.set('hook.example', (_url, init) => {
      received.push({ body: String(init.body), sig: new Headers(init.headers).get('x-signature-256')! });
      return new Response('ok');
    });
    await srv.setWebhook(ids.bot, 'https://hook.example/hook', 'shh');
    const p = await login('peter');
    const say = (headers: object, chat: number, body: string) =>
      app.inject({ method: 'POST', url: `/api/conversations/${chat}/messages`, headers, payload: { body } });
    await say(p, ids.botChat, 'hey bot');
    await say(p, ids.us, 'private'); // a chat without the bot must not be delivered

    await expect.poll(() => received.length).toBe(1);
    const evt = JSON.parse(received[0].body);
    expect(evt.message.body).toBe('hey bot');
    expect(evt.sender.username).toBe('peter');
    expect(received[0].sig).toBe('sha256=' + crypto.createHmac('sha256', 'shh').update(received[0].body).digest('hex'));

    const auth = { authorization: `Bearer ${await srv.createApiToken(ids.bot, 'test')}` };
    expect((await say(auth, ids.botChat, 'hello human')).statusCode).toBe(201);
    expect((await app.inject({ url: `/api/conversations/${ids.us}/messages`, headers: auth })).statusCode).toBe(404);
    await new Promise((r) => setTimeout(r, 100));
    expect(received.length).toBe(1); // bot's own message is not echoed back to it
  });
});

describe('web app routes', () => {
  it('gives each app its own page for its addresses, and nothing for the rest', async () => {
    const asked: string[] = [];
    const assets = { fetch: async (r: Request) => (asked.push(new URL(r.url).pathname), new Response('page')) } as unknown as Fetcher;
    const get = (path: string, method = 'GET') => serveSite(new Request(`https://family.test${path}`, { method }), assets);
    const cases: Record<string, string[]> = {
      '/': ['/', '/?next=/s/'],
      '/c/': ['/c/', '/c/12'],
      '/t/': ['/t/', '/t/3', '/t/lists', '/t/3/repeating'],
      '/s/': ['/s/', '/s/history', '/s/trends'],
      '/r/': ['/r/', '/r/new', '/r/7', '/r/7/cook', '/r/7/edit'],
      '/b/': ['/b/', '/b/computers'],
      '/f/': ['/f/', '/f/people', '/f/meals', '/f/meals/history', '/f/meals/stats', '/f/meals/catalog', '/f/meals/catalog/3', '/f/map/phone', '/f/devices/3'],
      '/d/': ['/d/', '/d/history'],
    };
    for (const [prefix, paths] of Object.entries(cases))
      for (const path of paths) {
        const res = await get(path);
        expect(res?.headers.get('cache-control'), path).toBe('no-cache');
        expect(asked.pop()).toBe(`${prefix}index.html`);
      }
    for (const p of ['/c', '/t', '/s', '/r', '/b', '/d']) expect((await get(p))?.headers.get('location')).toBe(`${p}/`);
    // Today was Health at /h/.
    for (const [from, to] of [['/h', '/d/'], ['/h/', '/d/'], ['/h/history', '/d/history']]) expect((await get(from))?.headers.get('location')).toBe(to);
    for (const p of ['/sw.js', '/h/sw.js']) expect(await (await get(p))?.text()).toContain('registration.unregister()');
    for (const p of ['/key.json', '/c/abc', '/c/12/x', '/t/x', '/s/foo', '/r/7/x', '/r/abc', '/b/x', '/b/1', '/d/x', '/f/meals/x', '/h/x', '/x/', '/c/assets/missing.js', '/login', '/api/me'])
      expect(await get(p), p).toBeNull();
    expect(await get('/', 'POST')).toBeNull();
  });

  it('adds the security headers to every answer', async () => {
    const { headers } = await app.inject({ url: '/api/health' });
    expect(headers).toMatchObject({ 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff', 'strict-transport-security': 'max-age=31536000' });
  });
});

describe('android apps', () => {
  it('lists and serves the APKs in the bucket to people only', async () => {
    const headers = await login('peter');
    const list = async () => (await app.inject({ url: '/api/apks', headers })).json().apks;
    expect(await list()).toEqual([]);
    await bindings.FILES.put('apks/sleep.apk', 'PK-sleep');
    await bindings.FILES.put('apks/other.apk', 'PK-other');
    expect(await list()).toEqual([{ app: 'sleep', size: 8, updatedAt: expect.any(Number), version: 0 }]);
    await bindings.FILES.put('apks/sleep.json', '{"version":516000,"name":"2026-12-25-abc"}');
    expect(await list()).toMatchObject([{ app: 'sleep', version: 516000 }]);
    const res = await app.inject({ url: '/apk/sleep.apk', headers });
    expect(res.body).toBe('PK-sleep');
    expect(res.headers['content-type']).toBe('application/vnd.android.package-archive');
    expect(res.headers['content-disposition']).toBe('attachment; filename="family-sleep.apk"');
    for (const url of ['/apk/todo.apk', '/apk/other.apk', '/apk/..%2Fapks%2Fsleep.apk'])
      expect((await app.inject({ url, headers })).statusCode, url).toBe(404);
    expect((await app.inject({ url: '/apk/sleep.apk' })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/apks' })).statusCode).toBe(401);
    const bot = { authorization: `Bearer ${await srv.createApiToken(ids.bot, 'test')}` };
    expect((await app.inject({ url: '/apk/sleep.apk', headers: bot })).statusCode).toBe(403);
  });
});

describe('sleeping and waking (the Durable Object)', () => {
  /** What is left after the Durable Object slept: the database and the open sockets, with everything in memory made anew. */
  const wake = () =>
    inServer((s, state) => {
      Object.assign(s, { services: { ...s.services, hub: new Hub(state) } });
      Object.assign(s, { parts: buildApp(s.services) });
    });

  it('keeps live connections, computers and running scripts while it is asleep', async () => {
    const p = await login('peter');
    const made = (await app.inject({ method: 'POST', url: '/api/buttons/machines', headers: p, payload: { name: 'Laptop' } })).json();
    const helper = await openSocket('/api/buttons/agent');
    helper.ws.send(JSON.stringify({ type: 'hello', token: made.token, scripts: ['a.sh'] }));
    await expect.poll(() => helper.events.some((m) => m.type === 'welcome')).toBe(true);
    const button = (await app.inject({ method: 'POST', url: '/api/buttons', headers: p, payload: { machineId: made.machine.id, script: 'a.sh', label: 'A' } })).json().button;
    expect((await app.inject({ method: 'POST', url: `/api/buttons/${button.id}/run`, headers: p })).statusCode).toBe(202);
    await expect.poll(() => helper.events.some((m) => m.type === 'run')).toBe(true);
    const wife = await connect('wife');

    await wake();

    const last = async () => (await app.inject({ url: '/api/buttons', headers: p })).json().buttons[0];
    expect(await last()).toMatchObject({ online: true, lastRun: { status: 'running' } });
    helper.ws.send(JSON.stringify({ type: 'done', runId: helper.events.find((m) => m.type === 'run').runId, exitCode: 0, output: 'ok' }));
    await expect.poll(async () => (await last()).lastRun.status).toBe('ok');
    helper.ws.send(JSON.stringify({ type: 'ping' }));
    await expect.poll(() => helper.events.some((m) => m.type === 'pong')).toBe(true);
    await app.inject({ method: 'POST', url: `/api/conversations/${ids.us}/messages`, headers: p, payload: { body: 'still there?' } });
    await expect.poll(() => wife.events.some((e) => e.type === 'message.created')).toBe(true);

    // A deploy does cut connections, without telling us: what was running is lost.
    await sql.run("INSERT INTO button_machines (owner_id, name, token_hash, created_at) VALUES (?, 'Gone', 'x', 0)", ids.peter);
    const gone = (await app.inject({ url: '/api/buttons', headers: p })).json().machines.find((m: any) => m.name === 'Gone').id;
    await sql.run("UPDATE button_runs SET status = 'running', machine_id = ?", gone);
    await wake();
    expect((await last()).lastRun.status).toBe('lost');
  });

  it('sets its alarm for the next thing due: midnight, a wake light, a run without an answer', async () => {
    const alarm = () => inServer((_s, state) => state.storage.getAlarm());
    const p = await login('peter');
    await runDurableObjectAlarm(server());
    await expect.poll(() => inServer((s) => s.db.getMeta('daily'))).toBe(localDate(Date.now(), TZ));
    const midnight = (await alarm())!;
    expect(localDate(midnight, TZ)).not.toBe(localDate(Date.now(), TZ));
    expect(midnight - Date.now()).toBeLessThan(25 * 3600_000 + 5000);

    const made = (await app.inject({ method: 'POST', url: '/api/buttons/machines', headers: p, payload: { name: 'Laptop' } })).json();
    const helper = await openSocket('/api/buttons/agent');
    const before = Date.now();
    await expect.poll(async () => (await alarm())! - before).toBeLessThan(11_000); // says hello, or is cut off
    helper.ws.send(JSON.stringify({ type: 'hello', token: made.token, scripts: ['a.sh'] }));
    await expect.poll(alarm).toBe(midnight);
    const button = (await app.inject({ method: 'POST', url: '/api/buttons', headers: p, payload: { machineId: made.machine.id, script: 'a.sh', label: 'A' } })).json().button;
    const run = (await app.inject({ method: 'POST', url: `/api/buttons/${button.id}/run`, headers: p })).json().run;
    const due = (await alarm())!;
    expect(due).toBeGreaterThan(Date.now() + 5 * 60_000);
    await inServer((s) => s.parts.buttons.tick(due));
    expect((await app.inject({ url: '/api/buttons', headers: p })).json().buttons[0].lastRun).toMatchObject({ id: run.id, status: 'timeout' });
  });

  it('adds the day’s repeating items at local midnight, once', async () => {
    const p = await login('peter');
    const list = (await app.inject({ method: 'POST', url: '/api/todo/lists', headers: p, payload: { title: 'House', shared: true } })).json().list;
    const items = async () => (await app.inject({ url: `/api/todo/lists/${list.id}/items`, headers: p })).json().items;
    const day = '2027-03-28'; // clocks go forward that night in Berlin
    await app.inject({ method: 'POST', url: `/api/todo/lists/${list.id}/repeats`, headers: p, payload: { text: 'Bins', startDate: day } });
    expect(await items()).toHaveLength(0);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(fromLocal(2027, 3, 27, 23, 59, 0, TZ));
      await inServer((s) => s.alarm());
      expect(await items()).toHaveLength(0);
      expect(await inServer((_s, state) => state.storage.getAlarm())).toBe(Date.parse('2027-03-27T23:00:02Z'));
      vi.setSystemTime(Date.parse('2027-03-27T23:00:02Z'));
      await inServer((s) => s.alarm());
      expect(await items()).toHaveLength(1);
      expect(await inServer((_s, state) => state.storage.getAlarm())).toBe(Date.parse('2027-03-28T22:00:02Z')); // a 23-hour day
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('moving in (admin import)', () => {
  it('fills an empty database all or nothing, and only replaces when asked', async () => {
    const admin = (payload: object) => app.inject({ method: 'POST', url: '/api/admin/import', headers: { authorization: 'Bearer test-admin' }, payload });
    const tables = {
      users: [{ id: 7, username: 'ann', display_name: 'Ann', is_bot: 0, webhook_url: null, webhook_secret: null, created_at: 1, disabled_at: null }],
      todo_lists: [{ id: 3, title: 'Old list', owner_id: null, created_at: 5 }],
    };
    expect((await admin({ tables })).statusCode).toBe(409);
    expect((await admin({ replace: true, tables: { ...tables, todo_items: [{ id: 1, list_id: 99, text: 'x', done: 0, created_at: 1 }] } })).statusCode).not.toBe(200);
    expect(await sql.get('SELECT COUNT(*) AS n FROM users')).toEqual({ n: 4 }); // untouched
    const ok = await admin({ replace: true, tables });
    expect(ok.json()).toMatchObject({ users: 1, todo_lists: 1, messages: 0 });
    expect(await sql.all('SELECT id, title FROM todo_lists')).toEqual([{ id: 3, title: 'Old list' }]);
    // A backup can be put back as it is.
    const backup = (await app.inject({ method: 'POST', url: '/api/admin/export', headers: { authorization: 'Bearer test-admin' } })).json();
    expect((await admin({ replace: true, ...backup })).json()).toEqual(ok.json());
  });
});
