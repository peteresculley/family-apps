import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fromLocal } from '../../server/src/localTime.js';
import { app, ids, login, sql, srv, TZ } from './harness.js';

// How the apps are used: sent by the apps, counted from requests and tools, and only given out to people and their assistants.

let ai: string;
let p: { cookie: string };
async function call(name: string, args: object = {}) {
  const res = await app.inject({
    method: 'POST', url: '/mcp',
    headers: { authorization: `Bearer ${ai}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  });
  const { result } = res.json();
  return result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text);
}
const at = (d: number, h: number, m = 0) => fromLocal(2027, 1, d, h, m, 0, TZ);
let n = 0;
const event = (more: object) => ({ key: `event-key-${++n}`, kind: 'tap', name: 'Save', screen: '/s/', at: Date.now(), ...more });
const send = (events: unknown[], more: object = {}, headers: object = p) =>
  app.inject({ method: 'POST', url: '/api/usage', headers, payload: { app: 'sleep', device: 'device-1', about: 'Pixel', sentAt: Date.now(), events, ...more } });

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(at(10, 20));
  p = await login('peter');
  await sql.run(`INSERT OR IGNORE INTO oauth_clients (id, name, redirect_uris, created_at) VALUES ('c1', 'Claude', '[]', 0)`);
  const grant = Number((await sql.run(`INSERT INTO oauth_grants (client_id, user_id, created_at, last_used_at) VALUES ('c1', ?, 0, 0)`, ids.peter)).lastInsertRowid);
  ai = (await srv.issueOAuthTokens(grant)).access;
});
afterEach(() => void vi.useRealTimers());

describe('usage', () => {
  it('adds up time by local day and hour, whoever and wherever', async () => {
    await send([
      event({ kind: 'camera', name: 'screen off', at: at(9, 23, 10), ms: 50 * 60_000 }),
      event({ kind: 'camera', name: 'screen off', at: at(10, 0), ms: 3_600_000, cont: true }),
      event({ kind: 'camera', name: 'full screen', at: at(10, 19), ms: 60_000, activeMs: 30_000 }),
      event({ at: at(10, 19) }),
    ]);
    await send([event({ kind: 'camera', name: 'full screen', at: at(10, 19), ms: 120_000 })], { device: 'device-2' }, await login('wife'));
    const count = async (split_by: string[], more: object = {}) => (await call('usage_counts', { split_by, kind: 'camera', ...more })).rows;
    expect(await count(['name'])).toEqual([{ name: 'screen off', times: 1, minutes: 110 }, { name: 'full screen', times: 2, minutes: 3, active_minutes: 0.5 }]);
    expect(await count(['day', 'hour'], { person: 'me', name: 'screen off' })).toEqual([{ day: '2027-01-10', hour: 0, times: 0, minutes: 60 }, { day: '2027-01-09', hour: 23, times: 1, minutes: 50 }]);
    expect(await count(['weekday'], { from: '2027-01-10' })).toEqual([{ weekday: 'Sunday', times: 2, minutes: 63, active_minutes: 0.5 }]);
    expect(await count(['device'], { name: 'full screen' })).toHaveLength(2);
    const s = await call('usage_summary');
    expect(s).toMatchObject({ from: '2027-01-04', to: '2027-01-10', taps: [{ app: 'sleep', name: 'Save', times: 1 }] });
    expect(s.cameras).toHaveLength(3);
    expect(s.devices).toHaveLength(2);
  });

  it('takes the same event again when it got longer, by the time of the server, and leaves out nonsense', async () => {
    const e = event({ kind: 'screen', name: '/s/', at: Date.now() - 60_000, ms: 10_000 });
    await send([e]);
    await send([{ ...e, ms: 60_000 }]);
    await send([{ ...e, ms: 20_000 }]);
    // Somebody else can't change it.
    await send([{ ...e, ms: 90_000 }], {}, await login('wife'));
    expect(await sql.all('SELECT user_id, ms FROM usage_events')).toEqual([{ user_id: ids.peter, ms: 60_000 }]);
    // A phone an hour ahead.
    const ahead = Date.now() + 3_600_000;
    await send([event({ name: 'Ahead', at: ahead - 5000 })], { sentAt: ahead });
    expect((await call('usage_events', { name: 'Ahead' })).events).toMatchObject([{ at: '2027-01-10 19:59:55', person: 'Peter', app: 'sleep', kind: 'tap' }]);
    const odd = [null, 'x', event({ key: 'x' }), event({ kind: 'No!' }), event({ at: 'now' }), event({ at: Date.now() - 40 * 86_400_000 }), event({ at: Date.now() + 3_600_000 })];
    expect((await send([...odd, event({ name: 'x'.repeat(500), data: { a: 'x'.repeat(2000) } })])).json()).toEqual({ saved: 1 });
    expect(await sql.get("SELECT length(name) AS n, data FROM usage_events WHERE name LIKE 'xx%'")).toEqual({ n: 120, data: null });
    expect((await send(Array(201).fill(event({})))).statusCode).toBe(400);
  });

  it('records changes, refusals and tools without what was in them', async () => {
    await app.inject({ method: 'POST', url: '/api/shopping/items', headers: p, payload: { text: 'secret milk' } });
    await app.inject({ method: 'GET', url: '/api/recipes/999', headers: p });
    await app.inject({ method: 'GET', url: '/api/recipes', headers: p });
    await app.inject({ method: 'GET', url: '/api/recipes', headers: p });
    await app.inject({ method: 'GET', url: '/api/recipes' }); // a stranger
    await call('add_shopping_items', { items: ['secret butter'] });
    await call('get_recipe', { recipe: 'secret cake' });
    const { events } = await call('usage_events');
    const seen = events.map((e: any) => [e.app, e.kind, e.name]);
    expect(seen).toContainEqual(['recipes', 'failed', 'GET /api/recipes/:id']);
    expect(seen).toContainEqual(['assistant', 'tool', 'get_recipe']);
    expect(events.find((e: any) => e.name === 'get_recipe')).toMatchObject({ screen: 'Claude', details: { failed: true } });
    expect(events.filter((e: any) => e.kind === 'change' || (e.kind === 'failed' && /shopping/.test(e.name)))).toHaveLength(1);
    const { requests } = (await app.inject({ url: '/api/usage/requests', headers: p })).json();
    expect(requests).toContainEqual({ person: ids.peter, via: 'app', route: 'GET /api/recipes', status: 200, n: 2 });
    for (const t of ['usage_events', 'usage_requests']) expect(JSON.stringify(await sql.all(`SELECT * FROM ${t}`))).not.toContain('secret');
  });

  it('is written by people only, read by them and their assistants, and goes with the person', async () => {
    const bot = { authorization: `Bearer ${await srv.createApiToken(ids.bot, null)}` };
    expect((await send([event({})], {}, bot)).statusCode).toBe(403);
    expect((await send([event({})], {}, { authorization: `Bearer ${ai}` })).statusCode).toBe(403);
    for (const url of ['/api/usage', '/api/usage/events', '/api/usage/devices', '/api/usage/requests']) {
      expect((await app.inject({ url, headers: bot })).statusCode).toBe(403);
      expect((await app.inject({ url, headers: p })).statusCode, url).toBe(200);
    }
    expect((await app.inject({ url: '/api/usage?by=data', headers: p })).statusCode).toBe(400);
    expect((await call('usage_counts', { split_by: ['app'], from: '2025-01-01' })).error).toMatch(/366/);
    await send([event({})]);
    await srv.deleteUser(ids.peter);
    for (const t of ['usage_events', 'usage_devices', 'usage_requests']) expect(await sql.get(`SELECT COUNT(*) AS n FROM ${t} WHERE user_id = ?`, ids.peter)).toEqual({ n: 0 });
  });
});
