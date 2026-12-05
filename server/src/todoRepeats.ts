import type { FastifyInstance, FastifyReply } from 'fastify';
import { requirePerson } from './auth.js';
import type { DB } from './db.js';
import type { Hub } from './hub.js';
import { HttpError, now, personIds } from './store.js';

// Repeating to-do items ("every week: call about ID card"). Each rule adds an ordinary item to its list on each
// occurrence (local dates, the server's TZ), with the rule's text and assignee, unless the item it added before
// is still open. The items it adds can be checked off, edited or deleted like any other; the rule stays.
// With after_done, it counts from when its last item was done (checked off, or deleted while open) instead: "every
// week" then means a week after the last one was done, and the start date is only the first (or earliest) date.

const MAX_TEXT = 500;
const UNITS = ['day', 'week', 'month', 'year'] as const;
type Unit = (typeof UNITS)[number];

interface RepeatRow {
  id: number;
  list_id: number;
  text: string;
  assigned_to: number | null;
  every: number;
  unit: Unit;
  start_date: string;
  last_date: string | null;
  after_done: number;
  done_date: string | null;
  created_by: number | null;
  created_at: number;
}

interface ListRow {
  id: number;
  owner_id: number | null;
}

export interface TodoRepeatDTO {
  id: number;
  listId: number;
  text: string;
  assignedTo: number | null;
  /** Repeats every `every` `unit`s, counting from startDate (YYYY-MM-DD). */
  every: number;
  unit: Unit;
  startDate: string;
  /** Counts from when the last item it added was done (checked off or deleted), not from startDate. */
  afterDone: boolean;
  /** The next day it will add the item (YYYY-MM-DD); null while an afterDone rule's item is still open. */
  nextDate: string | null;
  createdAt: number;
}

// ---------- dates (YYYY-MM-DD, calendar arithmetic in UTC so DST doesn't matter) ----------

/** Today's date in the server's time zone. */
export const localToday = (t = Date.now()) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

function parseDate(s: unknown): [number, number, number] | null {
  const m = typeof s === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(s) : null;
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d ? [y, mo, d] : null;
}

const iso = (t: Date) => t.toISOString().slice(0, 10);

/** The k-th occurrence (k = 0 is the start date). Month/year steps keep the start's day, or the month's last day. */
export function occurrence(start: string, every: number, unit: Unit, k: number): string {
  const [y, m, d] = parseDate(start)!;
  if (unit === 'day' || unit === 'week') return iso(new Date(Date.UTC(y, m - 1, d + k * every * (unit === 'week' ? 7 : 1))));
  const months = m - 1 + k * every * (unit === 'year' ? 12 : 1);
  const lastDay = new Date(Date.UTC(y, months + 1, 0)).getUTCDate();
  return iso(new Date(Date.UTC(y, months, Math.min(d, lastDay))));
}

/** The latest occurrence on or before `day`, and the first one after it. */
function around(r: Pick<RepeatRow, 'start_date' | 'every' | 'unit'>, day: string) {
  let k = 0;
  // Jump close to `day` first, so long-running daily rules don't loop through years of dates.
  const days = (Date.parse(day) - Date.parse(r.start_date)) / 86_400_000;
  if (days > 0) {
    const perStep = r.every * { day: 1, week: 7, month: 31, year: 366 }[r.unit];
    k = Math.max(0, Math.floor(days / perStep) - 1);
  }
  while (occurrence(r.start_date, r.every, r.unit, k + 1) <= day) k++;
  const kth = occurrence(r.start_date, r.every, r.unit, k);
  return kth <= day
    ? { last: kth, next: occurrence(r.start_date, r.every, r.unit, k + 1) }
    : { last: null, next: kth };
}

/** An afterDone rule's next date: one step after its last item was done (or added), and not before the start. */
function nextAfterDone(r: RepeatRow): string {
  const anchor = [r.done_date, r.last_date].filter((d): d is string => d !== null).sort().at(-1);
  const next = anchor ? occurrence(anchor, r.every, r.unit, 1) : r.start_date;
  return next > r.start_date ? next : r.start_date;
}

const hasOpenItem = (db: DB, id: number) => !!db.prepare('SELECT 1 FROM todo_items WHERE repeat_id = ? AND done_at IS NULL').get(id);

/** Call before item `itemId` is checked off or deleted: if it's an open item a rule added, that rule notes the day. */
export function noteItemDone(db: DB, itemId: number, today = localToday()) {
  db.prepare('UPDATE todo_repeats SET done_date = ? WHERE id = (SELECT repeat_id FROM todo_items WHERE id = ? AND done_at IS NULL)').run(
    today,
    itemId,
  );
}

function rowToRepeat(db: DB, r: RepeatRow, today = localToday()): TodoRepeatDTO {
  return {
    id: r.id,
    listId: r.list_id,
    text: r.text,
    assignedTo: r.assigned_to,
    every: r.every,
    unit: r.unit,
    startDate: r.start_date,
    afterDone: !!r.after_done,
    nextDate: !r.after_done ? around(r, today).next : hasOpenItem(db, r.id) ? null : nextAfterDone(r),
    createdAt: r.created_at,
  };
}

export function listRepeats(db: DB, listId: number): TodoRepeatDTO[] {
  const today = localToday();
  return (db.prepare('SELECT * FROM todo_repeats WHERE list_id = ? ORDER BY id').all(listId) as RepeatRow[]).map((r) =>
    rowToRepeat(db, r, today),
  );
}

/**
 * Adds the items that are due by `today` (default: now, local), at most one per rule, and never while the rule's
 * previous item is still open. Returns the lists that changed.
 */
export function addDueRepeats(db: DB, today = localToday(), only?: number): ListRow[] {
  const rows = (
    only === undefined
      ? db.prepare('SELECT * FROM todo_repeats').all()
      : db.prepare('SELECT * FROM todo_repeats WHERE id = ?').all(only)
  ) as RepeatRow[];
  const changed = new Map<number, ListRow>();
  db.transaction(() => {
    for (const r of rows) {
      if (r.after_done) {
        // Nothing is due while its item is open; after that, the next date doesn't depend on today.
        const due = nextAfterDone(r);
        if (due > today || hasOpenItem(db, r.id)) continue;
        db.prepare('UPDATE todo_repeats SET last_date = ? WHERE id = ?').run(today, r.id);
      } else {
        const due = around(r, today).last;
        if (!due || (r.last_date !== null && due <= r.last_date)) continue;
        db.prepare('UPDATE todo_repeats SET last_date = ? WHERE id = ?').run(due, r.id);
        if (hasOpenItem(db, r.id)) continue;
      }
      db.prepare(
        `INSERT INTO todo_items (list_id, text, created_by, assigned_to, repeat_id, created_at, position)
         VALUES (?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM todo_items WHERE list_id = ?))`,
      ).run(r.list_id, r.text, r.created_by, r.assigned_to, r.id, now(), r.list_id);
      changed.set(r.list_id, db.prepare('SELECT id, owner_id FROM todo_lists WHERE id = ?').get(r.list_id) as ListRow);
    }
  })();
  return [...changed.values()];
}

// ---------- routes ----------

function cleanText(v: unknown): string {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s) throw new HttpError(400, 'Item is empty');
  if (s.length > MAX_TEXT) throw new HttpError(400, 'Item is too long');
  return s;
}

function cleanEvery(v: unknown): number {
  if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > 999) throw new HttpError(400, 'every must be a whole number from 1 to 999');
  return v as number;
}

function cleanUnit(v: unknown): Unit {
  if (!UNITS.includes(v as Unit)) throw new HttpError(400, `unit must be one of ${UNITS.join(', ')}`);
  return v as Unit;
}

function cleanDate(v: unknown): string {
  if (!parseDate(v)) throw new HttpError(400, 'startDate must be a date like 2026-12-01');
  return v as string;
}

function checkAssignee(db: DB, v: unknown, list: ListRow): number | null {
  if (v === null) return null;
  const ok = typeof v === 'number' && (list.owner_id === null ? personIds(db).includes(v) : v === list.owner_id);
  if (!ok) throw new HttpError(400, 'Can’t assign to that person');
  return v;
}

function cleanAfterDone(v: unknown): boolean {
  if (typeof v !== 'boolean') throw new HttpError(400, 'afterDone must be true or false');
  return v;
}

type RepeatBody = { text?: string; every?: number; unit?: string; startDate?: string; afterDone?: boolean; assignedTo?: number | null };

export function registerTodoRepeatRoutes(app: FastifyInstance, db: DB, hub: Hub) {
  const auth = { preHandler: requirePerson(db) };
  const changed = (list: ListRow) =>
    hub.publish(list.owner_id === null ? personIds(db) : [list.owner_id], { type: 'todo.changed', listId: list.id });
  const fail = (reply: FastifyReply, err: unknown) => {
    if (err instanceof HttpError) return reply.code(err.statusCode).send({ error: err.message });
    throw err;
  };
  const notFound = (reply: FastifyReply) => reply.code(404).send({ error: 'Not found' });
  const visibleList = (listId: number, userId: number) =>
    db.prepare('SELECT id, owner_id FROM todo_lists WHERE id = ? AND (owner_id IS NULL OR owner_id = ?)').get(listId, userId) as
      | ListRow
      | undefined;
  const visibleRepeat = (id: number, userId: number) => {
    const r = db.prepare('SELECT * FROM todo_repeats WHERE id = ?').get(id) as RepeatRow | undefined;
    const list = r && visibleList(r.list_id, userId);
    return r && list ? { r, list } : undefined;
  };
  const getRepeat = (id: number) => rowToRepeat(db, db.prepare('SELECT * FROM todo_repeats WHERE id = ?').get(id) as RepeatRow);

  // Add what's due: now, every few minutes (so a new day is picked up soon after midnight), and on each change.
  const tick = () => addDueRepeats(db).forEach(changed);
  tick();
  const timer = setInterval(tick, 5 * 60_000);
  timer.unref();
  app.addHook('onClose', async () => clearInterval(timer));

  app.get<{ Params: { id: string } }>('/api/todo/lists/:id/repeats', auth, async (req, reply) => {
    const list = visibleList(Number(req.params.id), req.user!.id);
    if (!list) return notFound(reply);
    return { repeats: listRepeats(db, list.id) };
  });

  app.post<{ Params: { id: string }; Body: RepeatBody }>('/api/todo/lists/:id/repeats', auth, async (req, reply) => {
    const list = visibleList(Number(req.params.id), req.user!.id);
    if (!list) return notFound(reply);
    try {
      const b = req.body ?? {};
      const text = cleanText(b.text);
      const every = b.every === undefined ? 1 : cleanEvery(b.every);
      const unit = b.unit === undefined ? 'week' : cleanUnit(b.unit);
      const start = b.startDate === undefined ? localToday() : cleanDate(b.startDate);
      const afterDone = b.afterDone === undefined ? false : cleanAfterDone(b.afterDone);
      const assignee = b.assignedTo === undefined ? null : checkAssignee(db, b.assignedTo, list);
      const id = Number(
        db
          .prepare(
            `INSERT INTO todo_repeats (list_id, text, assigned_to, every, unit, start_date, after_done, created_by, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(list.id, text, assignee, every, unit, start, afterDone ? 1 : 0, req.user!.id, now()).lastInsertRowid,
      );
      addDueRepeats(db, localToday(), id); // starting today (or earlier) adds the first item right away
      changed(list);
      return reply.code(201).send({ repeat: getRepeat(id) });
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.patch<{ Params: { id: string }; Body: RepeatBody }>('/api/todo/repeats/:id', auth, async (req, reply) => {
    const found = visibleRepeat(Number(req.params.id), req.user!.id);
    if (!found) return notFound(reply);
    const { r, list } = found;
    try {
      const b = req.body ?? {};
      const next = {
        text: b.text === undefined ? r.text : cleanText(b.text),
        every: b.every === undefined ? r.every : cleanEvery(b.every),
        unit: b.unit === undefined ? r.unit : cleanUnit(b.unit),
        start: b.startDate === undefined ? r.start_date : cleanDate(b.startDate),
        afterDone: b.afterDone === undefined ? !!r.after_done : cleanAfterDone(b.afterDone),
        assignee: b.assignedTo === undefined ? r.assigned_to : checkAssignee(db, b.assignedTo, list),
      };
      db.transaction(() => {
        db.prepare('UPDATE todo_repeats SET text = ?, every = ?, unit = ?, start_date = ?, after_done = ?, assigned_to = ? WHERE id = ?').run(
          next.text,
          next.every,
          next.unit,
          next.start,
          next.afterDone ? 1 : 0,
          next.assignee,
          r.id,
        );
        // The open item it added follows the change, unless that item was changed by hand.
        db.prepare('UPDATE todo_items SET text = ? WHERE repeat_id = ? AND done_at IS NULL AND text = ?').run(next.text, r.id, r.text);
        db.prepare('UPDATE todo_items SET assigned_to = ? WHERE repeat_id = ? AND done_at IS NULL AND assigned_to IS ?').run(
          next.assignee,
          r.id,
          r.assigned_to,
        );
      })();
      addDueRepeats(db, localToday(), r.id);
      changed(list);
      return { repeat: getRepeat(r.id) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  /** Stops it repeating. Items it already added stay on the list. */
  app.delete<{ Params: { id: string } }>('/api/todo/repeats/:id', auth, async (req, reply) => {
    const found = visibleRepeat(Number(req.params.id), req.user!.id);
    if (!found) return notFound(reply);
    db.prepare('DELETE FROM todo_repeats WHERE id = ?').run(found.r.id);
    changed(found.list);
    return { ok: true };
  });
}
