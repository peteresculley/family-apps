import crypto from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { fromLocal, localDate, localParts } from '../../server/src/localTime.js';
import { parseAmount, recipeWarnings, renderStep, type Ingredient } from '../../server/src/recipeText.js';
import { matchCamera } from '../src/cries.js';
import { downloadImage } from '../src/recipes.js';
import { occurrence } from '../src/todoRepeats.js';
import { MIGRATIONS } from '../src/schema.js';
import { hostOfRtsp } from '../src/devices.js';
import { app, connect, ids, login, openSocket, sql, srv, TZ, wakeLights, type Who } from './harness.js';

type Parts = ReturnType<typeof localParts>;

describe('account admin', () => {
  const me = (h: { cookie?: string; authorization?: string }) => app.inject({ url: '/api/me', headers: h });

  it('disabling a bot blocks its tokens until re-enabled', async () => {
    const authorization = `Bearer ${await srv.createApiToken(ids.bot, 'test')}`;
    await srv.setDisabled(ids.bot, true);
    expect((await me({ authorization })).statusCode).toBe(401);
    await srv.setDisabled(ids.bot, false);
    expect((await me({ authorization })).statusCode).toBe(200);
  });

  it('revokes bot tokens', async () => {
    const authorization = `Bearer ${await srv.createApiToken(ids.bot, 'test')}`;
    expect(await srv.revokeApiTokens(ids.bot, null)).toBe(1);
    expect((await me({ authorization })).statusCode).toBe(401);
  });

  it('delete removes the user, their 1:1 chats and their group messages, keeping the group', async () => {
    const group = await srv.createConversation({ kind: 'group', title: 'Fam', memberIds: [ids.peter, ids.wife, ids.stranger] });
    await srv.createMessage({ conversationId: ids.us, senderId: ids.wife, body: 'in 1:1' });
    await srv.createMessage({ conversationId: group, senderId: ids.wife, body: 'wife in group' });
    await srv.createMessage({ conversationId: group, senderId: ids.peter, body: 'peter in group' });
    const h = await login('wife');
    await srv.deleteUser(ids.wife);
    expect((await me(h)).statusCode).toBe(401);
    expect(await sql.get('SELECT id FROM conversations WHERE id = ?', ids.us)).toBeUndefined();
    const left = await sql.all('SELECT body FROM messages WHERE conversation_id = ?', group);
    expect(left).toEqual([{ body: 'peter in group' }]);
    expect(await sql.get('SELECT COUNT(*) AS n FROM members WHERE conversation_id = ?', group)).toEqual({ n: 2 });
  });

  it('deleting the last member of a group removes the group', async () => {
    const group = await srv.createConversation({ kind: 'group', title: 'Solo', memberIds: [ids.peter, ids.wife] });
    await srv.createMessage({ conversationId: group, senderId: ids.wife, body: 'bye' });
    await srv.deleteUser(ids.wife);
    expect(await sql.get('SELECT id FROM conversations WHERE id = ?', group)).toBeDefined();
    await srv.deleteUser(ids.peter);
    expect(await sql.get('SELECT id FROM conversations WHERE id = ?', group)).toBeUndefined();
  });
});

describe('conversations & messages', () => {
  it('lists only my conversations, including notes-to-self', async () => {
    const h = await login('wife');
    const res = await app.inject({ url: '/api/conversations', headers: h });
    const kinds = res.json().conversations.map((c: any) => c.kind).sort();
    expect(kinds).toEqual(['direct', 'self']);
  });

  it('non-members cannot read or post', async () => {
    const h = await login('stranger');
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
    const p = await login('peter');
    for (let i = 1; i <= 5; i++) {
      await app.inject({ method: 'POST', url: `/api/conversations/${ids.us}/messages`, headers: p, payload: { body: `m${i}` } });
    }
    const w = await login('wife');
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

describe('websocket', () => {
  it('pushes new messages to other members only', async () => {
    const wife = await connect('wife');
    const stranger = await connect('stranger');
    const p = await login('peter');
    await app.inject({
      method: 'POST',
      url: `/api/conversations/${ids.us}/messages`,
      headers: p,
      payload: { body: 'live!', clientId: 'abc' },
    });
    await expect.poll(() => wife.events.find((e) => e.type === 'message.created')?.message.body).toBe('live!');
    expect(wife.events.find((e) => e.type === 'message.created').message.clientId).toBe('abc');
    expect(stranger.events.some((e) => e.type === 'message.created')).toBe(false);

    const bad = await openSocket('/ws', { cookie: wife.cookie, origin: 'https://evil.example' });
    expect(await bad.closed).toBe(4401);
    wife.ws.close();
    stranger.ws.close();
  });
});

describe('unknown routes', () => {
  const rows = async () => (await sql.all('SELECT method, path, count FROM unknown_routes ORDER BY path'));

  it('returns 404 and counts hits per day, method and path, without the query string', async () => {
    for (const url of ['/key.json', '/key.json?x=1', '/.env'])
      expect((await app.inject({ url, headers: { 'x-forwarded-for': '1.2.3.4' } })).statusCode).toBe(404);
    await app.inject({ method: 'POST', url: '/.env' });
    expect(await rows()).toEqual([
      { method: 'GET', path: '/.env', count: 1 },
      { method: 'POST', path: '/.env', count: 1 },
      { method: 'GET', path: '/key.json', count: 2 },
    ]);
    // Nothing about the caller is stored.
    expect((await sql.all("SELECT name FROM pragma_table_info('unknown_routes')")).map((c: any) => c.name)).toEqual([
      'day',
      'method',
      'path',
      'count',
    ]);
  });

  it('does not count real routes', async () => {
    await app.inject({ url: '/api/health' });
    await app.inject({ url: '/api/conversations' }); // 401, but a known route
    expect(await rows()).toEqual([]);
  });

  it('caps distinct paths per day and folds the rest into (other)', async () => {
    for (let i = 0; i < 1005; i++) (await srv.recordUnknownRoute('GET', `/p${i}`, TZ));
    await srv.recordUnknownRoute('GET', '/p0', TZ);
    const n = (await sql.get('SELECT COUNT(*) AS n FROM unknown_routes')) as { n: number };
    expect(n.n).toBe(1001);
    expect(await sql.get("SELECT count FROM unknown_routes WHERE path = '(other)'")).toEqual({ count: 5 });
    expect(await sql.get("SELECT count FROM unknown_routes WHERE path = '/p0'")).toEqual({ count: 2 });
  });
});

describe('todo', () => {
  const asPeter = () => login('peter');
  const create = (headers: object, payload: object) => app.inject({ method: 'POST', url: '/api/todo/lists', headers, payload });

  it('keeps personal lists private and shows shared lists to every person', async () => {
    const p = await asPeter();
    const w = await login('wife');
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
    const token = await srv.createApiToken(ids.bot, null);
    expect((await app.inject({ url: '/api/todo/lists', headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(403);
  });

  it('adds, checks off, edits, deletes and clears items', async () => {
    const p = await asPeter();
    const w = await login('wife');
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
    expect(await sql.get('SELECT COUNT(*) AS n FROM todo_items')).toEqual({ n: 0 });
  });

  it('optionally assigns items to a person who can see the list', async () => {
    const p = await asPeter();
    const w = await login('wife');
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
    await srv.deleteUser(ids.wife);
    await app.inject({ method: 'PATCH', url: `/api/todo/lists/${ours.id}`, headers: p, payload: { shared: true } });
    await patch({ assignedTo: ids.stranger });
    expect(await sql.get('SELECT assigned_to FROM todo_items')).toEqual({ assigned_to: ids.stranger });
    await srv.deleteUser(ids.stranger);
    expect(await sql.get('SELECT assigned_to FROM todo_items')).toEqual({ assigned_to: null });
  });

  it('repeating items add an item on schedule, unless the last one is still open', async () => {
    const p = await asPeter();
    const w = await login('wife');
    const list = (await create(p, { title: 'Chores', shared: true })).json().list;
    const items = async () => (await app.inject({ url: `/api/todo/lists/${list.id}/items`, headers: p })).json().items;
    const repeats = async (h = p) => (await app.inject({ url: `/api/todo/lists/${list.id}/repeats`, headers: h })).json().repeats;
    const addRepeat = (payload: object, headers = p) =>
      app.inject({ method: 'POST', url: `/api/todo/lists/${list.id}/repeats`, headers, payload });
    const today = localDate(Date.now(), TZ);
    const later = (days: number) => occurrence(today, days, 'day', 1);

    // Starting today adds the first item at once, with the assignee.
    const r = (await addRepeat({ text: 'Call about ID card', every: 1, unit: 'week', assignedTo: ids.wife })).json().repeat;
    expect(r).toMatchObject({ text: 'Call about ID card', every: 1, unit: 'week', startDate: today, nextDate: later(7) });
    let all = await items();
    expect(all).toMatchObject([{ text: 'Call about ID card', assignedTo: ids.wife, repeatId: r.id, done: false }]);
    expect((await app.inject({ url: '/api/todo/lists', headers: p })).json().lists[0].repeatCount).toBe(1);
    expect(await repeats(w)).toHaveLength(1);

    // Nothing more until next week, and not then either while the item is still open.
    expect(await srv.addDueRepeats(later(3))).toEqual([]);
    expect(await srv.addDueRepeats(later(7))).toEqual([]);
    expect(await items()).toHaveLength(1);
    // Done this week: the week after adds it again.
    await app.inject({ method: 'PATCH', url: `/api/todo/items/${all[0].id}`, headers: p, payload: { done: true } });
    expect(await srv.addDueRepeats(later(10))).toEqual([]);
    expect(await srv.addDueRepeats(later(14))).toHaveLength(1);
    all = await items();
    expect(all.map((i: any) => [i.text, i.done])).toEqual([['Call about ID card', false], ['Call about ID card', true]]);
    // Deleting the item leaves the rule.
    await app.inject({ method: 'DELETE', url: `/api/todo/items/${all[0].id}`, headers: p });
    expect(await srv.addDueRepeats(later(21))).toHaveLength(1);
    expect(await srv.addDueRepeats(later(21))).toEqual([]); // once per occurrence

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
    expect(await sql.get('SELECT COUNT(*) AS n FROM todo_repeats')).toEqual({ n: 0 });
  });

  it('repeating items can count from when the last one was done', async () => {
    const p = await asPeter();
    const list = (await create(p, { title: 'House', shared: true })).json().list;
    const items = async () => (await app.inject({ url: `/api/todo/lists/${list.id}/items`, headers: p })).json().items;
    const openItem = async () => (await items()).find((i: any) => !i.done);
    const repeat = async () => (await app.inject({ url: `/api/todo/lists/${list.id}/repeats`, headers: p })).json().repeats[0];
    const today = localDate(Date.now(), TZ);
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
      expect(await srv.addDueRepeats(later(14))).toEqual([]);
      expect(await srv.addDueRepeats(later(17))).toHaveLength(1);
      expect(await srv.addDueRepeats(later(17))).toEqual([]);
      // Deleting the open item counts as done too; clearing done items doesn't.
      at(later(20));
      await app.inject({ method: 'DELETE', url: `/api/todo/items/${(await openItem()).id}`, headers: p });
      at(later(22));
      await app.inject({ method: 'POST', url: `/api/todo/lists/${list.id}/clear-done`, headers: p });
      expect((await repeat()).nextDate).toBe(later(27));
      expect(await srv.addDueRepeats(later(26))).toEqual([]);
      expect(await srv.addDueRepeats(later(27))).toHaveLength(1);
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
    const { ws, events } = await connect('wife');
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
    expect((await srv.deletionPlan(ids.peter)).removedLists.map((l) => l.name)).toEqual(['Mine']);
    await srv.deleteUser(ids.peter);
    expect(await sql.all('SELECT title FROM todo_lists')).toEqual([{ title: 'Ours' }]);
  });
});

describe('shopping', () => {
  const asPeter = () => login('peter');
  const add = (headers: object, payload: object) => app.inject({ method: 'POST', url: '/api/shopping/items', headers, payload });
  const patch = (headers: object, id: number, payload: object) =>
    app.inject({ method: 'PATCH', url: `/api/shopping/items/${id}`, headers, payload });
  const list = async (headers: object) => (await app.inject({ url: '/api/shopping/items', headers })).json().items;

  it('is one list shared by every person, and not for bots', async () => {
    const p = await asPeter();
    const w = await login('wife');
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
    const token = await srv.createApiToken(ids.bot, null);
    expect((await app.inject({ url: '/api/shopping/items', headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(403);
  });

  it('keeps a manual order that everyone shares', async () => {
    const p = await asPeter();
    const w = await login('wife');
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
    const w = await login('wife');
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
    const p = await login('peter');
    const res = await app.inject({
      method: 'POST',
      url: '/api/family/members',
      headers: p,
      payload: { name: 'Ada', relationship: 'child', birthDate: '2025-03-01' },
    });
    expect(res.statusCode).toBe(201);
    return { p, child: res.json().member };
  }

  it('says for the home screen widget who is asleep or awake, and since when', async () => {
    const { p, child } = await setup();
    const status = async () => (await app.inject({ url: '/api/sleep/status', headers: p })).json().children;
    expect(await status()).toEqual([{ id: child.id, name: 'Ada', asleep: false, since: null }]);
    const t = Date.now();
    const log = (startAt: number, endAt: number | null) =>
      app.inject({ method: 'POST', url: `/api/sleep/children/${child.id}/sleeps`, headers: p, payload: { startAt, endAt } });
    await log(t - 3 * H, t - 2 * H);
    await log(t - 8 * H, t - 7 * H);
    expect(await status()).toMatchObject([{ asleep: false, since: t - 2 * H }]);
    await log(t - H, null);
    expect(await status()).toMatchObject([{ asleep: true, since: t - H }]);
    expect((await app.inject({ url: '/api/sleep/status' })).statusCode).toBe(401);
  });

  it('shows every child to every person, but not to bots', async () => {
    const { child } = await setup();
    expect(child).toMatchObject({ name: 'Ada', birthDate: '2025-03-01' });
    const w = await login('wife');
    expect((await app.inject({ url: '/api/sleep/children', headers: w })).json().children).toHaveLength(1);
    const token = await srv.createApiToken(ids.bot, null);
    expect((await app.inject({ url: '/api/sleep/children', headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(403);
    const bad = await app.inject({ method: 'POST', url: '/api/family/members', headers: w, payload: { name: 'X', relationship: 'child', birthDate: '1st May' } });
    expect(bad.statusCode).toBe(400);
    expect((await app.inject({ url: '/api/sleep/children/999/sleeps', headers: w })).statusCode).toBe(404);
  });

  it('marks resettlings in a sleep, and turns a wake-up into one', async () => {
    const { p, child } = await setup();
    const t = Date.now();
    const M = 60_000;
    const call = (method: string, url: string, payload?: object) => app.inject({ method, url: `/api/sleep/${url}`, headers: p, payload } as any);
    const nap = (await call('POST', `children/${child.id}/sleeps`, { startAt: t - 60 * M, endAt: null })).json().sleep;
    expect(nap.resettles).toEqual([]);

    const one = await call('POST', `sleeps/${nap.id}/resettles`, { at: t - 30 * M });
    expect(one.statusCode).toBe(201);
    expect(one.json().sleep).toMatchObject({ endAt: null, resettles: [{ at: t - 30 * M }] });
    const id = one.json().sleep.resettles[0].id;
    for (const at of [t - 90 * M, t + 5 * M, undefined]) expect((await call('POST', `sleeps/${nap.id}/resettles`, { at })).statusCode).toBe(400);
    expect((await call('PATCH', `resettles/${id}`, { at: t - 90 * M })).statusCode).toBe(400);
    expect((await call('PATCH', `resettles/${id}`, { at: t - 25 * M })).json().sleep.resettles).toEqual([{ id, at: t - 25 * M }]);
    // The sleep can't be changed to end before it.
    expect((await call('PATCH', `sleeps/${nap.id}`, { endAt: t - 40 * M })).statusCode).toBe(400);

    // Not awake yet; then woke up, and resettled after all.
    expect((await call('POST', `sleeps/${nap.id}/resettled`)).statusCode).toBe(409);
    await call('PATCH', `sleeps/${nap.id}`, { endAt: t - 10 * M });
    const on = (await call('POST', `sleeps/${nap.id}/resettled`)).json().sleep;
    expect(on).toMatchObject({ id: nap.id, startAt: t - 60 * M, endAt: null, resettles: [{ at: t - 25 * M }, { at: t - 10 * M }] });
    const list = (await call('GET', `children/${child.id}/sleeps`)).json().sleeps;
    expect(list).toEqual([on]);

    expect((await call('DELETE', `resettles/${id}`)).json().sleep.resettles).toHaveLength(1);
    expect((await call('DELETE', `resettles/${id}`)).statusCode).toBe(404);

    // Not once there is a later sleep.
    await call('PATCH', `sleeps/${nap.id}`, { endAt: t - 9 * M });
    await call('POST', `children/${child.id}/sleeps`, { startAt: t - 5 * M, endAt: t - 2 * M });
    expect((await call('POST', `sleeps/${nap.id}/resettled`)).statusCode).toBe(409);

    await call('DELETE', `sleeps/${nap.id}`);
    expect(await sql.get('SELECT COUNT(*) AS n FROM resettles')).toEqual({ n: 0 });
  });

  it("logs the youngest child's wake-up from the camera player", async () => {
    const { p, child: ada } = await setup();
    const add = async (name: string, birthDate: string | null) =>
      (await app.inject({ method: 'POST', url: '/api/family/members', headers: p, payload: { name, relationship: 'child', birthDate } })).json().member;
    const baby = await add('Bo', '2026-05-01');
    await add('Cy', null);
    const poll = async () => (await app.inject({ url: `/api/sleep/cries?since=0&child=${ada.id}`, headers: p })).json().wakeUp;
    const sleep = async (c: { id: number }) =>
      (await app.inject({ method: 'POST', url: `/api/sleep/children/${c.id}/sleeps`, headers: p, payload: { startAt: Date.now() - 60_000 } })).json().sleep;
    await sleep(ada);
    expect(await poll()).toBe(null);
    const nap = await sleep(baby);
    expect(await poll()).toEqual({ sleepId: nap.id, label: 'Bo woke up' });
    const wake = async () => (await app.inject({ method: 'POST', url: `/api/sleep/sleeps/${nap.id}/woke-up`, headers: p })).json().sleep.endAt;
    const endAt = await wake();
    expect(Math.abs(endAt - Date.now())).toBeLessThan(5000);
    // A second tap (or the other parent's) doesn't move it.
    expect(await wake()).toBe(endAt);
    expect(await poll()).toBe(null);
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
    const w = await login('wife');
    const woke = await app.inject({ method: 'PATCH', url: `/api/sleep/sleeps/${night.id}`, headers: w, payload: { endAt: t } });
    expect(woke.json().sleep).toMatchObject({ startAt: t - 60_000, endAt: t });

    const list = (await app.inject({ url: `${url}?from=${t - 6 * H}&to=${t + H}`, headers: p })).json().sleeps;
    expect(list.map((x: any) => x.note)).toEqual(['pram', '']);
    // Ranges include sleeps that only partly overlap them.
    expect((await app.inject({ url: `${url}?from=${t - 4.5 * H}&to=${t - 4.2 * H}`, headers: p })).json().sleeps).toHaveLength(1);

    await app.inject({ method: 'DELETE', url: `/api/sleep/sleeps/${night.id}`, headers: p });
    expect((await app.inject({ url, headers: p })).json().sleeps).toHaveLength(1);

    await app.inject({ method: 'DELETE', url: `/api/family/members/${child.id}`, headers: p });
    expect(await sql.get('SELECT COUNT(*) AS n FROM sleeps')).toEqual({ n: 0 });
  });

  it('shares the two camera addresses and the Tapo password hash between people, but not with bots', async () => {
    const p = await login('peter');
    const w = await login('wife');
    const get = async (h: object) => (await app.inject({ url: '/api/devices/cameras', headers: h })).json();
    expect(await get(w)).toEqual({
      cameras: [
        { slot: 1, name: 'Camera 1', host: '' },
        { slot: 2, name: 'Camera 2', host: '' },
      ],
      tapoHash: null,
    });
    const put = (slot: number, payload: object) => app.inject({ method: 'PUT', url: `/api/devices/cameras/${slot}`, headers: p, payload });
    expect((await put(2, { name: ' Ada ', host: ' 192.168.1.20 ' })).statusCode).toBe(200);
    expect((await get(w)).cameras[1]).toEqual({ slot: 2, name: 'Ada', host: '192.168.1.20' });
    // Only a host: nothing that could add a user, port or path to the camera's address.
    for (const host of ['rtsp://u:pw@192.168.1.20', '192.168.1.20:554', 'a@b', 'x/y', '-x']) expect((await put(2, { name: 'Ada', host })).statusCode).toBe(400);
    expect((await put(2, { name: '', host: '' })).statusCode).toBe(400);
    expect((await put(3, { name: 'X', host: '' })).statusCode).toBe(404);
    expect((await put(2, { name: 'Ada', host: '' })).json().cameras[1]).toEqual({ slot: 2, name: 'Ada', host: '' });

    const hash = 'ab'.repeat(32);
    const tapo = (payload: object) => app.inject({ method: 'PUT', url: '/api/devices/tapo', headers: p, payload });
    expect((await tapo({ hash: 'secret' })).statusCode).toBe(400);
    expect((await tapo({ hash })).json().tapoHash).toBe(hash.toUpperCase());
    expect((await get(w)).tapoHash).toBe(hash.toUpperCase());
    expect((await tapo({ hash: '' })).json().tapoHash).toBe(null);

    const bot = { authorization: `Bearer ${await srv.createApiToken(ids.bot, null)}` };
    expect((await app.inject({ url: '/api/devices/cameras', headers: bot })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PUT', url: '/api/devices/tapo', headers: bot, payload: { hash } })).statusCode).toBe(403);
    // Sleep pages from before the move still read them.
    expect((await app.inject({ url: '/api/sleep/cameras', headers: w })).json().cameras[1].name).toBe('Ada');
  });

  it('keeps only the host of the old RTSP camera addresses', async () => {
    // The migration's SQL, and the code for old backups.
    const expr = MIGRATIONS.join('').match(/SET host = (.*) WHERE url != ''/)![1];
    const host = async (url: string) => ((await sql.get(`SELECT ${expr} AS h FROM (SELECT ? AS url)`, url)) as { h: string }).h;
    for (const [url, want] of [
      ['rtsp://cam:pw@192.168.0.127:554/stream2', '192.168.0.127'],
      ['rtsp://cam:pw@192.168.0.172/stream1', '192.168.0.172'],
      ['rtsp://192.168.0.5:554/stream1', '192.168.0.5'],
      ['rtsp://cam:pw@camera.local', 'camera.local'],
    ]) {
      expect(await host(url)).toBe(want);
      expect(hostOfRtsp(url)).toBe(want);
    }
    expect(hostOfRtsp('rtsp://cam:p%40ss@192.168.0.127:554/stream2')).toBe('192.168.0.127');
  });

  it('tells the other parent live when something changes', async () => {
    const { p, child } = await setup();
    const { ws, events } = await connect('wife');
    await app.inject({ method: 'POST', url: `/api/sleep/children/${child.id}/sleeps`, headers: p, payload: { startAt: Date.now() } });
    await expect.poll(() => events.find((e) => e.type === 'sleep.changed')).toEqual({ type: 'sleep.changed', childId: child.id });
    ws.close();
  });
});

describe('cries', () => {
  async function setup() {
    const p = await login('peter');
    await app.inject({ method: 'PUT', url: '/api/devices/cameras/1', headers: p, payload: { name: 'Room', host: '' } });
    await app.inject({ method: 'PUT', url: '/api/devices/cameras/2', headers: p, payload: { name: "Ada's room", host: '' } });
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
    await sql.run('UPDATE cries SET at = at - 10 WHERE id = ?', first.json().cry.id);
    expect((await list(`?since=${since - 5}`)).json().cries.map((c: any) => c.cameraSlot)).toEqual([1, null]);
    expect((await list('?since=x')).statusCode).toBe(400);

    expect((await app.inject({ method: 'DELETE', url: `/api/sleep/cries/${first.json().cry.id}`, headers: p })).statusCode).toBe(200);
    expect((await list()).json().cries).toHaveLength(2);
    expect((await app.inject({ method: 'DELETE', url: '/api/sleep/cries/999', headers: p })).statusCode).toBe(404);
  });

  it("tells the camera player since when the chosen child is asleep", async () => {
    const p = await login('peter');
    const child = (await app.inject({ method: 'POST', url: '/api/family/members', headers: p, payload: { name: 'Ada', relationship: 'child' } })).json().member;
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
    const bot = { authorization: `Bearer ${await srv.createApiToken(ids.bot, null)}` };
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
    await srv.setDisabled(ids.peter, true);
    expect((await report({}, { authorization: `Bearer ${third}` })).statusCode).toBe(401);
  });
});

describe('AI assistants (OAuth + MCP)', () => {
  const ORIGIN = 'https://family.test';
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
  async function connect(who: Who = 'peter') {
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
    const { cookie } = await login(who);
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
  async function tokensFor(who: Who = 'peter') {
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
    const { cookie } = await login('peter');
    const base = { response_type: 'code', client_id: clientId, code_challenge: 'abc', code_challenge_method: 'S256' };
    // Unknown redirect: shown as a page, never redirected to.
    const bad = await app.inject({ url: `/oauth/authorize?${form({ ...base, redirect_uri: 'https://claude.ai/other' })}`, headers: { cookie } });
    expect(bad.statusCode).toBe(400);
    // No PKCE: sent back to the client with an error.
    const noPkce = await app.inject({ url: `/oauth/authorize?${form({ ...base, code_challenge_method: 'plain', redirect_uri: CALLBACK })}`, headers: { cookie } });
    expect(new URL(noPkce.headers.location as string).searchParams.get('error')).toBe('invalid_request');
    // Signed out: off to the sign-in page, which comes back here.
    const signedOut = await app.inject({ url: `/oauth/authorize?${form({ ...base, redirect_uri: CALLBACK })}` });
    expect(signedOut.headers.location).toMatch(/^\/login\?next=%2Foauth%2Fauthorize%3F/);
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
    const other = await login('wife');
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
    // The cameras come with the Tapo password hash: not for AI assistants.
    expect((await app.inject({ url: '/api/devices/cameras', headers: { authorization: `Bearer ${t.access_token}` } })).statusCode).toBe(403);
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
    await srv.setDisabled(ids.peter, true);
    expect((await app.inject({ url: '/api/me', headers: { authorization: `Bearer ${t2.access_token}` } })).statusCode).toBe(401);
  });

  it('runs to-do, sleep and messages tools as the connected person', async () => {
    const { access_token: peter } = await tokensFor();
    const { access_token: wife } = await tokensFor('wife');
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
    const row = (await sql.get("SELECT created_by FROM todo_items WHERE text = 'Eggs'")) as any;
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
    await sql.run("INSERT INTO family_members (name, relationship, created_at) VALUES ('Ada', 'child', 0)");
    const asleep = await call(peter, 'log_fell_asleep', { minutes_ago: 30 });
    expect(asleep).toMatchObject({ child: 'Ada', state: 'asleep', for: '30m' });
    expect((await call(peter, 'log_fell_asleep', {})).error).toMatch(/Already asleep/);
    expect(await call(wife, 'log_woke_up', { minutes_ago: 5 })).toMatchObject({ state: 'awake', for: '5m' });
    const log = await call(peter, 'list_sleeps', {});
    expect(log.days[0].sleeps).toEqual([expect.objectContaining({ duration: '25m' })]);
    // Resettled: the wake-up becomes a mark, and the sleep goes on.
    expect(await call(peter, 'log_resettled', {})).toMatchObject({ state: 'asleep', for: '30m' });
    await call(peter, 'log_resettled', { minutes_ago: 2 });
    expect((await call(peter, 'list_sleeps', {})).days[0].sleeps[0].resettled).toHaveLength(2);
    await sql.run("INSERT INTO cameras (slot, name, host, updated_at) VALUES (1, 'Nursery', '10.0.0.9', 0)");
    await sql.run("INSERT INTO tapo_account (id, password_sha256, updated_at) VALUES (1, 'SECRET', 0)");
    await sql.run('INSERT INTO cries (at, camera_slot, created_at) VALUES (?, 1, 0), (?, NULL, 0)', Date.now() - 60_000, Date.now());
    const cries = await call(wife, 'list_cries', {});
    expect(cries).toMatchObject({ count: 2, cries: [{ camera: 'Nursery' }, { camera: 'unknown' }] });
    expect(JSON.stringify(cries)).not.toMatch(/SECRET|10\.0\.0\.9/);

    // Messages: find the chat by the other person's name.
    const sent = await call(peter, 'send_message', { chat: 'Wife', text: 'Running late' });
    expect(sent.sent.text).toBe('Running late');
    const read = await call(wife, 'read_messages', { chat: 'peter' });
    expect(read.messages.at(-1)).toMatchObject({ from: 'Peter', text: 'Running late' });
    expect((await call(wife, 'list_chats')).chats[0]).toMatchObject({ name: 'Peter', unread: 1 });
  });

  it('lists sleeps and cries for any range of past days', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(fromLocal(2027, 4, 10, 18, 50, 0, TZ));
      const { access_token: peter } = await tokensFor();
      await sql.run("INSERT INTO family_members (id, name, relationship, created_at) VALUES (50, 'Ada', 'child', 0)");
      const sleep = (from: number, to: number) =>
        sql.run('INSERT INTO sleeps (child_id, start_at, end_at, created_at) VALUES (50, ?, ?, 0)', from, to);
      // The clocks go forward in the night to 28 March.
      await sleep(fromLocal(2027, 3, 27, 18, 30, 0, TZ), fromLocal(2027, 3, 27, 18, 50, 0, TZ));
      await sleep(fromLocal(2027, 3, 27, 20, 0, 0, TZ), fromLocal(2027, 3, 28, 7, 0, 0, TZ));
      await sleep(fromLocal(2027, 3, 28, 19, 30, 0, TZ), fromLocal(2027, 3, 29, 6, 0, 0, TZ));
      for (const h of [18, 20]) await sql.run('INSERT INTO cries (at, created_at) VALUES (?, 0)', fromLocal(2027, 3, 27, h, 0, 0, TZ));

      const one = await call(peter, 'list_sleeps', { from: '2027-03-28', to: '2027-03-28' });
      expect(one.days).toHaveLength(1);
      expect(one.days[0]).toMatchObject({ from: '2027-03-27 19:00', to: '2027-03-28 19:00', night: '10h 00m' });
      expect(one.days[0].sleeps.map((s: any) => s.fellAsleep)).toEqual(['2027-03-27 20:00']);
      const three = await call(peter, 'list_sleeps', { from: '2027-03-27', to: '2027-03-29' });
      expect(three.days.map((d: any) => [d.to, d.sleeps.length])).toEqual([
        ['2027-03-29 19:00', 1],
        ['2027-03-28 19:00', 1],
        ['2027-03-27 19:00', 1],
      ]);
      const cries = await call(peter, 'list_cries', { from: '2027-03-28', to: '2027-03-28' });
      expect(cries).toMatchObject({ from: '2027-03-27 19:00', to: '2027-03-28 19:00', cries: [{ at: '2027-03-27 20:00' }] });

      // The last 3 days by default; the future is left out. From 7 pm on it's already the next day.
      const ends = async (args: object) => (await call(peter, 'list_sleeps', args)).days.map((d: any) => d.to.slice(0, 10));
      expect(await ends({})).toEqual(['2027-04-10', '2027-04-09', '2027-04-08']);
      expect(await ends({ from: '2027-04-09', to: '2027-12-31' })).toEqual(['2027-04-10', '2027-04-09']);
      vi.setSystemTime(fromLocal(2027, 4, 10, 19, 10, 0, TZ));
      expect(await ends({ from: '2027-04-10' })).toEqual(['2027-04-11', '2027-04-10']);

      const error = async (args: object) => (await call(peter, 'list_cries', args)).error;
      expect(await error({ from: '2027-05-01' })).toMatch(/future/);
      expect(await error({ from: '2027-03-02', to: '2027-03-01' })).toMatch(/after/);
      expect(await error({ from: '2027-02-31' })).toMatch(/Can't read the date/);
      expect(await error({ from: '2027-01-01', to: '2027-03-04' })).toMatch(/63 days; at most 62/);
      expect(await ends({ from: '2027-01-01', to: '2027-03-03' })).toHaveLength(62);
    } finally {
      vi.useRealTimers();
    }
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
    expect(await sql.get('SELECT COUNT(*) AS n FROM recipe_versions')).toEqual({ n: 1 });

    const shop = await call(peter, 'add_recipe_to_shopping_list', { recipe: 'pancakes', servings: 4, skip: ['eggs'] });
    expect(shop.added).toEqual([{ text: 'plain flour', quantity: '240 g', alreadyOnList: false }]);

    const { result } = await mcp(peter, 'tools/list');
    expect(result.tools.map((t: any) => t.name)).not.toContain('delete_recipe');
    const del = await app.inject({ method: 'DELETE', url: `/api/recipes/${saved.saved.id}`, headers: { authorization: `Bearer ${peter}` } });
    expect(del.statusCode).toBe(403);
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
    const p = await login('peter');
    const w = await login('wife');
    const res = await app.inject({ method: 'POST', url: '/api/recipes', headers: p, payload: recipe });
    expect(res.statusCode).toBe(201);
    const r = res.json().recipe;
    expect(r).toMatchObject({ addedBy: ids.peter, tags: ['soup', 'vegan'], image: null });
    expect(r.ingredients[1]).toEqual({ key: 'onion', name: 'Onion', amount: 1, unit: '', note: '', scalable: true, group: '' });
    expect(r.steps[0]).toEqual({ text: 'Fry the {{onion}}.', durationMin: null, passive: false });
    expect(res.json().warnings).toEqual([]);

    const bot = await app.inject({ url: '/api/recipes', headers: { authorization: `Bearer ${await srv.createApiToken(ids.bot, null)}` } });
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

  it('refuses picture links into the server’s own network', async () => {
    await expect(downloadImage('http://127.0.0.1/x.png')).rejects.toThrow(/public internet/);
    await expect(downloadImage('http://[::1]/x.png')).rejects.toThrow(/public internet/);
    await expect(downloadImage('file:///etc/passwd')).rejects.toThrow(/https/);
  });

  it('puts ingredients on the shopping list at the chosen servings', async () => {
    const p = await login('peter');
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
  async function fakeAgent(token: string, scripts: string[]) {
    const { ws, events: got, closed } = await openSocket('/api/buttons/agent');
    ws.send(JSON.stringify({ type: 'hello', token, scripts }));
    return { ws, got, closed, send: (m: object) => ws.send(JSON.stringify(m)) };
  }

  async function setup() {
    const p = await login('peter');
    const w = await login('wife');
    const made = await app.inject({ method: 'POST', url: '/api/buttons/machines', headers: p, payload: { name: 'Laptop' } });
    expect(made.statusCode).toBe(201);
    const { machine, token } = made.json();
    expect(token).toMatch(/^pmb_/);
    expect(machine).toMatchObject({ name: 'Laptop', online: false, lastSeenAt: null, scripts: [] });
    const list = (h: object) => app.inject({ url: '/api/buttons', headers: h }).then((r) => r.json());
    return { p, w, machine, token, list };
  }

  it('runs a script on the computer when its button is pressed, and only the owner sees it until shared', async () => {
    const { p, w, machine, token, list } = await setup();
    const agent = await fakeAgent(token, ['backup.sh', 'lights off.py', '../evil']);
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
    const s = await login('stranger');
    expect((await list(s)).buttons).toHaveLength(1); // shared with every person
    const bot = { authorization: `Bearer ${await srv.createApiToken(ids.bot, 'test')}` };
    expect((await app.inject({ url: '/api/buttons', headers: bot })).statusCode).toBe(403);
    await sql.run(`INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES ('c1', 'Claude', '[]', 0)`);
    const grant = Number((await sql.run(`INSERT INTO oauth_grants (client_id, user_id, created_at, last_used_at) VALUES ('c1', ?, 0, 0)`, ids.peter)).lastInsertRowid);
    const ai = { authorization: `Bearer ${(await srv.issueOAuthTokens(grant)).access}` };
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
    const { p, machine, token, list } = await setup();
    const bad = await fakeAgent('pmb_nope', []);
    expect(await bad.closed).toBe(4401);

    const agent = await fakeAgent(token, ['a.sh']);
    await expect.poll(() => agent.got.some((m) => m.type === 'welcome')).toBe(true);
    // A run for another computer's run id is ignored.
    agent.send({ type: 'done', runId: 999, exitCode: 0, output: '' });

    const fresh = await app.inject({ method: 'POST', url: `/api/buttons/machines/${machine.id}/token`, headers: p });
    expect(fresh.statusCode).toBe(201);
    expect(await agent.closed).toBe(4401);
    expect((await fakeAgent(token, []).then((a) => a.closed))).toBe(4401);

    const again = await fakeAgent(fresh.json().token, ['a.sh']);
    await expect.poll(() => again.got.some((m) => m.type === 'welcome')).toBe(true);
    // Someone else can't remove it.
    const w = await login('wife');
    expect((await app.inject({ method: 'DELETE', url: `/api/buttons/machines/${machine.id}`, headers: w })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `/api/buttons/machines/${machine.id}`, headers: p })).statusCode).toBe(200);
    expect(await again.closed).toBe(4401);
    expect((await list(p)).machines).toEqual([]);
  });
});
