import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fromLocal } from '../../server/src/localTime.js';
import { MIGRATIONS } from '../src/schema.js';
import { app, connect, ids, login, sql, srv, TZ } from './harness.js';

// The Family app's Meals: recorded by assistants, one row per person, added up when asked for.

let rpcId = 0;
let ai: string;
async function rpc(method: string, params: object = {}) {
  const res = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { authorization: `Bearer ${ai}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    payload: { jsonrpc: '2.0', id: ++rpcId, method, params },
  });
  return res.json().result;
}
async function call(name: string, args: object = {}) {
  const result = await rpc('tools/call', { name, arguments: args });
  const text = result.content[0].text;
  return result.isError ? { error: text } : JSON.parse(text);
}

const item = (name: string, calories: number, more: object = {}) => ({ name, calories, protein: 10, fat: 5, carbs: 20, sugar: 2, fiber: 3, ...more });
async function connectAssistant() {
  const grant = Number((await sql.run(`INSERT INTO oauth_grants (client_id, user_id, created_at, last_used_at) VALUES ('c1', ?, 0, 0)`, ids.peter)).lastInsertRowid);
  ai = (await srv.issueOAuthTokens(grant)).access;
}
let p: { cookie: string };
let who: Record<string, number>;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(fromLocal(2027, 1, 10, 20, 0, 0, TZ));
  p = await login('peter');
  who = {};
  for (const [name, relationship, birthDate, userId] of [
    ['Peter', 'parent', null, ids.peter],
    ['Anna', 'parent', null, ids.wife],
    ['Toddler', 'child', '2024-02-18', null],
    ['Baby', 'child', '2026-05-11', null],
    ['Grandpa', 'grandparent', null, null],
  ] as const)
    who[name] = (await app.inject({ method: 'POST', url: '/api/family/members', headers: p, payload: { name, relationship, birthDate, userId } })).json().member.id;
  await sql.run(`INSERT OR IGNORE INTO oauth_clients (id, name, redirect_uris, created_at) VALUES ('c1', 'Claude', '[]', 0)`);
  await connectAssistant();
});
afterEach(() => void vi.useRealTimers());

const add = (people: string[], more: object = {}) =>
  call('add_meals', { meals: [{ people, meal: 'dinner', time: 'unknown', description: 'Curry with rice', items: [item('Curry', 400.04, { amount: '300 g' }), item('Rice', 200)], ...more }] });
const eaters = (meal: any) => meal.eaten_by.map((e: any) => e.person).sort();

describe('meals', () => {
  it('has tools with schemas every assistant accepts', async () => {
    const { tools } = await rpc('tools/list');
    const mine = tools.filter((t: any) => /meal|dish/.test(t.name));
    expect(mine.map((t: any) => t.name)).toEqual([
      'list_meals', 'add_meals', 'update_meals', 'delete_meals', 'meal_statistics',
      'list_dishes', 'get_dish', 'add_dish', 'update_dish', 'delete_dish',
    ]);
    for (const t of mine) {
      expect(t.description.length, t.name).toBeLessThanOrEqual(1024);
      expect(JSON.stringify(t.inputSchema), t.name).not.toMatch(/anyOf|"null"|\$ref/);
    }
  });

  it('records a meal for everyone, without the baby, and shows it as one', async () => {
    const { ws, events } = await connect('wife');
    const { saved, day_totals } = await add(['everyone']);
    await expect.poll(() => events.map((e) => e.type)).toContain('meals.changed');
    ws.close();
    expect(saved).toHaveLength(1);
    expect(eaters(saved[0])).toEqual(['Anna', 'Peter', 'Toddler']);
    expect(saved[0]).toMatchObject({ date: '2027-01-10', meal: 'dinner', items: [{ name: 'Curry', amount: '300 g', calories: 400 }, { name: 'Rice', amount: '' }] });
    expect(saved[0].total_each).toEqual({ calories: 600, protein: 20, fat: 10, carbs: 40, sugar: 4, fiber: 6 });
    expect(day_totals.map((t: any) => [t.person, t.calories]).sort()).toEqual([['Anna', 600], ['Peter', 600], ['Toddler', 600]]);

    // The baby by name; once a year old, part of everyone. Nobody outside the four; "me" is the one asking.
    expect(eaters((await add(['baby', 'me', 'Peter'], { meal: 'snack' })).saved[0])).toEqual(['Baby', 'Peter']);
    expect((await add(['Grandpa'])).error).toMatch(/No person whose meals are kept matches "Grandpa"/);
    vi.setSystemTime(fromLocal(2027, 5, 11, 12, 0, 0, TZ));
    await connectAssistant(); // the old token has expired by then
    expect(eaters((await add(['everyone'])).saved[0])).toEqual(['Anna', 'Baby', 'Peter', 'Toddler']);
    expect(eaters((await add(['everyone'], { date: '2027-05-10' })).saved[0])).toEqual(['Anna', 'Peter', 'Toddler']);
  });

  it('gives back everything in a range, in the order of the day', async () => {
    await add(['me'], { meal: 'late_snack' });
    await add(['me'], { meal: 'breakfast', description: 'Porridge' });
    await add(['me', 'anna'], { date: '2027-01-09' });
    await add(['me'], { date: '2027-01-01' });
    expect((await call('list_meals')).meals.map((m: any) => m.meal)).toEqual(['breakfast', 'late_snack']);
    const two = await call('list_meals', { from: '2027-01-09' });
    expect(two).toMatchObject({ from: '2027-01-09', to: '2027-01-10' });
    expect(two.meals.map((m: any) => [m.date, m.meal, m.eaten_by.length])).toEqual([['2027-01-09', 'dinner', 2], ['2027-01-10', 'breakfast', 1], ['2027-01-10', 'late_snack', 1]]);
    expect(two.day_totals.map((t: any) => [t.date, t.person, t.calories])).toContainEqual(['2027-01-10', 'Peter', 1200]);
    expect((await call('list_meals', { from: '2027-01-09', person: 'Anna' })).meals).toHaveLength(1);
    expect((await call('list_meals', { from: '2026-12-01' })).error).toMatch(/31 days/);
    expect((await call('list_meals', { from: '2027-01-11', to: '2027-01-10' })).error).toMatch(/from must not be after/);
    // For the app: whether there is more before.
    const list = async (q: string) => (await app.inject({ url: `/api/meals?${q}`, headers: p })).json();
    expect(await list('from=2027-01-02&to=2027-01-08')).toMatchObject({ today: '2027-01-10', earlier: true, meals: [] });
    expect((await list('from=2027-01-01&to=2027-01-08')).earlier).toBe(false);
  });

  it('keeps when they started eating, and goes by it', async () => {
    const { saved } = await add(['me', 'anna'], { time: '9:05', meal: 'breakfast' });
    expect(saved).toMatchObject([{ time: '09:05', description: 'Curry with rice' }]);
    expect(saved[0].after_midnight).toBeUndefined();
    await add(['me'], { time: '14:54', meal: 'lunch' });
    await add(['me'], { time: '12:00', meal: 'snack' });
    await add(['me']); // not known: where a dinner usually is
    const times = async (date: string) => (await call('list_meals', { from: date, to: date, person: 'me' })).meals.map((m: any) => m.time);
    expect(await times('2027-01-10')).toEqual(['09:05', '12:00', '14:54', 'unknown']);

    // One of them started later: an entry of its own. Other changes leave the time alone, and it can be taken away.
    const [peter, anna] = saved[0].eaten_by.map((e: any) => e.meal_id);
    expect((await call('update_meals', { meal_ids: [anna], time: '10:30' })).saved[0].time).toBe('10:30');
    expect((await call('update_meals', { meal_ids: [peter, anna], description: 'Curry' })).saved.map((m: any) => m.time)).toEqual(['09:05', '10:30']);
    expect((await call('update_meals', { meal_ids: [anna], time: 'unknown' })).saved[0].time).toBe('unknown');

    // After midnight is the night after the date, except for an early breakfast.
    await add(['me'], { date: '2027-01-09', time: '00:20', meal: 'late_snack' });
    await add(['me'], { date: '2027-01-09', time: '23:30', meal: 'late_snack' });
    await add(['me'], { date: '2027-01-09', time: '04:30', meal: 'breakfast' });
    expect(await times('2027-01-09')).toEqual(['04:30', '23:30', '00:20']);
    expect((await call('list_meals', { from: '2027-01-09', to: '2027-01-09' })).meals.map((m: any) => m.after_midnight)).toEqual([undefined, undefined, true]);
    expect((await add(['me'], { time: '00:20', meal: 'late_snack' })).error).toMatch(/goes on the date before/);

    // Not in the future, give or take some rounding; and only real times.
    expect((await add(['me'], { time: '20:15' })).saved[0].time).toBe('20:15');
    expect((await add(['me'], { time: '21:00' })).error).toMatch(/still to come/);
    expect((await call('update_meals', { meal_ids: [peter], time: '22:00' })).error).toMatch(/still to come/);
    for (const time of ['24:00', '9', '12:60', 'noon', '']) expect((await add(['me'], { time })).error, time).toMatch(/HH:MM/);
    expect((await call('add_meals', { meals: [{ people: ['me'], meal: 'lunch', description: 'Soup', items: [item('Soup', 1)] }] })).error).toMatch(/time/);
  });

  it('takes the time out of the descriptions from before', async () => {
    const updates = MIGRATIONS.find((m) => m.includes('ALTER TABLE meals ADD COLUMN time'))!.split(';').filter((q) => q.includes('UPDATE meals'));
    expect(updates).toHaveLength(4);
    const cases = [
      ['Eggs, then pihtije (3 eggs), at 9:00', 'Eggs, then pihtije (3 eggs)', '09:00'],
      ['Čorba, at 14:54', 'Čorba', '14:54'],
      ['Oats, at about 12:30', 'Oats', '12:30'],
      ['Oats, at about 7:05', 'Oats', '07:05'],
      ['Pizza, at 9:00, at home', 'Pizza, at 9:00, at home', null],
      ['Tea at the bakery', 'Tea at the bakery', null],
      ['Tea, at 29:00', 'Tea, at 29:00', null],
    ];
    for (const [d] of cases) await sql.run(`INSERT INTO meals (member_id, date, meal, description, items, created_at, updated_at) VALUES (?, '2026-12-31', 'lunch', ?, '[]', 0, 0)`, who.Peter, d);
    for (const q of updates) await sql.run(q);
    for (const [i, [, description, time]] of cases.entries()) expect(await sql.get('SELECT description, time FROM meals ORDER BY id LIMIT 1 OFFSET ?', i)).toEqual({ description, time });
  });

  it('changes any meal later: for all who had it, or one of them; all or nothing', async () => {
    const { saved } = await add(['me', 'anna', 'toddler'], { date: '2026-06-01' });
    const id = Object.fromEntries(saved[0].eaten_by.map((e: any) => [e.person, e.meal_id]));
    const all = Object.values(id);
    let r = await call('update_meals', { meal_ids: all, meal: 'lunch', remove_items: ['rice'], add_items: [item('Naan', 300)] });
    expect(r.saved).toHaveLength(1);
    expect(r.saved[0]).toMatchObject({ meal: 'lunch', date: '2026-06-01', items: [{ name: 'Curry' }, { name: 'Naan' }], total_each: { calories: 700 } });
    // Only the toddler's portion: it is an entry of its own from then on.
    await call('update_meals', { meal_ids: [id.Toddler], items: [item('Naan', 100)] });
    r = await call('list_meals', { from: '2026-06-01', to: '2026-06-01' });
    expect(r.meals.map((m: any) => [eaters(m), m.total_each.calories])).toEqual([[['Anna', 'Peter'], 700], [['Toddler'], 100]]);

    // The toddler has no curry: nothing changes for the others either.
    expect((await call('update_meals', { meal_ids: all, remove_items: ['curry'] })).error).toMatch(/No item matches "curry" in meal \d+. Its items: Naan/);
    expect((await call('list_meals', { from: '2026-06-01', to: '2026-06-01', person: 'me' })).meals[0].items).toHaveLength(2);
    expect((await call('update_meals', { meal_ids: [id.Toddler], remove_items: ['naan'] })).error).toMatch(/no items left/);
    expect((await call('update_meals', { meal_ids: [id.Toddler] })).error).toMatch(/Nothing to change/);
    expect((await call('update_meals', { meal_ids: all, person: 'baby' })).error).toMatch(/one meal at a time/);
    expect((await call('update_meals', { meal_ids: [99999], meal: 'lunch' })).error).toMatch(/No meal has the id 99999/);
    expect(eaters((await call('update_meals', { meal_ids: [id.Toddler], person: 'baby', date: '2027-01-02' })).saved[0])).toEqual(['Baby']);

    expect((await call('delete_meals', { meal_ids: [id.Peter, 99999] })).error).toMatch(/No meal/);
    expect(eaters((await call('delete_meals', { meal_ids: [id.Peter] })).deleted[0])).toEqual(['Peter']);
    expect(await sql.get('SELECT COUNT(*) AS n FROM meals')).toEqual({ n: 2 });
  });

  it('adds up statistics when asked, over the days with something recorded', async () => {
    await add(['me'], { date: '2027-01-05' });
    await add(['me'], { date: '2027-01-08', meal: 'lunch' });
    await add(['me'], { date: '2027-01-08', items: [item('Soup', 300)] });
    await add(['me']); // today, not over yet
    const { people } = await call('meal_statistics');
    expect(people).toHaveLength(1);
    expect(people[0]).toMatchObject({
      name: 'Peter',
      days_recorded: 2,
      average_per_day: { calories: 750, protein: 25 },
      by_meal: [{ meal: 'Lunch', days: 1, average: { calories: 600 } }, { meal: 'Dinner', days: 2, average: { calories: 450 } }],
    });
    expect(people[0].each_day.map((d: any) => [d.date, d.calories])).toEqual([['2027-01-05', 600], ['2027-01-08', 900], ['2027-01-10', 600]]);
    expect((await call('meal_statistics', { from: '2025-01-01' })).error).toMatch(/366/);
    // A meal added in the past counts at once.
    await add(['me'], { date: '2027-01-06', items: [item('Fasting soup', 0)] });
    expect((await call('meal_statistics', { person: 'me' })).people[0]).toMatchObject({ days_recorded: 3, average_per_day: { calories: 500 } });
  });

  it('keeps the parts of fat, carbs and fiber when they are known, and how sure the estimates are', async () => {
    const full = { saturated_fat: 2, soluble_fiber: 1, confidence: 0.9 }; // the other fiber follows from it
    const one = (await add(['me'], { meal: 'lunch', items: [item('Stew', 300, full), item('Water', 0, { protein: 0, fat: 0, carbs: 0, sugar: undefined, fiber: 0, confidence: 1 })] })).saved[0];
    expect(one.items[0]).toMatchObject({ saturated_fat: 2, soluble_fiber: 1, insoluble_fiber: 2, confidence: 0.9 });
    // No fat has no saturated fat, so nothing is missing. By calories, so the water doesn't count.
    expect(one.total_each).toEqual({ calories: 300, fat: 5, saturated_fat: 2, carbs: 20, sugar: 2, fiber: 3, soluble_fiber: 1, insoluble_fiber: 2, protein: 10, confidence: 0.9 });

    // Not known for one of them: the sum says so. Not known for any: left out.
    const two = (await add(['me'], { items: [item('Stew', 300, full), item('Bread', 100, { sugar: undefined, confidence: 0.5 })] })).saved[0];
    expect(two.total_each).toMatchObject({ saturated_fat: 2, sugar: 2, soluble_fiber: 1, confidence: 0.8, partial: ['saturated_fat', 'sugar', 'soluble_fiber', 'insoluble_fiber'] });
    const none = (await add(['me'], { date: '2027-01-09' })).saved[0].total_each;
    expect(none).not.toHaveProperty('saturated_fat');
    expect(none).not.toHaveProperty('confidence');
    expect(none).not.toHaveProperty('partial');

    // A dish passes on what isn't known about it, and averages count a part over the days it is known for.
    await call('add_dish', { name: 'Pie', portion: '1 piece', items: [item('Filling', 100, { saturated_fat: 3, confidence: 0.6 }), item('Crust', 100, { confidence: 0.6 })] });
    const pie = (await add(['me'], { date: '2027-01-08', items: undefined, dishes: [{ dish: 'Pie', portions: 0.5 }] })).saved[0];
    expect(pie.total_each).toMatchObject({ calories: 100, saturated_fat: 1.5, confidence: 0.6, partial: ['saturated_fat'] });
    const { average_per_day: avg } = (await call('meal_statistics', { from: '2027-01-08', to: '2027-01-09' })).people[0];
    expect(avg).toMatchObject({ calories: 350, saturated_fat: 1.5, confidence: 0.6, partial: ['saturated_fat'] });

    const wrong = async (more: object) => (await add(['me'], { items: [item('Stew', 300, more)] })).error;
    expect(await wrong({ saturated_fat: 6 })).toMatch(/saturated_fat \(6 g\) can't be more than fat \(5 g\)/);
    expect(await wrong({ soluble_fiber: 1, insoluble_fiber: 1 })).toMatch(/must add up to fiber \(3 g\)/);
    expect(await wrong({ confidence: 80 })).toMatch(/confidence/);
  });

  it('fills in estimates for foods recorded without them, never in place of one', async () => {
    const nutrition = async (estimates: object[]) =>
      app.inject({ method: 'POST', url: '/api/admin/nutrition', headers: { authorization: 'Bearer test-admin' }, payload: { estimates } });
    await add(['me', 'anna'], { items: [item('Curry', 400, { amount: '300 g', saturated_fat: 1 }), item('Rice', 200)] });
    await call('add_dish', { name: 'Rice bowl', portion: '1 bowl', items: [item('Rice', 200)] });
    expect((await nutrition([])).json()).toMatchObject({ changed: 0, lacking: [{ name: 'Curry' }, { name: 'Rice' }] });
    const rice = { name: 'Rice', amount: '', calories: 200, saturated_fat: 0.5, soluble_fiber: 1, confidence: 0.7 };
    // All or none.
    expect((await nutrition([rice, { name: 'Curry', amount: '300 g', calories: 400, soluble_fiber: 9 }])).statusCode).toBe(400);
    expect((await nutrition([])).json().lacking).toHaveLength(2);
    const done = (await nutrition([rice, { name: 'Curry', amount: '300 g', calories: 400, saturated_fat: 4, protein: 99 }, { name: 'Soup', amount: '', calories: 1 }])).json();
    expect(done).toMatchObject({ changed: 3, unused: [['Soup', '', 1]], lacking: [{ name: 'Curry', saturated_fat: 1 }] });
    const [meal] = (await call('list_meals')).meals;
    expect(meal.items).toMatchObject([{ name: 'Curry', saturated_fat: 1, protein: 10 }, { name: 'Rice', saturated_fat: 0.5, insoluble_fiber: 2, confidence: 0.7 }]);
    expect((await call('get_dish', { dish: 'Rice bowl' })).dish.versions[0].nutrition_per_portion).toMatchObject({ saturated_fat: 0.5, confidence: 0.7 });
  });

  it('checks what it is given, and saves all or none', async () => {
    const post = (meals: unknown, headers: object = p) => app.inject({ method: 'POST', url: '/api/meals', headers, payload: { meals } });
    const good = { memberIds: [who.Peter], meal: 'lunch', description: 'Soup', items: [item('Soup', 100)] };
    for (const bad of [
      { memberIds: [] }, { memberIds: [who.Grandpa] }, { memberIds: [999] }, { meal: 'brunch' }, { description: ' ' }, { items: [] }, { date: '2027-01-11' }, { date: '2027-02-30' },
      { items: [item('X', -1)] }, { items: [item('X', 1, { fiber: undefined })] }, { items: [item('X', 1, { protein: '5' })] }, { items: [item('', 1)] }, { items: ['soup'] },
    ])
      expect((await post([good, { ...good, ...bad }])).statusCode, JSON.stringify(bad)).toBe(400);
    expect(await sql.get('SELECT COUNT(*) AS n FROM meals')).toEqual({ n: 0 });
    expect((await post([good, good])).json().meals).toHaveLength(2);
    // Not for bots; and gone with the person.
    expect((await post([good], { authorization: `Bearer ${await srv.createApiToken(ids.bot, null)}` })).statusCode).toBe(403);
    await app.inject({ method: 'DELETE', url: `/api/family/members/${who.Peter}`, headers: p });
    expect(await sql.get('SELECT COUNT(*) AS n FROM meals')).toEqual({ n: 0 });
  });
});

describe('the catalog of dishes', () => {
  const lasagna = (more: object = {}) =>
    call('add_dish', { name: 'Lasagna', aliases: ['Lasagne'], portion: '1 plate (400 g)', items: [item('Pasta', 300, { amount: '120 g' }), item('Beef sauce', 450)], ...more });
  const had = (people: string[], dish: object, more: object = {}) =>
    call('add_meals', { meals: [{ people, meal: 'dinner', time: 'unknown', description: 'Lasagna', dishes: [{ dish: 'lasagna', ...dish }], ...more }] });
  const on = async (date: string) => (await call('list_meals', { from: date, to: date })).meals;

  it('is what meals point at, in portions, so that a correction counts for every meal, statistics too', async () => {
    const { saved } = await lasagna();
    expect(saved).toMatchObject({ name: 'Lasagna', versions: [{ version: 1, since: 'the start', nutrition_per_portion: { calories: 750, protein: 20 }, times_had: 0 }] });
    let r = await had(['me', 'anna'], { dish: 'lasagne', portions: 0.3333, amount: 'a third of a plate' }, { date: '2026-06-01', items: [item('Salad', 50)] });
    expect(r.saved).toHaveLength(1);
    expect(r.saved[0]).toMatchObject({
      dishes: [{ dish: 'Lasagna', version: 1, portions: 0.3333, amount: 'a third of a plate', calories: 250 }],
      items: [{ name: 'Salad' }],
      total_each: { calories: 300 },
    });
    r = await had(['toddler'], { portions: 0.5 }, { date: '2027-01-09' });
    expect(r.saved[0]).toMatchObject({ dishes: [{ amount: '0.5 × 1 plate (400 g)', calories: 375 }], items: [] });

    const { ws, events } = await connect('wife');
    r = await call('update_dish', { dish: 'Lasagna', new_version: false, name: 'Beef lasagna', add_items: [item('Cheese', 150)] });
    await expect.poll(() => events.map((e) => e.type)).toContain('meals.changed');
    ws.close();
    expect(r.saved.versions).toMatchObject([{ version: 1, nutrition_per_portion: { calories: 900 }, times_had: 2, last_had: '2027-01-09' }]);
    expect((await on('2026-06-01'))[0]).toMatchObject({ dishes: [{ dish: 'Beef lasagna', calories: 300 }], total_each: { calories: 350 } });
    expect((await call('meal_statistics', { person: 'toddler' })).people[0].average_per_day.calories).toBe(450);
    expect((await call('list_dishes')).dishes).toMatchObject([{ name: 'Beef lasagna', calories: 900, times_had: 2 }]);
  });

  it('has versions: old meals keep the one they had', async () => {
    await lasagna();
    await had(['me'], {}, { date: '2027-01-02' });
    await had(['me'], {}, { date: '2027-01-08' });
    // Made with lentils since the 5th: the one of the 8th was that already.
    const r = await call('update_dish', { dish: 'lasagna', new_version: true, since: '2027-01-05', what_changed: 'lentils', remove_items: ['beef'], add_items: [item('Lentil sauce', 200)] });
    expect(r).toMatchObject({ recorded_meals_moved_to_it: 1, saved: { versions: [{ version: 2, since: '2027-01-05', what_changed: 'lentils', nutrition_per_portion: { calories: 500 } }, { version: 1 }] } });
    expect((await on('2027-01-02'))[0]).toMatchObject({ dishes: [{ version: 1, calories: 750 }] });
    expect((await on('2027-01-08'))[0]).toMatchObject({ dishes: [{ version: 2, calories: 500 }] });
    // By date, unless said otherwise.
    expect((await had(['anna'], {})).saved[0].dishes[0].version).toBe(2);
    expect((await had(['anna'], { version: 1 })).saved[0].dishes[0].version).toBe(1);
    const old = (await had(['anna'], {}, { date: '2027-01-04' })).saved[0];
    expect(old.dishes[0].version).toBe(1);
    // Each version is corrected by itself, and without `since` recorded meals stay as they are.
    await call('update_dish', { dish: 'lasagna', new_version: false, version: 1, items: [item('Everything', 1000)] });
    expect((await call('update_dish', { dish: 'lasagna', new_version: true, portion: '1 big plate (500 g)' })).recorded_meals_moved_to_it).toBe(0);
    expect((await on('2027-01-08'))[0].dishes[0]).toMatchObject({ version: 2, calories: 500 });
    // A corrected amount keeps the meal's version, whatever is newest; so do other changes.
    await call('update_dish', { dish: 'lasagna', new_version: true, since: '2027-01-10', items: [item('New', 10)] });
    const id = old.eaten_by[0].meal_id;
    let u = await call('update_meals', { meal_ids: [id], remove_items: ['lasagna'], add_dishes: [{ dish: 'lasagna', portions: 2 }] });
    expect(u.saved[0].dishes).toMatchObject([{ version: 1, portions: 2, calories: 2000 }]);
    u = await call('update_meals', { meal_ids: [id], date: '2027-01-10', add_items: [item('Salad', 50)] });
    expect(u.saved[0]).toMatchObject({ dishes: [{ version: 1 }], items: [{ name: 'Salad' }], total_each: { calories: 2050 } });
    u = await call('update_meals', { meal_ids: [id], dishes: [{ dish: 'lasagna', version: 2 }] });
    expect(u.saved[0]).toMatchObject({ dishes: [{ version: 2, portions: 1 }], items: [] });
  });

  it('loses nothing that was eaten', async () => {
    await lasagna();
    await had(['me'], {}, { date: '2027-01-02' });
    await call('update_dish', { dish: 'lasagna', new_version: true, items: [item('Mistake', 1)] });
    expect((await call('delete_dish', { dish: 'lasagna', version: 1 })).error).toMatch(/is in meals/);
    expect((await call('delete_dish', { dish: 'lasagna', version: 2 })).saved.versions).toHaveLength(1);
    expect((await call('delete_dish', { dish: 'lasagna', version: 1 })).error).toMatch(/only version/);

    const { deleted } = await call('delete_dish', { dish: 'lasagna' });
    expect((await call('list_dishes')).dishes).toEqual([]);
    const [meal] = await on('2027-01-02');
    expect(meal.total_each.calories).toBe(750);
    expect((await call('get_dish', { dish: String(deleted.id) })).dish.removed).toBe(true);
    expect((await had(['me'], { dish: String(deleted.id) })).error).toMatch(/No dish in the catalog/);
    // The meal itself can still change; and the name is free again.
    expect((await call('update_meals', { meal_ids: [meal.eaten_by[0].meal_id], dishes: [{ dish: String(deleted.id), portions: 2 }] })).saved[0].total_each.calories).toBe(1500);
    const again = (await lasagna()).saved;
    expect(again.id).not.toBe(deleted.id);
    // Never eaten: really gone.
    await call('delete_dish', { dish: 'lasagna' });
    expect(await sql.get('SELECT (SELECT COUNT(*) FROM dishes) AS d, (SELECT COUNT(*) FROM dish_versions) AS v')).toEqual({ d: 1, v: 1 });
  });

  it('checks what it is given', async () => {
    await lasagna();
    expect((await lasagna({ name: 'LASAGNE', aliases: [] })).error).toMatch(/"LASAGNE" is already in the catalog: Lasagna/);
    expect((await call('add_dish', { name: 'Soup', aliases: ['soup'], portion: 'a bowl', items: [item('Soup', 100)] })).saved.name).toBe('Soup');
    expect((await call('update_dish', { dish: 'soup', new_version: false, name: 'lasagna' })).error).toMatch(/already in the catalog/);
    expect((await call('update_dish', { dish: 'soup', new_version: false })).error).toMatch(/Nothing to change/);
    expect((await call('update_dish', { dish: 'soup', new_version: true, name: 'Broth' })).error).toMatch(/something different/);
    expect((await call('update_dish', { dish: 'soup', new_version: true, portion: 'x', since: '2027-01-11' })).error).toMatch(/future/);
    expect((await call('update_dish', { dish: 'soup', new_version: false, remove_items: ['soup'] })).error).toMatch(/no items left/);
    expect((await had(['me'], { dish: 'pizza' })).error).toMatch(/No dish in the catalog matches "pizza". Options: Lasagna/);
    expect((await had(['me'], { version: 7 })).error).toMatch(/has no version 7/);
    expect((await call('add_meals', { meals: [{ people: ['me'], meal: 'lunch', time: '12:00', description: 'Nothing' }] })).error).toMatch(/items/);
    const post = (items: unknown) => app.inject({ method: 'POST', url: '/api/meals', headers: p, payload: { meals: [{ memberIds: [who.Peter], meal: 'lunch', description: 'X', items }] } });
    for (const bad of [{ dishId: 999 }, { dishId: '1' }, { dishId: 1, portions: 0 }, { dishId: 1, portions: '1' }, { dishId: 1, version: 1.5 }]) expect((await post([bad])).statusCode, JSON.stringify(bad)).toBe(400);
    expect(await sql.get('SELECT COUNT(*) AS n FROM meals')).toEqual({ n: 0 });
    expect((await app.inject({ url: '/api/dishes', headers: { authorization: `Bearer ${await srv.createApiToken(ids.bot, null)}` } })).statusCode).toBe(403);
  });
});
