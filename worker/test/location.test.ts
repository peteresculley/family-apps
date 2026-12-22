import { describe, expect, it } from 'vitest';
import { app, connect, ids, login, sql, srv, web } from './harness.js';

// The Family app's Map: only the people let in with `npm run admin -- location-allow` see or send locations; only the
// latest is kept; pausing deletes it; opening the map asks the other phone for a fix with an FCM push.

const admin = (command: string, payload: object = {}) =>
  app.inject({ method: 'POST', url: `/api/admin/${command}`, headers: { authorization: 'Bearer test-admin' }, payload });

/** Plays Google: the OAuth token exchange and FCM. Returns the pushes sent, as {token, data}. */
function fakeGoogle(gone: string[] = []) {
  const pushes: { token: string; data: Record<string, string>; priority: string }[] = [];
  web.set('oauth2.googleapis.com', async (_url, init) => {
    const form = new URLSearchParams(String(init.body));
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    expect(form.get('assertion')?.split('.')).toHaveLength(3);
    return Response.json({ access_token: 'google-access', expires_in: 3600 });
  });
  web.set('fcm.googleapis.com', async (url, init) => {
    expect(url.pathname).toBe('/v1/projects/family-test/messages:send');
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer google-access');
    const { message } = JSON.parse(String(init.body));
    if (gone.includes(message.token)) return Response.json({ error: { details: [{ errorCode: 'UNREGISTERED' }] } }, { status: 404 });
    pushes.push({ token: message.token, data: message.data, priority: message.android.priority });
    return Response.json({ name: 'projects/family-test/messages/1' });
  });
  return pushes;
}

async function setUp() {
  const p = await login('peter');
  const w = await login('wife');
  expect((await admin('location-allow', { user: 'peter' })).statusCode).toBe(200);
  expect((await admin('location-allow', { user: 'wife' })).statusCode).toBe(200);
  const phone = async (h: object) => (await app.inject({ method: 'POST', url: '/api/location/phone', headers: h })).json().secret as string;
  return { p, w, peterPhone: await phone(p), wifePhone: await phone(w) };
}

const report = (token: string, payload: object) =>
  app.inject({ method: 'POST', url: '/api/location/report', headers: { authorization: `Bearer ${token}` }, payload });
const map = async (h: object) => (await app.inject({ url: '/api/location', headers: h })).json();

describe('location sharing', () => {
  it('only the two people let in see anything; others, bots and assistants never', async () => {
    const { p } = await setUp();
    const s = await login('stranger');
    expect(await map(s)).toEqual({ allowed: false });
    for (const [method, url] of [['POST', '/api/location/refresh'], ['POST', '/api/location/phone'], ['POST', '/api/location/pause']] as const)
      expect((await app.inject({ method, url, headers: s, payload: { paused: true } })).statusCode).toBe(403);
    expect((await app.inject({ url: '/api/location', headers: { authorization: 'Bearer nonsense' } })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/location' })).statusCode).toBe(401);

    // An AI assistant of someone who shares is refused too.
    await sql.run(`INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES ('c1', 'Claude', '[]', 0)`);
    const grant = Number((await sql.run(`INSERT INTO oauth_grants (client_id, user_id, created_at, last_used_at) VALUES ('c1', ?, 0, 0)`, ids.peter)).lastInsertRowid);
    const assistant = { authorization: `Bearer ${(await srv.issueOAuthTokens(grant)).access}` };
    expect((await app.inject({ url: '/api/location', headers: assistant })).statusCode).toBe(403);
    const m = await map(p);
    expect(m.allowed).toBe(true);
    expect(m.people.map((x: any) => x.name)).toEqual(['Peter', 'Wife']);

    // Removed: nothing any more.
    expect((await admin('location-remove', { user: 'peter' })).json().removed).toBe(true);
    expect(await map(p)).toEqual({ allowed: false });
  });

  it('keeps only the latest location, from the phone token, and tells the other one live', async () => {
    const { p, w, peterPhone } = await setUp();
    const { ws, events } = await connect('wife');
    const s = await connect('stranger');

    expect((await report('pml_wrong', { battery: 50 })).statusCode).toBe(401);
    expect((await report(peterPhone, { fix: { lat: 91, lng: 0, accuracy: 5, at: Date.now() } })).statusCode).toBe(400);
    expect((await report(peterPhone, { battery: 'full' })).statusCode).toBe(400);

    const t = Date.now();
    const r = await report(peterPhone, { fix: { lat: 52.52, lng: 13.405, accuracy: 30, at: t - 60_000 }, battery: 81.4, charging: false, moving: true, fcmToken: 'fcm-peter' });
    expect(r.json()).toEqual({ paused: false });
    await expect.poll(() => events.map((e) => e.type)).toContain('location.changed');
    expect(s.events.map((e) => e.type)).not.toContain('location.changed');
    ws.close();
    s.ws.close();

    // A delayed, older fix doesn't replace a newer one; a heartbeat only says the phone is there.
    await report(peterPhone, { fix: { lat: 1, lng: 1, accuracy: 10, at: t - 120_000 } });
    await report(peterPhone, { moving: false });
    const peter = (await map(w)).people.find((x: any) => x.userId === ids.peter);
    expect(peter).toEqual({
      userId: ids.peter,
      name: 'Peter',
      paused: false,
      phone: true,
      askable: true,
      contactAt: expect.any(Number),
      fix: { lat: 52.52, lng: 13.405, accuracy: 30, at: t - 60_000 },
      battery: 81,
      charging: false,
      moving: false,
    });
    expect(await sql.all('SELECT user_id FROM location_latest')).toEqual([{ user_id: ids.peter }]);

    // Not in backups; a new phone token makes the old one useless.
    expect(Object.keys((await admin('export')).json().tables)).not.toContain('location_latest');
    expect(JSON.stringify((await admin('export')).json())).not.toContain('52.52');
    await app.inject({ method: 'POST', url: '/api/location/phone', headers: p });
    expect((await report(peterPhone, { battery: 50 })).statusCode).toBe(401);
  });

  it('pausing deletes the location and stops the phone; reports are then ignored', async () => {
    const pushes = fakeGoogle();
    const { p, w, peterPhone } = await setUp();
    await report(peterPhone, { fix: { lat: 52.5, lng: 13.4, accuracy: 20, at: Date.now() }, fcmToken: 'fcm-peter' });

    const paused = await app.inject({ method: 'POST', url: '/api/location/pause', headers: p, payload: { paused: true } });
    expect(paused.statusCode).toBe(200);
    expect(pushes).toEqual([{ token: 'fcm-peter', data: { type: 'pause' }, priority: 'HIGH' }]);
    expect(await sql.all('SELECT * FROM location_latest')).toEqual([]);
    expect((await report(peterPhone, { fix: { lat: 52.5, lng: 13.4, accuracy: 20, at: Date.now() } })).json()).toEqual({ paused: true });
    const peter = (await map(w)).people.find((x: any) => x.userId === ids.peter);
    expect(peter).toMatchObject({ paused: true, fix: null, contactAt: null });

    await app.inject({ method: 'POST', url: '/api/location/pause', headers: p, payload: { paused: false } });
    expect(pushes.at(-1)!.data).toEqual({ type: 'resume' });
    expect((await report(peterPhone, {})).json()).toEqual({ paused: false });
  });

  it('opening the map asks the other phone for a fix, once a minute, with nothing in the push', async () => {
    const pushes = fakeGoogle(['fcm-old']);
    const { p, w, peterPhone, wifePhone } = await setUp();
    await report(peterPhone, { fcmToken: 'fcm-peter' });
    await report(wifePhone, { fcmToken: 'fcm-wife' });

    const refresh = (h: object) => app.inject({ method: 'POST', url: '/api/location/refresh', headers: h });
    expect((await refresh(p)).json()).toEqual({ asked: 1 });
    expect(pushes).toEqual([{ token: 'fcm-wife', data: { type: 'refresh' }, priority: 'HIGH' }]);
    expect((await refresh(p)).json()).toEqual({ asked: 0 }); // asked a moment ago
    expect((await refresh(w)).json()).toEqual({ asked: 1 });
    expect(pushes.map((x) => x.token)).toEqual(['fcm-wife', 'fcm-peter']);

    // A token FCM no longer knows is forgotten.
    await sql.run('UPDATE location_people SET fcm_token = ?, refresh_asked_at = NULL WHERE user_id = ?', 'fcm-old', ids.wife);
    expect((await refresh(p)).json()).toEqual({ asked: 0 });
    expect(await sql.get('SELECT fcm_token FROM location_people WHERE user_id = ?', ids.wife)).toEqual({ fcm_token: null });
    expect((await map(p)).people.find((x: any) => x.userId === ids.wife).askable).toBe(false);
  });
});
