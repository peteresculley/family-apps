import { afterEach, describe, expect, it, vi } from 'vitest';
import { fromLocal } from '../../server/src/localTime.js';
import { app, connect, ids, login, sql, srv, TZ } from './harness.js';

// The Health app's Daily tab: things each family member does every day, checked off per local date.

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
});
