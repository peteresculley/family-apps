import { describe, expect, it } from 'vitest';
import { fromLocal, localParts } from '../../server/src/localTime.js';
import { app, connect, ids, login, openSocket, sql, srv, TZ, wakeLights } from './harness.js';

// The Family app: the family's people (Sleep's children among them) and home devices (cameras, lights via a hub).

const H = 3_600_000;
const MIN = 60_000;

async function oauth(who: 'peter' | 'wife' = 'peter') {
  await sql.run(`INSERT OR IGNORE INTO oauth_clients (id, name, redirect_uris, created_at) VALUES ('c1', 'Claude', '[]', 0)`);
  const grant = Number((await sql.run(`INSERT INTO oauth_grants (client_id, user_id, created_at, last_used_at) VALUES ('c1', ?, 0, 0)`, ids[who])).lastInsertRowid);
  return (await srv.issueOAuthTokens(grant)).access;
}

let rpcId = 0;
async function call(token: string, name: string, args: object = {}) {
  const res = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    payload: { jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } },
  });
  const { result } = res.json();
  const text = result.content[0].text;
  return result.isError ? { error: text } : JSON.parse(text);
}

describe('family', () => {
  it('keeps the family list; Sleep shows its children', async () => {
    const p = await login('peter');
    const w = await login('wife');
    const add = (payload: object, h: object = p) => app.inject({ method: 'POST', url: '/api/family/members', headers: h, payload });
    const members = async (h: object = p) => (await app.inject({ url: '/api/family/members', headers: h })).json().members;
    const children = async () => (await app.inject({ url: '/api/sleep/children', headers: w })).json().children;

    const ada = (await add({ name: ' Ada ', relationship: 'child', birthDate: '2025-03-01' })).json().member;
    expect(ada).toEqual({ id: expect.any(Number), name: 'Ada', relationship: 'child', birthDate: '2025-03-01', userId: null, createdAt: expect.any(Number) });
    const me = (await add({ name: 'Peter', relationship: 'parent', userId: ids.peter }, w)).json().member;
    expect(me.userId).toBe(ids.peter);
    expect((await add({ name: 'X', relationship: 'pet' })).statusCode).toBe(400);
    expect((await add({ name: 'X' })).statusCode).toBe(400);
    expect((await add({ name: '', relationship: 'child' })).statusCode).toBe(400);
    expect((await add({ name: 'X', relationship: 'parent', userId: ids.bot })).statusCode).toBe(400);
    // Other children (a cousin) and grandparents aren't in Sleep; anyone may have an account.
    const bo = (await add({ name: 'Bo', relationship: 'cousin', birthDate: '2024-01-01', userId: ids.wife })).json().member;
    expect(bo.userId).toBe(ids.wife);
    await add({ name: 'Gran', relationship: 'grandparent', birthDate: '1960-01-01' });

    // By relationship, then oldest first.
    expect((await members()).map((m: any) => m.name)).toEqual(['Peter', 'Ada', 'Gran', 'Bo']);
    expect(await children()).toEqual([{ id: ada.id, name: 'Ada', birthDate: '2025-03-01', createdAt: expect.any(Number) }]);

    const patch = (id: number, payload: object, h: object = p) => app.inject({ method: 'PATCH', url: `/api/family/members/${id}`, headers: h, payload });
    expect((await patch(ada.id, { name: 'Ada Lovelace' })).json().member).toMatchObject({ name: 'Ada Lovelace', birthDate: '2025-03-01' });
    expect((await patch(999, { name: 'X' })).statusCode).toBe(404);
    expect((await patch(bo.id, { relationship: 'aunt' })).statusCode).toBe(400);
    // One of our children with a sleep log stays one.
    await app.inject({ method: 'POST', url: `/api/sleep/children/${ada.id}/sleeps`, headers: p, payload: { startAt: Date.now() - H, endAt: Date.now() } });
    expect((await patch(ada.id, { relationship: 'cousin' })).statusCode).toBe(409);
    expect((await patch(bo.id, { relationship: 'child' })).json().member).toMatchObject({ relationship: 'child', userId: ids.wife });
    expect((await children()).map((c: any) => c.name)).toEqual(['Bo', 'Ada Lovelace']);
    expect((await patch(bo.id, { relationship: 'cousin', userId: null })).json().member).toMatchObject({ relationship: 'cousin', userId: null });

    // Live: Family and Sleep pages hear about it.
    const { ws, events } = await connect('wife');
    expect((await app.inject({ method: 'DELETE', url: `/api/family/members/${ada.id}`, headers: p })).statusCode).toBe(200);
    await expect.poll(() => events.map((e) => e.type)).toEqual(expect.arrayContaining(['family.changed', 'sleep.changed']));
    ws.close();
    expect(await sql.get('SELECT COUNT(*) AS n FROM sleeps')).toEqual({ n: 0 });

    // Bots: no. AI assistants: read only.
    const bot = { authorization: `Bearer ${await srv.createApiToken(ids.bot, null)}` };
    expect((await app.inject({ url: '/api/family/members', headers: bot })).statusCode).toBe(403);
    const ai = { authorization: `Bearer ${await oauth()}` };
    expect(await members(ai)).toHaveLength(3);
    expect((await add({ name: 'Eve', relationship: 'child' }, ai)).statusCode).toBe(403);
    expect(await call(ai.authorization.slice(7), 'list_family')).toEqual({
      family: [
        expect.objectContaining({ name: 'Peter', relationship: 'Parent' }),
        expect.objectContaining({ name: 'Gran', relationship: 'Grandparent' }),
        expect.objectContaining({ name: 'Bo', relationship: 'Cousin' }),
      ],
    });
  });

  it('took over the children with their ids, and sleeps refer to the new table', async () => {
    const sleeps = (await sql.get(`SELECT sql FROM sqlite_master WHERE name = 'sleeps'`)) as { sql: string };
    expect(sleeps.sql).toContain('REFERENCES "family_members"');
  });
});

/** A stand-in for laptop-iot/agent.mjs: connects with the token and records what the site asks of it. */
async function fakeHub(token: string) {
  const { ws, events: got, closed } = await openSocket('/api/devices/agent');
  ws.send(JSON.stringify({ type: 'hello', token, version: 1 }));
  const send = (m: object) => ws.send(JSON.stringify(m));
  return { ws, got, closed, send, welcomed: () => expect.poll(() => got.some((m) => m.type === 'welcome')).toBe(true) };
}

const off = { on: false, brightness: 50, hue: 200, saturation: 55, colorTemp: null };
const light = (state: object | null, o: object = {}) => ({ key: 'tapo-1', kind: 'light', name: 'Nursery', model: 'L530', reachable: !!state, state, ...o });

async function setupHub() {
  const p = await login('peter');
  const w = await login('wife');
  const made = await app.inject({ method: 'POST', url: '/api/devices/hubs', headers: p, payload: { name: 'Laptop' } });
  expect(made.statusCode).toBe(201);
  const { hub, token } = made.json();
  expect(token).toMatch(/^pmi_/);
  expect(hub).toMatchObject({ name: 'Laptop', online: false, lastSeenAt: null, devices: 0 });
  const lights = async (h: object = p) => (await app.inject({ url: '/api/devices/lights', headers: h })).json().lights;
  const events = async (id: number, q = '') => (await app.inject({ url: `/api/devices/lights/${id}/events${q}`, headers: w })).json();
  return { p, w, hub, token, lights, events };
}

/** Answers every command like the helper: with the light's state after the change. */
function answer(h: Awaited<ReturnType<typeof fakeHub>>, state: Record<string, unknown>, error?: string) {
  const seen = new Set<number>();
  const timer = setInterval(() => {
    for (const m of h.got) {
      if (m.type !== 'set' || seen.has(m.cmdId)) continue;
      seen.add(m.cmdId);
      Object.assign(state, m.state);
      if (m.state.hue !== undefined) state.colorTemp = null;
      if (m.state.colorTemp !== undefined) Object.assign(state, { hue: null, saturation: null });
      h.send(error ? { type: 'done', cmdId: m.cmdId, error } : { type: 'done', cmdId: m.cmdId, device: light({ ...state }) });
    }
  }, 10);
  return () => clearInterval(timer);
}

describe('home devices', () => {
  it("keeps each light's history as its hub reports it", async () => {
    const { w, token, lights, events } = await setupHub();
    expect((await fakeHub('pmi_nope').then((h) => h.closed))).toBe(4401);
    // Everyone sees the hubs.
    expect((await app.inject({ url: '/api/devices/hubs', headers: w })).json().hubs).toHaveLength(1);

    const hub = await fakeHub(token);
    await hub.welcomed();
    const live = await connect('wife');
    hub.send({ type: 'devices', devices: [light(off)] });
    await expect.poll(async () => (await lights()).length).toBe(1);
    const [l] = await lights();
    expect(l).toMatchObject({ name: 'Nursery', model: 'L530', hubName: 'Laptop', watched: true, reachable: true, state: off });
    await expect.poll(() => live.events.some((e) => e.type === 'devices.changed')).toBe(true);
    live.ws.close();

    // The same again is nothing new; a change, not answering, and back again are.
    hub.send({ type: 'devices', devices: [light(off)] });
    hub.send({ type: 'devices', devices: [light({ ...off, on: true })] });
    hub.send({ type: 'devices', devices: [light(null)] });
    hub.send({ type: 'devices', devices: [light({ ...off, on: true, hue: null, saturation: null, colorTemp: 2700 })] });
    // Nonsense is left out.
    const now = light({ ...off, on: true, hue: null, saturation: null, colorTemp: 2700 });
    hub.send({ type: 'devices', devices: [now, light({ ...off, brightness: 500 }, { key: 'other' }), { key: 'x', kind: 'fridge' }] });
    await expect.poll(async () => (await lights()).length).toBe(2);
    expect((await events(l.id)).events.map((e: any) => [e.kind, e.state?.on ?? null, e.state?.colorTemp ?? null, e.cause])).toEqual([
      ['state', false, null, ''],
      ['state', true, null, ''],
      ['unreachable', null, null, ''],
      ['state', true, 2700, ''],
    ]);
    // A reading that makes no sense counts as not answering; one that isn't a light is left out.
    expect((await lights()).map((x: any) => [x.name, x.reachable])).toEqual([['Nursery', false], ['Nursery', true]].reverse());

    // From a time on: the event before it says what the light was then.
    const all = (await events(l.id)).events;
    const later = await events(l.id, `?from=${all[2].at + 1}`);
    expect(later.before.kind).toBe('unreachable');
    expect((await app.inject({ url: `/api/devices/lights/${l.id}/events?from=1&to=${Date.now()}`, headers: w })).statusCode).toBe(400);

    // The hub stops watching a bulb, then goes away: unwatched.
    hub.send({ type: 'devices', devices: [now] });
    await expect.poll(async () => (await lights()).find((x: any) => x.id !== l.id).hubId).toBe(null);
    hub.ws.close();
    await expect.poll(async () => (await lights()).find((x: any) => x.id === l.id).watched).toBe(false);
    expect((await events(l.id)).events.at(-1).kind).toBe('unwatched');
    expect((await app.inject({ url: '/api/devices/hubs', headers: w })).json().hubs[0]).toMatchObject({ online: false, lastSeenAt: expect.any(Number) });
    // Back soon (a deploy cuts every connection) with nothing changed: no gap in the history after all.
    const count = (await events(l.id)).events.length;
    const back = await fakeHub(token);
    await back.welcomed();
    back.send({ type: 'devices', devices: [now] });
    await expect.poll(async () => (await events(l.id)).events.length).toBe(count - 1);
    expect((await events(l.id)).events.at(-1).kind).toBe('state');
  });

  it('changes a light through its hub, and remembers who did', async () => {
    const { p, w, hub: h, token, lights, events } = await setupHub();
    const hub = await fakeHub(token);
    await hub.welcomed();
    hub.send({ type: 'devices', devices: [light(off)] });
    await expect.poll(async () => (await lights()).length).toBe(1);
    const [l] = await lights();
    const set = (payload: object, who: object = w) => app.inject({ method: 'POST', url: `/api/devices/lights/${l.id}`, headers: who, payload });
    const stop = answer(hub, { ...off });

    const res = await set({ on: true, brightness: 80 });
    expect(res.statusCode).toBe(200);
    expect(res.json().light.state).toEqual({ ...off, on: true, brightness: 80 });
    expect(hub.got.find((m) => m.type === 'set')).toEqual({ type: 'set', cmdId: expect.any(Number), key: 'tapo-1', state: { on: true, brightness: 80 } });
    expect((await events(l.id)).events.at(-1)).toMatchObject({ kind: 'state', cause: 'app', byName: 'Wife' });
    // Only light settings, and sensible ones.
    for (const bad of [{}, { brightness: 0 }, { hue: 10 }, { hue: 1, saturation: 1, colorTemp: 3000 }, { on: 'yes' }, { colorTemp: 9000 }])
      expect((await set(bad)).statusCode, JSON.stringify(bad)).toBe(400);
    expect(hub.got.filter((m) => m.type === 'set')).toHaveLength(1);

    // AI assistants may use the lights, not the hubs or their tokens.
    const ai = await oauth('peter');
    expect((await app.inject({ url: '/api/devices/hubs', headers: { authorization: `Bearer ${ai}` } })).statusCode).toBe(403);
    expect(await call(ai, 'list_lights')).toMatchObject({ lights: [{ name: 'Nursery', now: 'on, 80%, light blue' }] });
    expect(await call(ai, 'set_light', { colour: 'red' })).toMatchObject({ now: 'on, 80%, red' });
    expect(await call(ai, 'set_light', { on: false })).toMatchObject({ now: 'off' });
    const history = await call(ai, 'light_history', { light: 'nurs' });
    expect(history.changes.map((c: any) => [c.now, c.by])).toEqual([
      ['off', 'outside the apps'],
      ['on, 80%, light blue', 'Wife'],
      ['on, 80%, red', 'Peter'],
      ['off', 'Peter'],
    ]);
    stop();

    // The hub can't do it: its reason comes back.
    const stopFailing = answer(hub, { ...off }, 'Nursery did not answer');
    const failed = await set({ on: true });
    expect(failed.statusCode).toBe(502);
    expect(failed.json().error).toBe('Nursery did not answer');
    stopFailing();
    // Answers to commands it never got are ignored.
    hub.send({ type: 'done', cmdId: 999, device: light({ ...off, on: true }) });

    // A new token cuts the old connection; then the light can't be reached.
    expect((await app.inject({ method: 'POST', url: `/api/devices/hubs/${h.id}/token`, headers: p })).statusCode).toBe(201);
    expect(await hub.closed).toBe(4401);
    const offline = await set({ on: true });
    expect(offline.statusCode).toBe(409);
    expect(offline.json().error).toMatch(/offline/);
    expect((await app.inject({ method: 'DELETE', url: `/api/devices/hubs/${h.id}`, headers: w })).statusCode).toBe(200);
    // The light and its history stay until someone forgets it.
    expect(await lights()).toHaveLength(1);
    expect((await app.inject({ method: 'DELETE', url: `/api/devices/lights/${l.id}`, headers: w })).statusCode).toBe(200);
    expect(await sql.get('SELECT COUNT(*) AS n FROM iot_events')).toEqual({ n: 0 });
  });

  it("turns a child's wake light on once a nap has lasted long enough, unless they woke up first", async () => {
    const { p, w, token, lights, events } = await setupHub();
    const hub = await fakeHub(token);
    await hub.welcomed();
    hub.send({ type: 'devices', devices: [light(off)] });
    await expect.poll(async () => (await lights()).length).toBe(1);
    const [l] = await lights();
    const child = (await app.inject({ method: 'POST', url: '/api/family/members', headers: p, payload: { name: 'Christina', relationship: 'child' } })).json().member;

    const wakeLights = async (h: object = w) => (await app.inject({ url: '/api/sleep/wake-lights', headers: h })).json();
    expect((await wakeLights()).devices).toEqual([{ id: l.id, name: 'Nursery', watched: true }]);
    const setWake = (payload: object) => app.inject({ method: 'PUT', url: `/api/sleep/children/${child.id}/wake-light`, headers: w, payload });
    expect((await setWake({ deviceId: l.id, afterMin: 2 })).statusCode).toBe(400);
    expect((await setWake({ deviceId: 999, afterMin: 75 })).statusCode).toBe(400);
    expect((await setWake({ deviceId: l.id, afterMin: 75 })).json().lights).toEqual([
      { childId: child.id, deviceId: l.id, deviceName: 'Nursery', afterMin: 75, setBy: ids.wife },
    ]);

    const sets = () => hub.got.filter((m) => m.type === 'set');
    const at = (h: number, m = 0) => {
      const d = localParts(Date.now() - 86_400_000, TZ);
      return fromLocal(d.year, d.month, d.day, h, m, 0, TZ);
    };
    const sleep = async (startAt: number, endAt: number | null = null) =>
      (await app.inject({ method: 'POST', url: `/api/sleep/children/${child.id}/sleeps`, headers: p, payload: { startAt, endAt } })).json().sleep;
    const wake = (s: any, endAt: number) => app.inject({ method: 'PATCH', url: `/api/sleep/sleeps/${s.id}`, headers: p, payload: { endAt } });
    const sleeps = async () => (await app.inject({ url: `/api/sleep/children/${child.id}/sleeps?from=${at(0)}&to=${Date.now() + MIN}`, headers: p })).json().sleeps;

    // A nap: nothing at 74 minutes; at 75 the light goes on light blue, once.
    const nap = await sleep(at(13));
    await wakeLightsAt(nap.startAt + 74 * MIN);
    await wakeLightsAt(nap.startAt + 75 * MIN);
    await expect.poll(() => sets().length).toBe(1);
    expect(sets()[0]).toMatchObject({ key: 'tapo-1', state: { on: true, hue: 200, saturation: 55 } });
    expect((await sleeps())[0].wakeLightAt).toBe(nap.startAt + 75 * MIN);
    hub.send({ type: 'done', cmdId: sets()[0].cmdId, device: light({ ...off, on: true }) });
    await expect.poll(async () => (await events(l.id)).events.at(-1)).toMatchObject({ cause: 'wake', childName: 'Christina', byName: 'Wife' });
    await wakeLightsAt(nap.startAt + 76 * MIN);
    await wake(nap, at(14, 30));

    // Woke up early, long past the due time, or a night sleep: nothing.
    const early = await sleep(at(15), at(15, 40));
    await wakeLightsAt(early.startAt + 75 * MIN);
    const late = await sleep(at(16));
    await wakeLightsAt(late.startAt + 91 * MIN);
    await wake(late, at(18));
    const night = await sleep(at(20));
    await wakeLightsAt(night.startAt + 75 * MIN);
    await wake(night, at(21));

    // The hub offline when it is due: nothing yet, then as soon as it is back (within 15 minutes).
    hub.ws.close();
    await expect.poll(async () => (await lights())[0].watched).toBe(false);
    await sql.run('DELETE FROM sleeps');
    const nap2 = await sleep(at(12));
    await wakeLightsAt(nap2.startAt + 75 * MIN);
    expect((await sleeps()).find((s: any) => s.id === nap2.id).wakeLightAt).toBe(null);
    const back = await fakeHub(token);
    await back.welcomed();
    await wakeLightsAt(nap2.startAt + 80 * MIN);
    await expect.poll(() => back.got.filter((m) => m.type === 'set').length).toBe(1);
    await new Promise((r) => setTimeout(r, 100));
    expect(sets()).toHaveLength(1);

    // Turned off: nothing more.
    expect((await setWake({ deviceId: null })).json().lights).toEqual([]);
  });
});

const wakeLightsAt = (t: number) => wakeLights(t);
