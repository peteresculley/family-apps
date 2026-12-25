import { afterEach, describe, expect, it, vi } from 'vitest';
import { fromLocal } from '../../server/src/localTime.js';
import { app, connect, ids, login, sql, srv, TZ } from './harness.js';

// The Today app's Today tab: things each family member does every day, checked off per local date.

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

afterEach(() => void vi.useRealTimers());

describe('daily list', () => {
  it('checks items off per day; the record stays', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(fromLocal(2027, 3, 27, 9, 0, 0, TZ));
    const p = await login('peter');
    const w = await login('wife');
    const member = async (name: string, userId: number | null) =>
      (await app.inject({ method: 'POST', url: '/api/family/members', headers: p, payload: { name, relationship: 'parent', userId } })).json().member;
    const peter = await member('Peter', ids.peter);
    const wife = await member('Anna', ids.wife);
    const add = (payload: object, h: object = p) => app.inject({ method: 'POST', url: '/api/daily/items', headers: h, payload });
    const daily = async (h: object = p) => (await app.inject({ url: '/api/daily', headers: h })).json();
    const done = (id: number, payload: object, h: object = p) => app.inject({ method: 'PUT', url: `/api/daily/items/${id}/done`, headers: h, payload });

    const d3 = (await add({ memberId: peter.id, name: '  Vitamin D   1000 IU ' })).json().item;
    expect(d3).toEqual({ id: expect.any(Number), memberId: peter.id, name: 'Vitamin D 1000 IU', since: '2027-03-27', done: null, doneDates: [], createdAt: expect.any(Number) });
    const iron = (await add({ memberId: wife.id, name: 'Iron' }, w)).json().item;
    expect((await add({ memberId: 999, name: 'X' })).statusCode).toBe(400);
    expect((await add({ memberId: peter.id, name: ' ' })).statusCode).toBe(400);

    // Both see everything, and both check anything off; checked items stay on today's list.
    const { ws, events } = await connect('wife');
    expect((await done(d3.id, { done: true }, w)).json().item.done).toEqual({ by: ids.wife, at: expect.any(Number) });
    await expect.poll(() => events.map((e) => e.type)).toContain('daily.changed');
    ws.close();
    expect((await done(d3.id, { done: true })).statusCode).toBe(200); // twice is fine; the first check counts
    let list = await daily();
    expect(list).toMatchObject({ today: '2027-03-27', nextDayAt: Date.parse('2027-03-27T23:00:00Z'), days: ['2027-03-21', '2027-03-22', '2027-03-23', '2027-03-24', '2027-03-25', '2027-03-26', '2027-03-27'] });
    expect(list.items.map((i: any) => [i.name, i.done?.by ?? null])).toEqual([['Vitamin D 1000 IU', ids.wife], ['Iron', null]]);
    expect((await done(iron.id, { done: 'yes' })).statusCode).toBe(400);
    expect((await done(iron.id, { done: true, date: '2027-03-26' })).statusCode).toBe(400); // wasn't on the list yet
    expect((await done(iron.id, { done: true, date: '2027-03-28' })).statusCode).toBe(400); // tomorrow

    // The next day starts fresh (clocks go forward that night); yesterday's checks are the record.
    vi.setSystemTime(fromLocal(2027, 3, 28, 8, 0, 0, TZ));
    list = await daily(w);
    expect(list.today).toBe('2027-03-28');
    expect(list.nextDayAt).toBe(Date.parse('2027-03-28T22:00:00Z'));
    expect(list.items.map((i: any) => [i.name, i.done, i.doneDates])).toEqual([['Vitamin D 1000 IU', null, ['2027-03-27']], ['Iron', null, []]]);
    // A forgotten tick, yesterday; and undone again.
    expect((await done(iron.id, { done: true, date: '2027-03-27' })).json().item.doneDates).toEqual(['2027-03-27']);
    expect((await done(iron.id, { done: false, date: '2027-03-27' })).json().item.doneDates).toEqual([]);
    expect((await done(iron.id, { done: true, date: '2027-03-21' })).statusCode).toBe(400);

    // Renamed and moved to someone else, it keeps its record; removed, it's off the list, its record kept.
    const patched = await app.inject({ method: 'PATCH', url: `/api/daily/items/${d3.id}`, headers: w, payload: { name: 'Vitamin D', memberId: wife.id } });
    expect(patched.json().item).toMatchObject({ name: 'Vitamin D', memberId: wife.id, doneDates: ['2027-03-27'] });
    expect((await app.inject({ method: 'DELETE', url: `/api/daily/items/${d3.id}`, headers: p })).statusCode).toBe(200);
    expect((await daily()).items.map((i: any) => i.name)).toEqual(['Iron']);
    expect((await done(d3.id, { done: true })).statusCode).toBe(404);
    expect(await sql.get('SELECT COUNT(*) AS n FROM daily_checks WHERE item_id = ?', d3.id)).toEqual({ n: 1 });

    // Bots: no. Assistants: everything but removing.
    const bot = { authorization: `Bearer ${await srv.createApiToken(ids.bot, null)}` };
    expect((await app.inject({ url: '/api/daily', headers: bot })).statusCode).toBe(403);
    const ai = await oauth();
    expect((await app.inject({ method: 'DELETE', url: `/api/daily/items/${iron.id}`, headers: { authorization: `Bearer ${ai}` } })).statusCode).toBe(403);
    expect(await call(ai, 'add_daily_item', { person: 'me', name: 'Omega 3' })).toEqual({ id: expect.any(Number), person: 'Peter', name: 'Omega 3' });
    expect((await call(ai, 'check_daily_item', { item: 'iron' })).doneToday).toBe(true);
    expect((await call(ai, 'check_daily_item', { item: 'nothing' })).error).toMatch(/No daily item matches/);
    expect((await call(ai, 'get_daily')).people).toEqual([
      { name: 'Peter', items: [{ id: expect.any(Number), name: 'Omega 3', doneToday: false, last7Days: '0 of 1 days' }] },
      { name: 'Anna', items: [{ id: iron.id, name: 'Iron', doneToday: expect.stringMatching(/^2027-03-28 \d\d:\d\d by Peter \(me\)$/), last7Days: '1 of 2 days' }] },
    ]);

    // Someone who leaves the family list takes their items along.
    await app.inject({ method: 'DELETE', url: `/api/family/members/${wife.id}`, headers: p });
    expect((await daily()).items.map((i: any) => i.name)).toEqual(['Omega 3']);
  });

  it('keeps the history: rates and streaks, removed items included', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const at = (day: number, hour = 9) => vi.setSystemTime(fromLocal(2027, 1, day, hour, 0, 0, TZ));
    at(1);
    const p = await login('peter');
    const peter = (await app.inject({ method: 'POST', url: '/api/family/members', headers: p, payload: { name: 'Peter', relationship: 'parent', userId: ids.peter } })).json().member;
    const add = async (name: string) => (await app.inject({ method: 'POST', url: '/api/daily/items', headers: p, payload: { memberId: peter.id, name } })).json().item;
    const done = (id: number) => app.inject({ method: 'PUT', url: `/api/daily/items/${id}/done`, headers: p, payload: { done: true } });
    const history = async (days?: number) => (await app.inject({ url: `/api/daily/history${days ? `?days=${days}` : ''}`, headers: p })).json();

    const d = await add('Vitamin D');
    const zinc = await add('Zinc');
    // Vitamin D: Jan 1–3, then 5–6 (today, the 6th, done). Zinc: Jan 1–2, removed on the 4th.
    for (const day of [1, 2, 3, 5, 6]) {
      at(day);
      await done(d.id);
      if (day <= 2) await done(zinc.id);
    }
    at(4);
    expect((await app.inject({ method: 'DELETE', url: `/api/daily/items/${zinc.id}`, headers: p })).statusCode).toBe(200);
    const omega = await add('Omega 3'); // added the 4th, never done
    at(6);

    const h = await history(7);
    expect(h.today).toBe('2027-01-06');
    expect(h.days).toEqual(['2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03', '2027-01-04', '2027-01-05', '2027-01-06']);
    expect(h.items).toEqual([
      { id: d.id, memberId: peter.id, name: 'Vitamin D', since: '2027-01-01', until: null, doneDates: ['2027-01-01', '2027-01-02', '2027-01-03', '2027-01-05', '2027-01-06'], streak: 2, bestStreak: 3 },
      { id: zinc.id, memberId: peter.id, name: 'Zinc', since: '2027-01-01', until: '2027-01-03', doneDates: ['2027-01-01', '2027-01-02'], streak: 0, bestStreak: 2 },
      { id: omega.id, memberId: peter.id, name: 'Omega 3', since: '2027-01-04', until: null, doneDates: [], streak: 0, bestStreak: 0 },
    ]);
    // While today is still open, the streak counts up to yesterday.
    at(7);
    expect((await history(1)).items.map((i: any) => [i.name, i.streak])).toEqual([['Vitamin D', 2], ['Omega 3', 0]]); // Zinc: gone before the range
    expect((await history()).days).toHaveLength(30);
    expect((await app.inject({ url: '/api/daily/history?days=0', headers: p })).statusCode).toBe(400);
    expect((await app.inject({ url: '/api/daily/history?days=400', headers: p })).statusCode).toBe(400);

    expect((await call(await oauth(), 'daily_history', { days: 7 })).people).toEqual([
      {
        name: 'Peter',
        items: [
          { name: 'Vitamin D', done: '5 of 6 days', doneToday: false, streak: 2, bestStreak: 3 },
          { name: 'Zinc', removedAfter: '2027-01-03', done: '2 of 3 days', doneToday: false, streak: 0, bestStreak: 2 },
          { name: 'Omega 3', done: '0 of 3 days', doneToday: false, streak: 0, bestStreak: 0 },
        ],
      },
    ]);
  });

  it('has a calendar: events are on the Today list on their own day only', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(fromLocal(2027, 3, 27, 9, 0, 0, TZ));
    const p = await login('peter');
    const w = await login('wife');
    const member = async (name: string, userId: number | null) =>
      (await app.inject({ method: 'POST', url: '/api/family/members', headers: p, payload: { name, relationship: 'parent', userId } })).json().member;
    const peter = await member('Peter', ids.peter);
    const url = '/api/daily/events';
    const add = (payload: object) => app.inject({ method: 'POST', url, headers: p, payload });
    const today = async () => (await app.inject({ url: '/api/daily', headers: w })).json().events;
    const mine = async (h: object) => (await app.inject({ url: '/api/daily/mine', headers: h })).json();
    const range = (from: string, to: string) => app.inject({ url: `${url}?from=${from}&to=${to}`, headers: p });

    const dentist = (await add({ memberId: peter.id, name: ' Dentist  14:30 ', date: '2027-03-28' })).json().event;
    expect(dentist).toEqual({ id: expect.any(Number), memberId: peter.id, name: 'Dentist 14:30', date: '2027-03-28', done: null, createdAt: expect.any(Number) });
    for (const date of [undefined, '', '28.3.2027', '2027-02-30', '2027-13-01', 20270328]) expect((await add({ memberId: peter.id, name: 'X', date })).statusCode, String(date)).toBe(400);
    expect((await add({ memberId: 999, name: 'X', date: '2027-03-28' })).statusCode).toBe(400);
    await app.inject({ method: 'POST', url: '/api/daily/items', headers: p, payload: { memberId: peter.id, name: 'Vitamin D' } });

    // Not today, but tomorrow; and the day after it's gone from the list again.
    expect(await today()).toEqual([]);
    expect((await mine(p)).items).toEqual([{ name: 'Vitamin D', done: false }]);
    vi.setSystemTime(fromLocal(2027, 3, 28, 0, 1, 0, TZ));
    expect(await today()).toEqual([dentist]);
    const done = (payload: object) => app.inject({ method: 'PUT', url: `${url}/${dentist.id}/done`, headers: w, payload });
    expect((await done({})).statusCode).toBe(400);
    expect((await done({ done: true })).json().event.done).toEqual({ by: ids.wife, at: expect.any(Number) });
    // The home screen widget: only one's own, and nobody when not linked to a family member.
    expect(await mine(p)).toEqual({
      today: '2027-03-28',
      nextDayAt: Date.parse('2027-03-28T22:00:00Z'),
      member: { id: peter.id, name: 'Peter' },
      items: [{ name: 'Dentist 14:30', done: true }, { name: 'Vitamin D', done: false }],
    });
    expect(await mine(w)).toMatchObject({ member: null, items: [] });
    vi.setSystemTime(fromLocal(2027, 3, 29, 8, 0, 0, TZ));
    expect(await today()).toEqual([]);
    expect((await range('2027-03-01', '2027-03-31')).json().events).toMatchObject([{ id: dentist.id, done: { by: ids.wife } }]);
    expect((await range('2027-03-29', '2027-03-31')).json().events).toEqual([]);
    expect((await range('2027-01-01', '2029-01-01')).statusCode).toBe(400);
    expect((await range('', '')).statusCode).toBe(400);

    // Moved to today; undone; deleted, by people only.
    expect((await app.inject({ method: 'PATCH', url: `${url}/${dentist.id}`, headers: w, payload: { date: '2027-03-29' } })).json().event).toMatchObject({ name: 'Dentist 14:30', date: '2027-03-29' });
    expect((await done({ done: false })).json().event.done).toBeNull();
    expect((await today()).map((e: any) => e.name)).toEqual(['Dentist 14:30']);
    const ai = await oauth();
    expect((await call(ai, 'get_daily')).people).toEqual([
      { name: 'Peter', items: [expect.objectContaining({ name: 'Vitamin D' })], onlyToday: [{ id: dentist.id, name: 'Dentist 14:30', date: '2027-03-29', person: 'Peter', done: false }] },
    ]);
    const passport = await call(ai, 'add_calendar_event', { person: 'me', name: 'Renew passport', date: '2027-04-02' });
    expect(passport).toMatchObject({ person: 'Peter', name: 'Renew passport', date: '2027-04-02' });
    expect(await call(ai, 'update_calendar_event', { id: passport.id, date: '2027-04-03', done: true })).toMatchObject({ name: 'Renew passport', date: '2027-04-03', done: expect.stringMatching(/Peter/) });
    expect((await call(ai, 'list_calendar', { from: '2027-04-01', to: '2027-04-30', person: 'me' })).events.map((e: any) => e.date)).toEqual(['2027-04-03']);
    expect((await app.inject({ method: 'DELETE', url: `${url}/${dentist.id}`, headers: { authorization: `Bearer ${ai}` } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'DELETE', url: `${url}/${dentist.id}`, headers: w })).statusCode).toBe(200);
    expect((await app.inject({ method: 'DELETE', url: `${url}/${dentist.id}`, headers: w })).statusCode).toBe(404);
    expect(await today()).toEqual([]);
  });
});
