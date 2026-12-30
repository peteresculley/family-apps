import { requirePerson } from './auth.js';
import { addDays, parseDate } from './daily.js';
import type { DB } from './db.js';
import { readBody, type App, type Services } from './http.js';
import { HttpError, now, personIds } from './store.js';
import { localDate, localParts, fromLocal } from '../../server/src/localTime.js';
import { addUp, isMealTime, MEAL_TIMES, mealTimeOrder, NUTRIENTS, tenth, type MealItem, type MealTime, type MealTotal } from '../../server/src/nutrition.js';

// The Family app's Meals: what each of us ate, with estimated nutrition per item. Meals are added and changed by AI assistants
// (mcp.ts); the app only shows them. A meal is one person's, on a local date: eaten together, it is one row each, so
// that each can be changed by itself. Only for the parents and our children. Any meal can be added, changed or deleted at any
// time, so totals are always added up when asked for (server/src/nutrition.ts).

const MAX_DESCRIPTION = 500;
const MAX_NAME = 120;
const MAX_AMOUNT = 60;
const MAX_ITEMS = 60;
/** Meals in one request, before they are multiplied by who had them. */
const MAX_MEALS = 50;
const MAX_CHANGED = 100;
/** The most days one request can ask for. */
export const MAX_MEAL_DAYS = 366;

export interface MealDTO {
  id: number;
  memberId: number;
  /** Local date (YYYY-MM-DD). */
  date: string;
  meal: MealTime;
  description: string;
  items: MealItem[];
  createdAt: number;
  updatedAt: number;
}

const toMeal = (r: any): MealDTO => ({
  id: r.id,
  memberId: r.member_id,
  date: r.date,
  meal: r.meal,
  description: r.description,
  items: JSON.parse(r.items),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/** By date, then in the order of the day. */
const mealsBetween = (db: DB, from: string, to: string, memberId: number | null) =>
  (db.prepare('SELECT * FROM meals WHERE date >= ? AND date <= ? AND (? IS NULL OR member_id = ?) ORDER BY date, id').all(from, to, memberId, memberId) as any[])
    .map(toMeal)
    .sort((a, b) => a.date.localeCompare(b.date) || mealTimeOrder(a.meal) - mealTimeOrder(b.meal) || a.id - b.id);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function parseText(v: unknown, what: string, max: number, required = true): string {
  const s = typeof v === 'string' ? v.trim() : '';
  if ((!s && required) || (v !== undefined && typeof v !== 'string')) throw new HttpError(400, `${what} is missing`);
  if (s.length > max) throw new HttpError(400, `${what} is too long (at most ${max} characters)`);
  return s;
}

function parseItems(v: unknown): MealItem[] {
  if (!Array.isArray(v) || !v.length) throw new HttpError(400, 'items must be a list with at least one item');
  if (v.length > MAX_ITEMS) throw new HttpError(400, `At most ${MAX_ITEMS} items in a meal`);
  return v.map((i) => {
    if (!isObject(i)) throw new HttpError(400, 'Each item must be an object');
    const name = parseText(i.name, "An item's name", MAX_NAME);
    const item = { name, amount: parseText(i.amount, `The amount of ${name}`, MAX_AMOUNT, false) } as MealItem;
    for (const { key } of NUTRIENTS) {
      const n = i[key];
      if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 20_000) throw new HttpError(400, `${name}: ${key} must be a number, 0 or more`);
      item[key] = tenth(n);
    }
    return item;
  });
}

function parseMealTime(v: unknown): MealTime {
  if (!isMealTime(v)) throw new HttpError(400, `meal must be one of ${MEAL_TIMES.map((m) => m.key).join(', ')}`);
  return v;
}

/** The items without those named (their whole name, or a part only one of them has). */
function without(items: MealItem[], names: unknown, meal: MealDTO): MealItem[] {
  if (!Array.isArray(names)) throw new HttpError(400, 'removeItems must be a list of names');
  let left = items;
  for (const name of names) {
    const q = parseText(name, "The item's name", MAX_NAME).toLowerCase();
    const exact = left.filter((i) => i.name.toLowerCase() === q);
    const found = exact.length ? exact : left.filter((i) => i.name.toLowerCase().includes(q));
    if (found.length !== 1)
      throw new HttpError(400, `${found.length ? 'More than one' : 'No'} item matches "${name}" in meal ${meal.id}. Its items: ${left.map((i) => i.name).join(', ')}`);
    left = left.filter((i) => i !== found[0]);
  }
  return left;
}

export function registerMealRoutes(app: App, s: Services) {
  const { db, hub, tz } = s;
  const person = requirePerson(s);
  const changed = () => hub.publish(personIds(db), { type: 'meals.changed' });
  const today = () => localDate(now(), tz);

  function parseMember(v: unknown): number {
    const m = Number.isInteger(v) ? (db.prepare('SELECT name, relationship FROM family_members WHERE id = ?').get(v) as any) : undefined;
    if (!m) throw new HttpError(400, 'No such family member');
    if (m.relationship !== 'parent' && m.relationship !== 'child') throw new HttpError(400, `Meals are only kept for the parents and our children, not for ${m.name}`);
    return v as number;
  }

  function parseMealDate(v: unknown): string {
    if (v === undefined) return today();
    const date = parseDate(v);
    if (date > today()) throw new HttpError(400, `${date} is in the future (today is ${today()})`);
    return date;
  }

  /** ?from=&to= (both included; without them, today) and ?member=. */
  function range(query: (name: string) => string | undefined) {
    const to = query('to') === undefined ? today() : parseDate(query('to'), 'to');
    const from = query('from') === undefined ? to : parseDate(query('from'), 'from');
    if (from > to) throw new HttpError(400, 'from must not be after to');
    if (Date.parse(to) - Date.parse(from) >= MAX_MEAL_DAYS * 86_400_000) throw new HttpError(400, `At most ${MAX_MEAL_DAYS} days at once`);
    const member = query('member');
    return { from, to, memberId: member === undefined ? null : Number(member) };
  }

  const byIds = (ids: unknown): MealDTO[] => {
    if (!Array.isArray(ids) || !ids.length || ids.length > MAX_CHANGED) throw new HttpError(400, `ids must be a list of 1 to ${MAX_CHANGED} meal ids`);
    return [...new Set(ids)].map((id) => {
      const row = Number.isInteger(id) ? db.prepare('SELECT * FROM meals WHERE id = ?').get(id) : undefined;
      if (!row) throw new HttpError(404, `No meal has the id ${id}`);
      return toMeal(row);
    });
  };

  app.get('/api/meals', person, (c) => {
    const { from, to, memberId } = range((q) => c.req.query(q));
    const p = localParts(now(), tz);
    const earlier = !!db.prepare('SELECT 1 FROM meals WHERE date < ? AND (? IS NULL OR member_id = ?) LIMIT 1').get(from, memberId, memberId);
    return c.json({ today: today(), nextDayAt: fromLocal(p.year, p.month, p.day + 1, 0, 0, 0, tz), from, to, earlier, meals: mealsBetween(db, from, to, memberId) });
  });

  // Per person, day and kind of meal, for statistics.
  app.get('/api/meals/totals', person, (c) => {
    const { from, to, memberId } = range((q) => c.req.query(q));
    const groups = new Map<string, MealDTO[]>();
    for (const m of mealsBetween(db, from, to, memberId)) {
      const key = `${m.memberId} ${m.date} ${m.meal}`;
      groups.set(key, [...(groups.get(key) ?? []), m]);
    }
    const totals: MealTotal[] = [...groups.values()].map((g) => ({
      memberId: g[0].memberId,
      date: g[0].date,
      meal: g[0].meal,
      count: g.length,
      nutrition: addUp(g.flatMap((m) => m.items)),
    }));
    return c.json({ today: today(), from, to, totals });
  });

  // Several at once, each for one or more people; all of them or, when something is wrong, none.
  app.post('/api/meals', person, async (c) => {
    const b = await readBody<{ meals?: unknown }>(c);
    if (!Array.isArray(b.meals) || !b.meals.length || b.meals.length > MAX_MEALS) throw new HttpError(400, `meals must be a list of 1 to ${MAX_MEALS} meals`);
    const parsed = b.meals.map((m) => {
      if (!isObject(m)) throw new HttpError(400, 'Each meal must be an object');
      if (!Array.isArray(m.memberIds) || !m.memberIds.length) throw new HttpError(400, 'memberIds must say who had it');
      return {
        memberIds: [...new Set(m.memberIds)].map(parseMember),
        date: parseMealDate(m.date),
        meal: parseMealTime(m.meal),
        description: parseText(m.description, 'description', MAX_DESCRIPTION),
        items: JSON.stringify(parseItems(m.items)),
      };
    });
    const t = now();
    const ids: number[] = [];
    db.transaction(() => {
      for (const m of parsed)
        for (const memberId of m.memberIds)
          ids.push(
            Number(
              db
                .prepare('INSERT INTO meals (member_id, date, meal, description, items, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
                .run(memberId, m.date, m.meal, m.description, m.items, c.get('user').id, t, t).lastInsertRowid,
            ),
          );
    })();
    changed();
    return c.json({ meals: ids.map((id) => toMeal(db.prepare('SELECT * FROM meals WHERE id = ?').get(id))) }, 201);
  });

  // The same change to one or more meals (dinner, for everyone who had it); all or none.
  app.patch('/api/meals', person, async (c) => {
    const b = await readBody<Record<string, unknown>>(c);
    const meals = byIds(b.ids);
    if (b.items !== undefined && (b.addItems !== undefined || b.removeItems !== undefined)) throw new HttpError(400, 'Give either all the items, or the ones to add and remove');
    const date = b.date === undefined ? undefined : parseMealDate(b.date);
    const meal = b.meal === undefined ? undefined : parseMealTime(b.meal);
    const memberId = b.memberId === undefined ? undefined : parseMember(b.memberId);
    const description = b.description === undefined ? undefined : parseText(b.description, 'description', MAX_DESCRIPTION);
    const all = b.items === undefined ? undefined : parseItems(b.items);
    const added = b.addItems === undefined ? [] : parseItems(b.addItems);
    if (memberId !== undefined && meals.length > 1) throw new HttpError(400, 'Only one meal at a time can be moved to someone else');
    const next = meals.map((m) => {
      const items = all ?? [...(b.removeItems === undefined ? m.items : without(m.items, b.removeItems, m)), ...added];
      if (!items.length) throw new HttpError(400, `Meal ${m.id} would have no items left; delete it instead`);
      if (items.length > MAX_ITEMS) throw new HttpError(400, `At most ${MAX_ITEMS} items in a meal`);
      return { ...m, date: date ?? m.date, meal: meal ?? m.meal, memberId: memberId ?? m.memberId, description: description ?? m.description, items, updatedAt: now() };
    });
    db.transaction(() => {
      for (const m of next)
        db.prepare('UPDATE meals SET member_id = ?, date = ?, meal = ?, description = ?, items = ?, updated_at = ? WHERE id = ?').run(
          m.memberId, m.date, m.meal, m.description, JSON.stringify(m.items), m.updatedAt, m.id,
        );
    })();
    changed();
    return c.json({ meals: next });
  });

  app.delete('/api/meals', person, async (c) => {
    const meals = byIds((await readBody<{ ids?: unknown }>(c)).ids);
    db.transaction(() => {
      for (const m of meals) db.prepare('DELETE FROM meals WHERE id = ?').run(m.id);
    })();
    changed();
    return c.json({ deleted: meals });
  });
}
