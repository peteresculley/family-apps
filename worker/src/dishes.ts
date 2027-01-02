import { requirePerson } from './auth.js';
import { parseDate } from './daily.js';
import type { DB } from './db.js';
import { readBody, type App, type Services } from './http.js';
import { HttpError, now, personIds } from './store.js';
import { localDate } from '../../server/src/localTime.js';
import { addUp, hundredth, NUTRIENTS, PARTS, scale, tenth, type MealItem, type Nutrition } from '../../server/src/nutrition.js';

// The catalog of the Family app's Meals: dishes we have again and again, with what is in one usual portion. A meal (meals.ts) doesn't
// copy a dish but points at it (DishRef), and its nutrition is worked out when asked for: correcting a dish corrects every meal that
// had it. When we start making it differently it gets a new version instead, and the meals before keep the old one.

const MAX_NAME = 120;
const MAX_AMOUNT = 60;
export const MAX_ITEMS = 60;
const MAX_PORTION = 120;
const MAX_NOTES = 2000;
const MAX_ALIASES = 20;

/** In meals.items, in place of a MealItem. Never rename its keys. */
export interface DishRef {
  dish: number;
  version: number;
  portions: number;
  /** In the person's own words ("a third of a plate"), or ''. */
  amount: string;
}
export type StoredItem = MealItem | DishRef;
/** As it comes in: without a version, the one of the meal's date is meant. */
export type ItemInput = MealItem | (Omit<DishRef, 'version'> & { version?: number });

export const isRef = <T extends ItemInput>(i: T): i is Exclude<T, MealItem> => 'portions' in i;

export interface DishVersionDTO {
  version: number;
  /** The first local date it was made this way; null: from the start. */
  since: string | null;
  /** What is different from the version before. */
  change: string;
  /** What one portion is: "1 plate (about 400 g)". */
  portion: string;
  /** What is in one portion. */
  items: MealItem[];
  nutrition: Nutrition;
  /** How often we had it (once for all who had it together), and when last. */
  times: number;
  lastDate: string | null;
}

export interface DishDTO {
  id: number;
  name: string;
  /** Other names it goes by. */
  aliases: string[];
  notes: string;
  /** No longer in the catalog, but still in old meals. */
  removed: boolean;
  /** The newest first; that is how we make it now. */
  versions: DishVersionDTO[];
  times: number;
  lastDate: string | null;
  updatedAt: number;
}

// ---------- reading what comes in ----------

export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function parseText(v: unknown, what: string, max: number, required = true): string {
  const s = typeof v === 'string' ? v.trim() : '';
  if ((!s && required) || (v !== undefined && typeof v !== 'string')) throw new HttpError(400, `${what} is missing`);
  if (s.length > max) throw new HttpError(400, `${what} is too long (at most ${max} characters)`);
  return s;
}

function parseItem(i: unknown): MealItem {
  if (!isObject(i)) throw new HttpError(400, 'Each item must be an object');
  const name = parseText(i.name, "An item's name", MAX_NAME);
  const item = { name, amount: parseText(i.amount, `The amount of ${name}`, MAX_AMOUNT, false) } as MealItem;
  const optional = new Set<string>(PARTS.map((p) => p.key));
  for (const { key } of NUTRIENTS) {
    const n = i[key];
    if (optional.has(key) && (n === undefined || n === null)) continue;
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 20_000) throw new HttpError(400, `${name}: ${key} must be a number, 0 or more`);
    item[key] = tenth(n);
  }
  const sure = i.confidence;
  if (sure !== undefined && sure !== null) {
    if (typeof sure !== 'number' || !(sure >= 0 && sure <= 1)) throw new HttpError(400, `${name}: confidence must be a number from 0 to 1`);
    item.confidence = hundredth(sure);
  }
  return checkParts(item);
}

/** Parts can't be more than the whole, give or take the rounding. The two kinds of fiber are all of it, so one tells the other. */
function checkParts(item: MealItem): MealItem {
  for (const { key, of } of PARTS) if (item[key] !== undefined && item[key] > item[of] + 0.1001) throw new HttpError(400, `${item.name}: ${key} (${item[key]} g) can't be more than ${of} (${item[of]} g)`);
  const { fiber, soluble_fiber: s, insoluble_fiber: n } = item;
  if (s === undefined && n === undefined) return item;
  if (s === undefined) return { ...item, soluble_fiber: tenth(Math.max(0, fiber - n!)) };
  if (n === undefined) return { ...item, insoluble_fiber: tenth(Math.max(0, fiber - s)) };
  if (Math.abs(s + n - fiber) > Math.max(0.3, fiber / 10)) throw new HttpError(400, `${item.name}: soluble_fiber and insoluble_fiber must add up to fiber (${fiber} g)`);
  return item;
}

function list(v: unknown): unknown[] {
  if (!Array.isArray(v) || !v.length) throw new HttpError(400, 'items must be a list with at least one item');
  if (v.length > MAX_ITEMS) throw new HttpError(400, `At most ${MAX_ITEMS} items`);
  return v;
}

const parseItems = (v: unknown) => list(v).map(parseItem);

/** A meal's items: foods, and dishes from the catalog ({dishId, portions, version, amount}). */
export const parseMealItems = (v: unknown): ItemInput[] =>
  list(v).map((i) => {
    if (!isObject(i) || i.dishId === undefined) return parseItem(i);
    const portions = i.portions ?? 1;
    if (typeof portions !== 'number' || !(portions >= 0.01 && portions <= 50)) throw new HttpError(400, 'portions must be a number from 0.01 to 50');
    if (!Number.isInteger(i.dishId)) throw new HttpError(400, 'dishId must be a number');
    if (i.version !== undefined && !Number.isInteger(i.version)) throw new HttpError(400, 'version must be a number');
    return {
      dish: i.dishId as number,
      version: i.version as number | undefined,
      portions: Math.round(portions * 10_000) / 10_000,
      amount: parseText(i.amount, 'The amount', MAX_AMOUNT, false),
    };
  });

/** The things without those named (their whole name, or a part only one of them has). */
export function without<T>(things: T[], name: (t: T) => string, names: unknown, where: string): T[] {
  if (!Array.isArray(names)) throw new HttpError(400, 'removeItems must be a list of names');
  let left = things;
  for (const n of names) {
    const q = parseText(n, "The item's name", MAX_NAME).toLowerCase();
    const exact = left.filter((i) => name(i).toLowerCase() === q);
    const found = exact.length ? exact : left.filter((i) => name(i).toLowerCase().includes(q));
    if (found.length !== 1) throw new HttpError(400, `${found.length ? 'More than one' : 'No'} item matches "${n}" in ${where}. Its items: ${left.map(name).join(', ')}`);
    left = left.filter((i) => i !== found[0]);
  }
  return left;
}

// ---------- the dishes in meals ----------

/** The whole catalog, to look up what meals point at. Read anew for each request. */
export function catalog(db: DB) {
  const dishes = new Map<number, { name: string; removed: boolean; versions: { version: number; since: string | null; portion: string; nutrition: Nutrition }[] }>();
  for (const d of db.prepare('SELECT id, name, removed_at FROM dishes').all() as any[]) dishes.set(d.id, { name: d.name, removed: d.removed_at !== null, versions: [] });
  for (const v of db.prepare('SELECT * FROM dish_versions ORDER BY dish_id, version DESC').all() as any[])
    dishes.get(v.dish_id)!.versions.push({ version: v.version, since: v.since, portion: v.portion, nutrition: addUp(JSON.parse(v.items)) });

  return {
    /** As it is shown and added up: a dish as one item, with its nutrition as the catalog has it now. */
    resolve(i: StoredItem): MealItem {
      if (!isRef(i)) return i;
      const d = dishes.get(i.dish)!;
      const v = d.versions.find((x) => x.version === i.version)!;
      const amount = i.amount || (i.portions === 1 ? v.portion : `${Math.round(i.portions * 100) / 100} × ${v.portion}`);
      return { name: d.name, amount, ...scale(v.nutrition, i.portions), dish: { id: i.dish, version: i.version, portions: i.portions } };
    },
    /** Decides the version of each dish: the one asked for, else the one this meal already had, else how we made it on that date. */
    settle: (items: ItemInput[], date: string, had: StoredItem[] = []): StoredItem[] =>
      items.map((i) => {
        if (!isRef(i)) return i;
        const before = had.filter(isRef).find((h) => h.dish === i.dish);
        const d = dishes.get(i.dish);
        if (!d || (d.removed && !before)) throw new HttpError(400, `No dish in the catalog has the id ${i.dish}`);
        const version = i.version ?? before?.version ?? (d.versions.find((v) => !v.since || v.since <= date) ?? d.versions[d.versions.length - 1]).version;
        if (!d.versions.some((v) => v.version === version)) throw new HttpError(400, `${d.name} has no version ${version}`);
        return { dish: i.dish, version, portions: i.portions, amount: i.amount };
      }),
  };
}

const OPTIONAL = [...PARTS.map((p) => p.key), 'confidence'] as const;
/** Foods without one of these, where it can't be told from the rest (no fat has no saturated fat). */
const lacks = (i: MealItem) => i.confidence === undefined || PARTS.some((p) => i[p.key] === undefined && i[p.of] > 0);

/**
 * For `npm run admin -- nutrition`: adds what is missing to foods already recorded, in meals and in every version of a dish. Only what
 * isn't there, never in place of a number. Each estimate is for the foods of exactly that name, amount and calories. Returns what is still lacking.
 */
export function fillNutrition(db: DB, estimates: unknown) {
  if (!Array.isArray(estimates)) throw new HttpError(400, 'estimates must be a list');
  const given = new Map<string, Record<string, unknown>>();
  const id = (i: Record<string, unknown> | MealItem) => JSON.stringify([i.name, i.amount, i.calories]);
  for (const e of estimates) {
    if (!isObject(e)) throw new HttpError(400, 'Each estimate must be an object');
    given.set(id(e), e);
  }
  const used = new Set<string>();
  const lacking = new Map<string, MealItem>();
  let changed = 0;
  const fill = (items: StoredItem[]) =>
    items.map((i) => {
      if (isRef(i)) return i;
      const e = given.get(id(i));
      const next = e && lacks(i) ? parseItem({ ...Object.fromEntries(OPTIONAL.map((k) => [k, e[k]])), ...i }) : i;
      if (e) used.add(id(i));
      if (JSON.stringify(next) !== JSON.stringify(i)) changed++;
      if (lacks(next)) lacking.set(id(next), next);
      return next;
    });
  db.transaction(() => {
    for (const [select, update] of [
      ['SELECT id, items FROM meals', 'UPDATE meals SET items = ? WHERE id = ?'],
      ['SELECT rowid AS id, items FROM dish_versions', 'UPDATE dish_versions SET items = ? WHERE rowid = ?'],
    ])
      for (const r of db.prepare(select).all() as { id: number; items: string }[]) {
        const items = JSON.stringify(fill(JSON.parse(r.items)));
        if (items !== r.items) db.prepare(update).run(items, r.id);
      }
  })();
  return { changed, unused: [...given.keys()].filter((k) => !used.has(k)).map((k) => JSON.parse(k)), lacking: [...lacking.values()] };
}

const REFS = `SELECT json_extract(i.value, '$.dish') AS dish, json_extract(i.value, '$.version') AS version, m.date || ' ' || m.meal AS at, m.date
  FROM meals m, json_each(m.items) i WHERE json_extract(i.value, '$.dish') IS NOT NULL`;

export function registerDishRoutes(app: App, s: Services) {
  const { db, hub, tz } = s;
  const person = requirePerson(s);
  // Meals look different too.
  const changed = () => hub.publish(personIds(db), { type: 'meals.changed' });

  function dishes(id?: number): DishDTO[] {
    const rows = db.prepare(id === undefined ? 'SELECT * FROM dishes WHERE removed_at IS NULL' : 'SELECT * FROM dishes WHERE id = ?').all(...(id === undefined ? [] : [id])) as any[];
    const versions = db.prepare(`SELECT * FROM dish_versions WHERE ? IS NULL OR dish_id = ? ORDER BY version DESC`).all(id ?? null, id ?? null) as any[];
    const refs = db.prepare(`SELECT DISTINCT * FROM (${REFS}) WHERE ? IS NULL OR dish = ?`).all(id ?? null, id ?? null) as { dish: number; version: number; at: string; date: string }[];
    const use = (r: typeof refs) => ({ times: new Set(r.map((x) => x.at)).size, lastDate: r.reduce<string | null>((l, x) => (!l || x.date > l ? x.date : l), null) });
    return rows
      .map((d) => {
        const mine = refs.filter((r) => r.dish === d.id);
        return {
          id: d.id,
          name: d.name,
          aliases: JSON.parse(d.aliases),
          notes: d.notes,
          removed: d.removed_at !== null,
          versions: versions
            .filter((v) => v.dish_id === d.id)
            .map((v) => {
              const items = JSON.parse(v.items) as MealItem[];
              return { version: v.version, since: v.since, change: v.change, portion: v.portion, items, nutrition: addUp(items), ...use(mine.filter((r) => r.version === v.version)) };
            }),
          ...use(mine),
          updatedAt: d.updated_at,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  function byId(id: string): DishDTO {
    const d = /^\d+$/.test(id) ? dishes(Number(id))[0] : undefined;
    if (!d) throw new HttpError(404, `No dish has the id ${id}`);
    return d;
  }

  function versionOf(d: DishDTO, v: unknown): DishVersionDTO {
    const found = d.versions.find((x) => x.version === v);
    if (!found) throw new HttpError(404, `${d.name} has no version ${v}. It has: ${d.versions.map((x) => x.version).join(', ')}`);
    return found;
  }

  function parseAliases(v: unknown): string[] {
    if (!Array.isArray(v) || v.length > MAX_ALIASES) throw new HttpError(400, `aliases must be a list of at most ${MAX_ALIASES} names`);
    return [...new Set(v.map((a) => parseText(a, 'Another name', MAX_NAME)))];
  }

  /** A name means one dish only: otherwise nobody knows which one was eaten. */
  function checkNames(names: string[], except?: number) {
    for (const d of dishes()) {
      const taken = [d.name, ...d.aliases].map((n) => n.toLowerCase());
      const clash = d.id !== except && names.find((n) => taken.includes(n.toLowerCase()));
      if (clash) throw new HttpError(409, `"${clash}" is already in the catalog: ${d.name} (id ${d.id}). Change that one, or use another name`);
    }
  }

  /** Portion, change and items as asked for, the rest as it was. */
  function nextVersion(b: Record<string, unknown>, d: DishDTO, v: DishVersionDTO) {
    if (b.items !== undefined && (b.addItems !== undefined || b.removeItems !== undefined)) throw new HttpError(400, 'Give either all the items, or the ones to add and remove');
    const items =
      b.items !== undefined
        ? parseItems(b.items)
        : [...(b.removeItems === undefined ? v.items : without(v.items, (i) => i.name, b.removeItems, d.name)), ...(b.addItems === undefined ? [] : parseItems(b.addItems))];
    if (!items.length) throw new HttpError(400, `${d.name} would have no items left`);
    if (items.length > MAX_ITEMS) throw new HttpError(400, `At most ${MAX_ITEMS} items`);
    return { portion: b.portion === undefined ? v.portion : parseText(b.portion, 'portion', MAX_PORTION), items };
  }

  const insertVersion = (dish: number, version: number, since: string | null, change: string, v: { portion: string; items: MealItem[] }) =>
    db.prepare('INSERT INTO dish_versions (dish_id, version, since, change, portion, items) VALUES (?, ?, ?, ?, ?, ?)').run(dish, version, since, change, v.portion, JSON.stringify(v.items));
  const touch = (id: number) => db.prepare('UPDATE dishes SET updated_at = ? WHERE id = ?').run(now(), id);

  app.get('/api/dishes', person, (c) => c.json({ dishes: dishes() }));
  app.get('/api/dishes/:id', person, (c) => c.json({ dish: byId(c.req.param('id')) }));

  app.post('/api/dishes', person, async (c) => {
    const b = await readBody<Record<string, unknown>>(c);
    const name = parseText(b.name, 'name', MAX_NAME);
    const aliases = b.aliases === undefined ? [] : parseAliases(b.aliases);
    const notes = parseText(b.notes, 'notes', MAX_NOTES, false);
    const version = { portion: parseText(b.portion, 'portion', MAX_PORTION), items: parseItems(b.items) };
    checkNames([name, ...aliases]);
    const t = now();
    let id = 0;
    db.transaction(() => {
      id = Number(
        db.prepare('INSERT INTO dishes (name, aliases, notes, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(name, JSON.stringify(aliases), notes, c.get('user').id, t, t).lastInsertRowid,
      );
      insertVersion(id, 1, null, '', version);
    })();
    changed();
    return c.json({ dish: byId(String(id)) }, 201);
  });

  // Corrects a dish, and with it every meal that had this version (the newest one unless `version` says another).
  app.patch('/api/dishes/:id', person, async (c) => {
    const b = await readBody<Record<string, unknown>>(c);
    const d = byId(c.req.param('id'));
    const v = b.version === undefined ? d.versions[0] : versionOf(d, b.version);
    const name = b.name === undefined ? d.name : parseText(b.name, 'name', MAX_NAME);
    const aliases = b.aliases === undefined ? d.aliases : parseAliases(b.aliases);
    const notes = b.notes === undefined ? d.notes : parseText(b.notes, 'notes', MAX_NOTES, false);
    const change = b.change === undefined ? v.change : parseText(b.change, 'change', MAX_NOTES, false);
    const next = nextVersion(b, d, v);
    if (!d.removed) checkNames([name, ...aliases], d.id);
    db.transaction(() => {
      db.prepare('UPDATE dishes SET name = ?, aliases = ?, notes = ? WHERE id = ?').run(name, JSON.stringify(aliases), notes, d.id);
      db.prepare('UPDATE dish_versions SET change = ?, portion = ?, items = ? WHERE dish_id = ? AND version = ?').run(change, next.portion, JSON.stringify(next.items), d.id, v.version);
      touch(d.id);
    })();
    changed();
    return c.json({ dish: byId(String(d.id)) });
  });

  // We make it differently now. Meals keep the version they had, but with `since`, those from that date on get the new one.
  app.post('/api/dishes/:id/versions', person, async (c) => {
    const b = await readBody<Record<string, unknown>>(c);
    const d = byId(c.req.param('id'));
    if (d.removed) throw new HttpError(400, `${d.name} is no longer in the catalog`);
    const today = localDate(now(), tz);
    const since = b.since === undefined ? today : parseDate(b.since, 'since');
    if (since > today) throw new HttpError(400, `${since} is in the future (today is ${today})`);
    const change = parseText(b.change, 'change', MAX_NOTES, false);
    const next = nextVersion(b, d, d.versions[0]);
    const version = d.versions[0].version + 1;
    let movedMeals = 0;
    db.transaction(() => {
      insertVersion(d.id, version, since, change, next);
      if (b.since !== undefined)
        for (const m of db.prepare('SELECT id, items FROM meals WHERE date >= ?').all(since) as { id: number; items: string }[]) {
          const items = JSON.parse(m.items) as StoredItem[];
          if (!items.some((i) => isRef(i) && i.dish === d.id)) continue;
          movedMeals++;
          db.prepare('UPDATE meals SET items = ? WHERE id = ?').run(JSON.stringify(items.map((i) => (isRef(i) && i.dish === d.id ? { ...i, version } : i))), m.id);
        }
      touch(d.id);
    })();
    changed();
    return c.json({ dish: byId(String(d.id)), movedMeals }, 201);
  });

  // A version made by mistake. Not while a meal has it: that would lose what was eaten.
  app.delete('/api/dishes/:id/versions/:version', person, (c) => {
    const d = byId(c.req.param('id'));
    const v = versionOf(d, Number(c.req.param('version')));
    if (d.versions.length === 1) throw new HttpError(400, `It is the only version of ${d.name}; delete the dish instead`);
    if (v.times) throw new HttpError(409, `Version ${v.version} of ${d.name} is in meals (last on ${v.lastDate}). Give those another version first`);
    db.prepare('DELETE FROM dish_versions WHERE dish_id = ? AND version = ?').run(d.id, v.version);
    touch(d.id);
    changed();
    return c.json({ dish: byId(String(d.id)) });
  });

  // Out of the catalog. Meals that had it keep it.
  app.delete('/api/dishes/:id', person, (c) => {
    const d = byId(c.req.param('id'));
    if (d.times) db.prepare('UPDATE dishes SET removed_at = ? WHERE id = ?').run(now(), d.id);
    else db.prepare('DELETE FROM dishes WHERE id = ?').run(d.id);
    changed();
    return c.json({ deleted: d });
  });
}
