import { requirePerson } from './auth.js';
import { addDays, parseDate } from './daily.js';
import type { DB } from './db.js';
import { catalog, isObject, MAX_ITEMS, parseMealItems, parseText, without, type StoredItem } from './dishes.js';
import { readBody, type App, type Services } from './http.js';
import { HttpError, now, personIds } from './store.js';
import { localDate, localParts, fromLocal } from '../../server/src/localTime.js';
import { addUp, isAfterMidnight, isMealTime, MEAL_TIMES, mealTimeOrder, startOrder, type MealItem, type MealTime, type MealTotal } from '../../server/src/nutrition.js';

// The Family app's Meals: what each of us ate, with estimated nutrition per item. Meals are added and changed by AI assistants
// (mcp.ts); the app only shows them. An item is a food with its own numbers, or points at a dish in the catalog (dishes.ts). A meal is one person's, on a local date: eaten together, it is one row each, so
// that each can be changed by itself. Only for the parents and our children. Any meal can be added, changed or deleted at any
// time, so totals are always added up when asked for (server/src/nutrition.ts).

const MAX_DESCRIPTION = 500;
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
  /** When they started eating, local time (HH:MM); null: not known. After midnight it is still on the date before (isAfterMidnight). */
  time: string | null;
  description: string;
  items: MealItem[];
  createdAt: number;
  updatedAt: number;
}

type Catalog = ReturnType<typeof catalog>;

const toMeal = (r: any, dishes: Catalog): MealDTO => ({
  id: r.id,
  memberId: r.member_id,
  date: r.date,
  meal: r.meal,
  time: r.time,
  description: r.description,
  items: (JSON.parse(r.items) as StoredItem[]).map(dishes.resolve),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/** By date, then by when they started. */
const mealsBetween = (db: DB, from: string, to: string, memberId: number | null, dishes = catalog(db)) =>
  (db.prepare('SELECT * FROM meals WHERE date >= ? AND date <= ? AND (? IS NULL OR member_id = ?) ORDER BY date, id').all(from, to, memberId, memberId) as any[])
    .map((r) => toMeal(r, dishes))
    .sort((a, b) => a.date.localeCompare(b.date) || startOrder(a.meal, a.time).localeCompare(startOrder(b.meal, b.time)) || mealTimeOrder(a.meal) - mealTimeOrder(b.meal) || a.id - b.id);

function parseMealTime(v: unknown): MealTime {
  if (!isMealTime(v)) throw new HttpError(400, `meal must be one of ${MEAL_TIMES.map((m) => m.key).join(', ')}`);
  return v;
}

/** HH:MM, or null when it isn't known. */
function parseStart(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  const m = typeof v === 'string' ? /^(\d{1,2}):(\d{2})$/.exec(v.trim()) : null;
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new HttpError(400, 'time must be HH:MM (24 hours)');
  return `${m[1].padStart(2, '0')}:${m[2]}`;
}

/** How far ahead a meal may start: people round ("at 9" at 8:50). */
const EARLY_MS = 30 * 60_000;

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

  function checkStarted(m: { date: string; meal: MealTime; time: string | null }) {
    if (m.time === null) return;
    const [y, month, day] = m.date.split('-').map(Number);
    const [h, min] = m.time.split(':').map(Number);
    const late = isAfterMidnight(m.meal, m.time);
    if (fromLocal(y, month, day + (late ? 1 : 0), h, min, 0, tz) <= now() + EARLY_MS) return;
    if (late) throw new HttpError(400, `${m.time} counts as the night after ${m.date}, which is still to come. What was had after midnight goes on the date before`);
    throw new HttpError(400, `${m.time} on ${m.date} is still to come`);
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

  /** Rows of the meals table. */
  const byIds = (ids: unknown): any[] => {
    if (!Array.isArray(ids) || !ids.length || ids.length > MAX_CHANGED) throw new HttpError(400, `ids must be a list of 1 to ${MAX_CHANGED} meal ids`);
    return [...new Set(ids)].map((id) => {
      const row = Number.isInteger(id) ? db.prepare('SELECT * FROM meals WHERE id = ?').get(id) : undefined;
      if (!row) throw new HttpError(404, `No meal has the id ${id}`);
      return row;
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
    const dishes = catalog(db);
    const parsed = b.meals.map((m) => {
      if (!isObject(m)) throw new HttpError(400, 'Each meal must be an object');
      if (!Array.isArray(m.memberIds) || !m.memberIds.length) throw new HttpError(400, 'memberIds must say who had it');
      const start = { date: parseMealDate(m.date), meal: parseMealTime(m.meal), time: parseStart(m.time) };
      checkStarted(start);
      return {
        memberIds: [...new Set(m.memberIds)].map(parseMember),
        ...start,
        description: parseText(m.description, 'description', MAX_DESCRIPTION),
        items: JSON.stringify(dishes.settle(parseMealItems(m.items), start.date)),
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
                .prepare('INSERT INTO meals (member_id, date, meal, time, description, items, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
                .run(memberId, m.date, m.meal, m.time, m.description, m.items, c.get('user').id, t, t).lastInsertRowid,
            ),
          );
    })();
    changed();
    return c.json({ meals: ids.map((id) => toMeal(db.prepare('SELECT * FROM meals WHERE id = ?').get(id), dishes)) }, 201);
  });

  // The same change to one or more meals (dinner, for everyone who had it); all or none.
  app.patch('/api/meals', person, async (c) => {
    const b = await readBody<Record<string, unknown>>(c);
    const dishes = catalog(db);
    const meals = byIds(b.ids);
    if (b.items !== undefined && (b.addItems !== undefined || b.removeItems !== undefined)) throw new HttpError(400, 'Give either all the items, or the ones to add and remove');
    const date = b.date === undefined ? undefined : parseMealDate(b.date);
    const meal = b.meal === undefined ? undefined : parseMealTime(b.meal);
    const time = b.time === undefined ? undefined : parseStart(b.time);
    const memberId = b.memberId === undefined ? undefined : parseMember(b.memberId);
    const description = b.description === undefined ? undefined : parseText(b.description, 'description', MAX_DESCRIPTION);
    const all = b.items === undefined ? undefined : parseMealItems(b.items);
    const added = b.addItems === undefined ? [] : parseMealItems(b.addItems);
    if (memberId !== undefined && meals.length > 1) throw new HttpError(400, 'Only one meal at a time can be moved to someone else');
    const next = meals.map((m) => {
      const had = JSON.parse(m.items) as StoredItem[];
      const kept = all ? [] : b.removeItems === undefined ? had : without(had, (i) => dishes.resolve(i).name, b.removeItems, `meal ${m.id}`);
      const items = [...kept, ...dishes.settle(all ?? added, date ?? m.date, had)];
      if (!items.length) throw new HttpError(400, `Meal ${m.id} would have no items left; delete it instead`);
      if (items.length > MAX_ITEMS) throw new HttpError(400, `At most ${MAX_ITEMS} items in a meal`);
      const start = { date: date ?? m.date, meal: meal ?? m.meal, time: time === undefined ? m.time : time };
      if (date !== undefined || meal !== undefined || time !== undefined) checkStarted(start);
      return { ...m, ...start, member_id: memberId ?? m.member_id, description: description ?? m.description, items: JSON.stringify(items), updated_at: now() };
    });
    db.transaction(() => {
      for (const m of next)
        db.prepare('UPDATE meals SET member_id = ?, date = ?, meal = ?, time = ?, description = ?, items = ?, updated_at = ? WHERE id = ?').run(
          m.member_id, m.date, m.meal, m.time, m.description, m.items, m.updated_at, m.id,
        );
    })();
    changed();
    return c.json({ meals: next.map((m) => toMeal(m, dishes)) });
  });

  app.delete('/api/meals', person, async (c) => {
    const meals = byIds((await readBody<{ ids?: unknown }>(c)).ids);
    db.transaction(() => {
      for (const m of meals) db.prepare('DELETE FROM meals WHERE id = ?').run(m.id);
    })();
    changed();
    const dishes = catalog(db);
    return c.json({ deleted: meals.map((m) => toMeal(m, dishes)) });
  });
}
