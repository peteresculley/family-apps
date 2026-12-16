import { requirePerson } from './auth.js';
import type { DB } from './db.js';
import { notFound, readBody, type App, type Services } from './http.js';
import { localDate } from '../../server/src/localTime.js';
import { HttpError, now, personIds, placeAfter } from './store.js';
import { noteItemDone } from './todoRepeats.js';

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
  /** How many repeating items are set up on it. */
  repeatCount: number;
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
  /** The repeating item that added it, if any. */
  repeatId: number | null;
  createdAt: number;
}

// ---------- store ----------

const VISIBLE = '(l.owner_id IS NULL OR l.owner_id = ?)';

export function listLists(db: DB, userId: number): TodoListDTO[] {
  const rows = db
    .prepare(
      `SELECT l.*,
         (SELECT COUNT(*) FROM todo_items i WHERE i.list_id = l.id AND i.done_at IS NULL) AS open_count,
         (SELECT COUNT(*) FROM todo_items i WHERE i.list_id = l.id AND i.done_at IS NOT NULL) AS done_count,
         (SELECT COUNT(*) FROM todo_repeats r WHERE r.list_id = l.id) AS repeat_count
       FROM todo_lists l WHERE ${VISIBLE} ORDER BY l.created_at, l.id`,
    )
    .all(userId) as (ListRow & { open_count: number; done_count: number; repeat_count: number })[];
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    shared: r.owner_id === null,
    openCount: r.open_count,
    doneCount: r.done_count,
    repeatCount: r.repeat_count,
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
    repeatId: r.repeat_id,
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

export function registerTodoRoutes(app: App, s: Services) {
  const { db, hub } = s;
  const auth = requirePerson(s);
  /** Tell whoever can see the list (or could, before a change) to refetch it. */
  const changed = (list: Pick<ListRow, 'id' | 'owner_id'>, wasShared = false) =>
    hub.publish(list.owner_id === null || wasShared ? personIds(db) : [list.owner_id], { type: 'todo.changed', listId: list.id });
  /** The list an item is on, if this user can see it. */
  const listOfItem = (itemId: number, userId: number) => {
    const r = db.prepare('SELECT list_id FROM todo_items WHERE id = ?').get(itemId) as { list_id: number } | undefined;
    return r ? visibleList(db, r.list_id, userId) : undefined;
  };

  app.get('/api/todo/lists', auth, (c) => c.json({ lists: listLists(db, c.var.user.id) }));

  app.post('/api/todo/lists', auth, async (c) => {
    const body = await readBody<{ title?: string; shared?: boolean }>(c);
    const title = cleanText(body.title, MAX_TITLE, 'Title');
    const owner = body.shared ? null : c.var.user.id;
    const id = Number(
      db.prepare('INSERT INTO todo_lists (title, owner_id, created_at) VALUES (?, ?, ?)').run(title, owner, now()).lastInsertRowid,
    );
    changed({ id, owner_id: owner });
    return c.json({ list: listLists(db, c.var.user.id).find((l) => l.id === id) }, 201);
  });

  app.patch(
    '/api/todo/lists/:id',
    auth,
    async (c) => {
      const body = await readBody<{ title?: string; shared?: boolean }>(c);
      const list = visibleList(db, Number(c.req.param('id')), c.var.user.id);
      if (!list) return notFound(c);
      if (body.title !== undefined)
        db.prepare('UPDATE todo_lists SET title = ? WHERE id = ?').run(cleanText(body.title, MAX_TITLE, 'Title'), list.id);
      let owner = list.owner_id;
      // Making a shared list personal makes it yours: the others stop seeing it.
      if (typeof body.shared === 'boolean') {
        owner = body.shared ? null : c.var.user.id;
        db.prepare('UPDATE todo_lists SET owner_id = ? WHERE id = ?').run(owner, list.id);
        // On a personal list only the owner can be assigned.
        if (owner !== null) {
          db.prepare('UPDATE todo_items SET assigned_to = NULL WHERE list_id = ? AND assigned_to != ?').run(list.id, owner);
          db.prepare('UPDATE todo_repeats SET assigned_to = NULL WHERE list_id = ? AND assigned_to != ?').run(list.id, owner);
        }
      }
      changed({ id: list.id, owner_id: owner }, list.owner_id === null);
      return c.json({ list: listLists(db, c.var.user.id).find((l) => l.id === list.id) });
    },
  );

  app.delete('/api/todo/lists/:id', auth, (c) => {
    const list = visibleList(db, Number(c.req.param('id')), c.var.user.id);
    if (!list) return notFound(c);
    db.prepare('DELETE FROM todo_lists WHERE id = ?').run(list.id);
    changed(list);
    return c.json({ ok: true });
  });

  app.get('/api/todo/lists/:id/items', auth, (c) => {
    const list = visibleList(db, Number(c.req.param('id')), c.var.user.id);
    if (!list) return notFound(c);
    return c.json({ items: listItems(db, list.id) });
  });

  app.post('/api/todo/lists/:id/items', auth, async (c) => {
    const body = await readBody<{ text?: string }>(c);
    const list = visibleList(db, Number(c.req.param('id')), c.var.user.id);
    if (!list) return notFound(c);
    const text = cleanText(body.text, MAX_TEXT, 'Item');
    const { lastInsertRowid } = db
      .prepare(
        `INSERT INTO todo_items (list_id, text, created_by, created_at, position)
         VALUES (?, ?, ?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM todo_items WHERE list_id = ?))`,
      )
      .run(list.id, text, c.var.user.id, now(), list.id);
    changed(list);
    return c.json({ item: getItem(db, Number(lastInsertRowid)) }, 201);
  });

  app.patch(
    '/api/todo/items/:id',
    auth,
    async (c) => {
      const body = await readBody<{ text?: string; done?: boolean; assignedTo?: number | null }>(c);
      const id = Number(c.req.param('id'));
      const list = listOfItem(id, c.var.user.id);
      if (!list) return notFound(c);
      const assignee = body.assignedTo === undefined ? undefined : checkAssignee(db, body.assignedTo, list);
      if (body.text !== undefined)
        db.prepare('UPDATE todo_items SET text = ? WHERE id = ?').run(cleanText(body.text, MAX_TEXT, 'Item'), id);
      if (body.done === true) noteItemDone(db, id, localDate(now(), s.tz));
      if (body.done === true) db.prepare('UPDATE todo_items SET done_at = COALESCE(done_at, ?) WHERE id = ?').run(now(), id);
      if (body.done === false) db.prepare('UPDATE todo_items SET done_at = NULL WHERE id = ?').run(id);
      if (assignee !== undefined) db.prepare('UPDATE todo_items SET assigned_to = ? WHERE id = ?').run(assignee, id);
      changed(list);
      return c.json({ item: getItem(db, id) });
    },
  );

  /** Reorders: puts the item just after `afterId` (an open item on the same list), or first when it's null. */
  app.post('/api/todo/items/:id/move', auth, async (c) => {
    const body = await readBody<{ afterId?: number | null }>(c);
    const id = Number(c.req.param('id'));
    const list = listOfItem(id, c.var.user.id);
    if (!list) return notFound(c);
    const afterId = body.afterId ?? null;
    if (afterId !== null && typeof afterId !== 'number') throw new HttpError(400, 'afterId must be an item id or null');
    placeAfter(db, 'todo_items', { where: 'list_id = ? AND done_at IS NULL', params: [list.id] }, id, afterId);
    changed(list);
    return c.json({ item: getItem(db, id) });
  });

  app.delete('/api/todo/items/:id', auth, (c) => {
    const id = Number(c.req.param('id'));
    const list = listOfItem(id, c.var.user.id);
    if (!list) return notFound(c);
    noteItemDone(db, id, localDate(now(), s.tz));
    db.prepare('DELETE FROM todo_items WHERE id = ?').run(id);
    changed(list);
    return c.json({ ok: true });
  });

  app.post('/api/todo/lists/:id/clear-done', auth, (c) => {
    const list = visibleList(db, Number(c.req.param('id')), c.var.user.id);
    if (!list) return notFound(c);
    const { changes } = db.prepare('DELETE FROM todo_items WHERE list_id = ? AND done_at IS NOT NULL').run(list.id);
    changed(list);
    return c.json({ removed: changes });
  });
}
