import type { FastifyInstance, FastifyReply } from 'fastify';
import { requirePerson } from './auth.js';
import type { DB } from './db.js';
import type { Hub } from './hub.js';
import { HttpError, now, personIds } from './store.js';

// To-do lists are either shared (everyone can see and change them) or personal (only the owner).

const MAX_TITLE = 100;
const MAX_TEXT = 500;

interface ListRow {
  id: number;
  title: string;
  owner_id: number | null;
  created_at: number;
}

export interface TodoListDTO {
  id: number;
  title: string;
  shared: boolean;
  openCount: number;
  doneCount: number;
  createdAt: number;
}

export interface TodoItemDTO {
  id: number;
  listId: number;
  text: string;
  done: boolean;
  doneAt: number | null;
  createdBy: number | null;
  /** The person the item is assigned to, if any. */
  assignedTo: number | null;
  /** Sort key for open items (lowest first); items can be dragged into any order. */
  position: number;
  createdAt: number;
}

// ---------- store ----------

const VISIBLE = '(l.owner_id IS NULL OR l.owner_id = ?)';

export function listLists(db: DB, userId: number): TodoListDTO[] {
  const rows = db
    .prepare(
      `SELECT l.*,
         (SELECT COUNT(*) FROM todo_items i WHERE i.list_id = l.id AND i.done_at IS NULL) AS open_count,
         (SELECT COUNT(*) FROM todo_items i WHERE i.list_id = l.id AND i.done_at IS NOT NULL) AS done_count
       FROM todo_lists l WHERE ${VISIBLE} ORDER BY l.created_at, l.id`,
    )
    .all(userId) as (ListRow & { open_count: number; done_count: number })[];
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    shared: r.owner_id === null,
    openCount: r.open_count,
    doneCount: r.done_count,
    createdAt: r.created_at,
  }));
}

/** The list, if this user can see it. */
function visibleList(db: DB, listId: number, userId: number): ListRow | undefined {
  return db.prepare(`SELECT * FROM todo_lists l WHERE id = ? AND ${VISIBLE}`).get(listId, userId) as ListRow | undefined;
}

function rowToItem(r: any): TodoItemDTO {
  return {
    id: r.id,
    listId: r.list_id,
    text: r.text,
    done: r.done_at !== null,
    doneAt: r.done_at,
    createdBy: r.created_by,
    assignedTo: r.assigned_to,
    position: r.position,
    createdAt: r.created_at,
  };
}

/** Open items in their manual order (new ones go last), then done items most recently done first. */
export function listItems(db: DB, listId: number): TodoItemDTO[] {
  return (
    db
      .prepare(
        `SELECT * FROM todo_items WHERE list_id = ?
         ORDER BY done_at IS NOT NULL, CASE WHEN done_at IS NULL THEN position END, CASE WHEN done_at IS NULL THEN id END, done_at DESC`,
      )
      .all(listId) as any[]
  ).map(rowToItem);
}

/**
 * Moves an item to just after another open item on its list (or to the top when afterId is null), by giving it a
 * position halfway between its new neighbours. When those get too close, the list is renumbered first.
 */
function moveItem(db: DB, id: number, listId: number, afterId: number | null) {
  db.transaction(() => {
    const open = () =>
      db
        .prepare('SELECT id, position FROM todo_items WHERE list_id = ? AND done_at IS NULL AND id != ? ORDER BY position, id')
        .all(listId, id) as { id: number; position: number }[];
    let rows = open();
    const at = afterId === null ? -1 : rows.findIndex((r) => r.id === afterId);
    if (at === -1 && afterId !== null) throw new HttpError(400, 'That item isn’t open on this list');
    const between = () => {
      const prev = at >= 0 ? rows[at].position : null;
      const next = at + 1 < rows.length ? rows[at + 1].position : null;
      if (prev === null && next === null) return { pos: 1, ok: true };
      if (prev === null) return { pos: next! - 1, ok: true };
      if (next === null) return { pos: prev + 1, ok: true };
      return { pos: (prev + next) / 2, ok: next - prev > 1e-6 };
    };
    let { pos, ok } = between();
    if (!ok) {
      const renumber = db.prepare('UPDATE todo_items SET position = ? WHERE id = ?');
      rows.forEach((r, n) => renumber.run(n + 1, r.id));
      rows = open();
      pos = between().pos;
    }
    db.prepare('UPDATE todo_items SET position = ? WHERE id = ?').run(pos, id);
  })();
}

function getItem(db: DB, id: number) {
  const r = db.prepare('SELECT * FROM todo_items WHERE id = ?').get(id);
  return r ? rowToItem(r) : null;
}

// ---------- routes ----------

function cleanText(v: unknown, max: number, what: string): string {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s) throw new HttpError(400, `${what} is empty`);
  if (s.length > max) throw new HttpError(400, `${what} is too long`);
  return s;
}

/** An assignee must be a person who can see the list: anyone for a shared list, only the owner for a personal one. */
function checkAssignee(db: DB, v: unknown, list: ListRow): number | null {
  if (v === null) return null;
  const ok =
    typeof v === 'number' &&
    (list.owner_id === null ? personIds(db).includes(v) : v === list.owner_id);
  if (!ok) throw new HttpError(400, 'Can’t assign to that person');
  return v;
}

export function registerTodoRoutes(app: FastifyInstance, db: DB, hub: Hub) {
  const auth = { preHandler: requirePerson(db) };
  /** Tell whoever can see the list (or could, before a change) to refetch it. */
  const changed = (list: Pick<ListRow, 'id' | 'owner_id'>, wasShared = false) =>
    hub.publish(list.owner_id === null || wasShared ? personIds(db) : [list.owner_id], { type: 'todo.changed', listId: list.id });
  const fail = (reply: FastifyReply, err: unknown) => {
    if (err instanceof HttpError) return reply.code(err.statusCode).send({ error: err.message });
    throw err;
  };
  const notFound = (reply: FastifyReply) => reply.code(404).send({ error: 'Not found' });
  /** The list an item is on, if this user can see it. */
  const listOfItem = (itemId: number, userId: number) => {
    const r = db.prepare('SELECT list_id FROM todo_items WHERE id = ?').get(itemId) as { list_id: number } | undefined;
    return r ? visibleList(db, r.list_id, userId) : undefined;
  };

  app.get('/api/todo/lists', auth, async (req) => ({ lists: listLists(db, req.user!.id) }));

  app.post<{ Body: { title?: string; shared?: boolean } }>('/api/todo/lists', auth, async (req, reply) => {
    try {
      const title = cleanText(req.body?.title, MAX_TITLE, 'Title');
      const owner = req.body?.shared ? null : req.user!.id;
      const id = Number(
        db.prepare('INSERT INTO todo_lists (title, owner_id, created_at) VALUES (?, ?, ?)').run(title, owner, now()).lastInsertRowid,
      );
      changed({ id, owner_id: owner });
      return reply.code(201).send({ list: listLists(db, req.user!.id).find((l) => l.id === id) });
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.patch<{ Params: { id: string }; Body: { title?: string; shared?: boolean } }>(
    '/api/todo/lists/:id',
    auth,
    async (req, reply) => {
      const list = visibleList(db, Number(req.params.id), req.user!.id);
      if (!list) return notFound(reply);
      try {
        if (req.body?.title !== undefined)
          db.prepare('UPDATE todo_lists SET title = ? WHERE id = ?').run(cleanText(req.body.title, MAX_TITLE, 'Title'), list.id);
        let owner = list.owner_id;
        // Making a shared list personal makes it yours: the others stop seeing it.
        if (typeof req.body?.shared === 'boolean') {
          owner = req.body.shared ? null : req.user!.id;
          db.prepare('UPDATE todo_lists SET owner_id = ? WHERE id = ?').run(owner, list.id);
          // On a personal list only the owner can be assigned.
          if (owner !== null)
            db.prepare('UPDATE todo_items SET assigned_to = NULL WHERE list_id = ? AND assigned_to != ?').run(list.id, owner);
        }
        changed({ id: list.id, owner_id: owner }, list.owner_id === null);
        return { list: listLists(db, req.user!.id).find((l) => l.id === list.id) };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.delete<{ Params: { id: string } }>('/api/todo/lists/:id', auth, async (req, reply) => {
    const list = visibleList(db, Number(req.params.id), req.user!.id);
    if (!list) return notFound(reply);
    db.prepare('DELETE FROM todo_lists WHERE id = ?').run(list.id);
    changed(list);
    return { ok: true };
  });

  app.get<{ Params: { id: string } }>('/api/todo/lists/:id/items', auth, async (req, reply) => {
    const list = visibleList(db, Number(req.params.id), req.user!.id);
    if (!list) return notFound(reply);
    return { items: listItems(db, list.id) };
  });

  app.post<{ Params: { id: string }; Body: { text?: string } }>('/api/todo/lists/:id/items', auth, async (req, reply) => {
    const list = visibleList(db, Number(req.params.id), req.user!.id);
    if (!list) return notFound(reply);
    try {
      const text = cleanText(req.body?.text, MAX_TEXT, 'Item');
      const { lastInsertRowid } = db
        .prepare(
          `INSERT INTO todo_items (list_id, text, created_by, created_at, position)
           VALUES (?, ?, ?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM todo_items WHERE list_id = ?))`,
        )
        .run(list.id, text, req.user!.id, now(), list.id);
      changed(list);
      return reply.code(201).send({ item: getItem(db, Number(lastInsertRowid)) });
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.patch<{ Params: { id: string }; Body: { text?: string; done?: boolean; assignedTo?: number | null } }>(
    '/api/todo/items/:id',
    auth,
    async (req, reply) => {
      const id = Number(req.params.id);
      const list = listOfItem(id, req.user!.id);
      if (!list) return notFound(reply);
      try {
        const assignee = req.body?.assignedTo === undefined ? undefined : checkAssignee(db, req.body.assignedTo, list);
        if (req.body?.text !== undefined)
          db.prepare('UPDATE todo_items SET text = ? WHERE id = ?').run(cleanText(req.body.text, MAX_TEXT, 'Item'), id);
        if (req.body?.done === true) db.prepare('UPDATE todo_items SET done_at = COALESCE(done_at, ?) WHERE id = ?').run(now(), id);
        if (req.body?.done === false) db.prepare('UPDATE todo_items SET done_at = NULL WHERE id = ?').run(id);
        if (assignee !== undefined) db.prepare('UPDATE todo_items SET assigned_to = ? WHERE id = ?').run(assignee, id);
        changed(list);
        return { item: getItem(db, id) };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  /** Reorders: puts the item just after `afterId` (an open item on the same list), or first when it's null. */
  app.post<{ Params: { id: string }; Body: { afterId?: number | null } }>('/api/todo/items/:id/move', auth, async (req, reply) => {
    const id = Number(req.params.id);
    const list = listOfItem(id, req.user!.id);
    if (!list) return notFound(reply);
    const afterId = req.body?.afterId ?? null;
    try {
      if (afterId !== null && typeof afterId !== 'number') throw new HttpError(400, 'afterId must be an item id or null');
      moveItem(db, id, list.id, afterId);
      changed(list);
      return { item: getItem(db, id) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.delete<{ Params: { id: string } }>('/api/todo/items/:id', auth, async (req, reply) => {
    const id = Number(req.params.id);
    const list = listOfItem(id, req.user!.id);
    if (!list) return notFound(reply);
    db.prepare('DELETE FROM todo_items WHERE id = ?').run(id);
    changed(list);
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/todo/lists/:id/clear-done', auth, async (req, reply) => {
    const list = visibleList(db, Number(req.params.id), req.user!.id);
    if (!list) return notFound(reply);
    const { changes } = db.prepare('DELETE FROM todo_items WHERE list_id = ? AND done_at IS NOT NULL').run(list.id);
    changed(list);
    return { removed: changes };
  });
}
