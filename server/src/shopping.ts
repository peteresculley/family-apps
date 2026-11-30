import type { FastifyInstance, FastifyReply } from 'fastify';
import { requirePerson } from './auth.js';
import type { DB } from './db.js';
import type { Hub } from './hub.js';
import { HttpError, now, personIds, placeAfter } from './store.js';

// The family's one shopping list (the To-do app's Shopping section), shared by every person.
// Bought items are cleared from the list but kept: they are the buying history. A newly added item takes its
// labels from the most recent item with the same name, so "Milk" comes back labelled the way it was last time.

const MAX_TEXT = 200;
const MAX_QUANTITY = 30;
const MAX_LABEL = 30;
const MAX_LABELS = 10;
const MAX_HISTORY = 1000;

export const PRIORITIES = ['low', 'medium', 'high'] as const;
export type Priority = (typeof PRIORITIES)[number];

export interface ShoppingItemDTO {
  id: number;
  text: string;
  labels: string[];
  /** Free text, e.g. "2" or "500 g"; '' when not given. */
  quantity: string;
  /** Items still to buy are listed high first, then medium, then low. */
  priority: Priority;
  bought: boolean;
  boughtAt: number | null;
  /** Sort key for items still to buy (lowest first); they can be dragged into any order. */
  position: number;
  createdBy: number | null;
  createdAt: number;
}

export interface ShoppingHistoryDTO {
  /** The name as last written. */
  text: string;
  /** The labels it had the last time. */
  labels: string[];
  /** How many times it has been on the list. */
  count: number;
  lastAddedAt: number;
}

/** What two names must share to count as the same thing: case and spacing don't matter. */
export const nameKey = (text: string) => text.toLocaleLowerCase().replace(/\s+/g, ' ').trim();

function rowToItem(r: any): ShoppingItemDTO {
  return {
    id: r.id,
    text: r.text,
    labels: JSON.parse(r.labels),
    quantity: r.quantity,
    priority: PRIORITIES[r.priority] ?? 'medium',
    bought: r.bought_at !== null,
    boughtAt: r.bought_at,
    position: r.position,
    createdBy: r.created_by,
    createdAt: r.created_at,
  };
}

/** What's on the list: open items by priority (high first), each in their manual order (new ones last), then bought (not yet cleared) items, latest first. */
export function listShopping(db: DB): ShoppingItemDTO[] {
  return (
    db
      .prepare(
        `SELECT * FROM shopping_items WHERE cleared_at IS NULL
         ORDER BY bought_at IS NOT NULL, CASE WHEN bought_at IS NULL THEN -priority END,
           CASE WHEN bought_at IS NULL THEN position END,
           CASE WHEN bought_at IS NULL THEN id END, bought_at DESC, id DESC`,
      )
      .all() as any[]
  ).map(rowToItem);
}

/** Every name ever on the list (newest spelling and labels), most often bought first. */
export function shoppingHistory(db: DB): ShoppingHistoryDTO[] {
  return (
    db
      .prepare(
        `SELECT s.text, s.labels, s.created_at, g.n FROM shopping_items s
         JOIN (SELECT MAX(id) AS id, COUNT(*) AS n FROM shopping_items GROUP BY name_key) g ON g.id = s.id
         ORDER BY g.n DESC, s.id DESC LIMIT ?`,
      )
      .all(MAX_HISTORY) as any[]
  ).map((r) => ({ text: r.text, labels: JSON.parse(r.labels), count: r.n, lastAddedAt: r.created_at }));
}

function getItem(db: DB, id: number) {
  const r = db.prepare('SELECT * FROM shopping_items WHERE id = ?').get(id);
  return r ? rowToItem(r) : null;
}

function cleanText(v: unknown): string {
  const s = typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : '';
  if (!s) throw new HttpError(400, 'Item is empty');
  if (s.length > MAX_TEXT) throw new HttpError(400, 'Item is too long');
  return s;
}

/** Optional: anything goes, trimmed; '' means none. */
function cleanQuantity(v: unknown): string {
  if (v === null) return '';
  if (typeof v !== 'string') throw new HttpError(400, 'Quantity must be text');
  const s = v.trim().replace(/\s+/g, ' ');
  if (s.length > MAX_QUANTITY) throw new HttpError(400, 'Quantity is too long');
  return s;
}

/** 'low' | 'medium' | 'high', stored as 0 | 1 | 2. */
function cleanPriority(v: unknown): number {
  const n = PRIORITIES.indexOf(v as Priority);
  if (n === -1) throw new HttpError(400, 'Priority must be low, medium or high');
  return n;
}

/** Trimmed, without empty ones or repeats (ignoring case), in the order given. */
function cleanLabels(v: unknown): string[] {
  if (!Array.isArray(v)) throw new HttpError(400, 'Labels must be a list');
  const out: string[] = [];
  for (const l of v) {
    if (typeof l !== 'string') throw new HttpError(400, 'Labels must be text');
    const s = l.trim().replace(/\s+/g, ' ');
    if (!s) continue;
    if (s.length > MAX_LABEL) throw new HttpError(400, 'Label is too long');
    if (!out.some((o) => nameKey(o) === nameKey(s))) out.push(s);
  }
  if (out.length > MAX_LABELS) throw new HttpError(400, 'Too many labels');
  return out;
}

/**
 * Adds an item. Without labels it gets those of the latest item with the same name (matched: true).
 * If the same thing is already on the list, not yet bought, that item is returned instead (existing: true);
 * a quantity or priority given now replaces its old one. Priority is medium unless given (it isn't taken from
 * history: it's about now, not the thing). Throws HttpError on bad input.
 */
export function addShoppingItem(
  db: DB,
  userId: number,
  input: { text?: unknown; labels?: unknown; quantity?: unknown; priority?: unknown },
): { item: ShoppingItemDTO; existing: boolean; matched: boolean; changed: boolean } {
  const text = cleanText(input.text);
  const key = nameKey(text);
  const given = input.labels === undefined ? undefined : cleanLabels(input.labels);
  const quantity = input.quantity === undefined ? '' : cleanQuantity(input.quantity);
  const priority = input.priority === undefined ? undefined : cleanPriority(input.priority);
  const open = db
    .prepare('SELECT id FROM shopping_items WHERE name_key = ? AND bought_at IS NULL AND cleared_at IS NULL ORDER BY id LIMIT 1')
    .get(key) as { id: number } | undefined;
  if (open) {
    if (quantity) db.prepare('UPDATE shopping_items SET quantity = ? WHERE id = ?').run(quantity, open.id);
    if (priority !== undefined) db.prepare('UPDATE shopping_items SET priority = ? WHERE id = ?').run(priority, open.id);
    return { item: getItem(db, open.id)!, existing: true, matched: false, changed: !!quantity || priority !== undefined };
  }
  const last = db.prepare('SELECT labels FROM shopping_items WHERE name_key = ? ORDER BY id DESC LIMIT 1').get(key) as
    | { labels: string }
    | undefined;
  const labels = given ?? (last ? JSON.parse(last.labels) : []);
  const { lastInsertRowid } = db
    .prepare(
      `INSERT INTO shopping_items (text, name_key, labels, quantity, priority, created_by, created_at, position)
       VALUES (?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM shopping_items))`,
    )
    .run(text, key, JSON.stringify(labels), quantity, priority ?? 1, userId, now());
  return { item: getItem(db, Number(lastInsertRowid))!, existing: false, matched: given === undefined && !!last, changed: true };
}

export function registerShoppingRoutes(app: FastifyInstance, db: DB, hub: Hub) {
  const auth = { preHandler: requirePerson(db) };
  const changed = () => hub.publish(personIds(db), { type: 'shopping.changed' });
  const fail = (reply: FastifyReply, err: unknown) => {
    if (err instanceof HttpError) return reply.code(err.statusCode).send({ error: err.message });
    throw err;
  };
  const exists = (id: number) => !!db.prepare('SELECT 1 FROM shopping_items WHERE id = ?').get(id);

  app.get('/api/shopping/items', auth, async () => ({ items: listShopping(db) }));

  app.get('/api/shopping/history', auth, async () => ({ items: shoppingHistory(db) }));

  /** Adds an item (see addShoppingItem). */
  app.post<{ Body: { text?: string; labels?: string[]; quantity?: string; priority?: Priority } }>('/api/shopping/items', auth, async (req, reply) => {
    try {
      const res = addShoppingItem(db, req.user!.id, req.body ?? {});
      if (res.changed) changed();
      return res.existing ? { item: res.item, existing: true } : reply.code(201).send({ item: res.item, matched: res.matched });
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.patch<{ Params: { id: string }; Body: { text?: string; labels?: string[]; quantity?: string | null; priority?: Priority; bought?: boolean } }>(
    '/api/shopping/items/:id',
    auth,
    async (req, reply) => {
      const id = Number(req.params.id);
      if (!exists(id)) return reply.code(404).send({ error: 'Not found' });
      try {
        const b = req.body ?? {};
        const text = b.text === undefined ? undefined : cleanText(b.text);
        const labels = b.labels === undefined ? undefined : cleanLabels(b.labels);
        const quantity = b.quantity === undefined ? undefined : cleanQuantity(b.quantity);
        const priority = b.priority === undefined ? undefined : cleanPriority(b.priority);
        db.transaction(() => {
          if (text !== undefined) db.prepare('UPDATE shopping_items SET text = ?, name_key = ? WHERE id = ?').run(text, nameKey(text), id);
          if (labels !== undefined) db.prepare('UPDATE shopping_items SET labels = ? WHERE id = ?').run(JSON.stringify(labels), id);
          if (quantity !== undefined) db.prepare('UPDATE shopping_items SET quantity = ? WHERE id = ?').run(quantity, id);
          if (priority !== undefined) db.prepare('UPDATE shopping_items SET priority = ? WHERE id = ?').run(priority, id);
          if (b.bought === true) db.prepare('UPDATE shopping_items SET bought_at = COALESCE(bought_at, ?) WHERE id = ?').run(now(), id);
          if (b.bought === false) db.prepare('UPDATE shopping_items SET bought_at = NULL, cleared_at = NULL WHERE id = ?').run(id);
        })();
        changed();
        return { item: getItem(db, id) };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  /**
   * Reorders: puts the item just after `afterId` (another item still to buy), or first when it's null. The order is
   * one manual order across priorities; the list shows it within each priority.
   */
  app.post<{ Params: { id: string }; Body: { afterId?: number | null } }>('/api/shopping/items/:id/move', auth, async (req, reply) => {
    const id = Number(req.params.id);
    if (!exists(id)) return reply.code(404).send({ error: 'Not found' });
    const afterId = req.body?.afterId ?? null;
    try {
      if (afterId !== null && typeof afterId !== 'number') throw new HttpError(400, 'afterId must be an item id or null');
      placeAfter(db, 'shopping_items', { where: 'bought_at IS NULL AND cleared_at IS NULL', params: [] }, id, afterId);
      changed();
      return { item: getItem(db, id) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  /** Deletes the item, history included (for mistakes). Buying and clearing keeps it in the history. */
  app.delete<{ Params: { id: string } }>('/api/shopping/items/:id', auth, async (req, reply) => {
    const id = Number(req.params.id);
    if (!exists(id)) return reply.code(404).send({ error: 'Not found' });
    db.prepare('DELETE FROM shopping_items WHERE id = ?').run(id);
    changed();
    return { ok: true };
  });

  /** Takes bought items off the list; they stay in the history. */
  app.post('/api/shopping/clear-bought', auth, async () => {
    const { changes } = db
      .prepare('UPDATE shopping_items SET cleared_at = ? WHERE bought_at IS NOT NULL AND cleared_at IS NULL')
      .run(now());
    changed();
    return { cleared: changes };
  });

  /** Forgets a name: deletes its history (items still on the list stay). */
  app.post<{ Body: { text?: string } }>('/api/shopping/history/forget', auth, async (req, reply) => {
    try {
      const { changes } = db
        .prepare('DELETE FROM shopping_items WHERE name_key = ? AND cleared_at IS NOT NULL')
        .run(nameKey(cleanText(req.body?.text)));
      changed();
      return { removed: changes };
    } catch (err) {
      return fail(reply, err);
    }
  });
}
