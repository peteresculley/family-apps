import { requireHuman, requirePerson } from './auth.js';
import type { DB } from './db.js';
import { notFound, readBody, type App, type Services } from './http.js';
import { HttpError, now, personIds } from './store.js';

// The Family app: the family's people, children and adults. Other apps use this list: Sleep tracks its children.
// Every person sees and changes it (there are no admins yet); bots don't see it, AI assistants only read it.
// Deleting a child deletes their sleep log too.

const MAX_NAME = 60;

export type MemberKind = 'child' | 'adult';

export interface MemberDTO {
  id: number;
  name: string;
  kind: MemberKind;
  birthDate: string | null;
  /** The sign-in of this person (adults), else null. */
  userId: number | null;
  createdAt: number;
}

const toMember = (r: any): MemberDTO => ({
  id: r.id,
  name: r.name,
  kind: r.kind,
  birthDate: r.birth_date,
  userId: r.user_id,
  createdAt: r.created_at,
});

/** Adults first, then children; oldest first. */
export function listMembers(db: DB, kind?: MemberKind): MemberDTO[] {
  return (
    db
      .prepare(
        `SELECT * FROM family_members WHERE ? IS NULL OR kind = ?
         ORDER BY kind = 'child', birth_date IS NULL, birth_date, id`,
      )
      .all(kind ?? null, kind ?? null) as any[]
  ).map(toMember);
}

function parseName(v: unknown): string {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s) throw new HttpError(400, 'Name is empty');
  if (s.length > MAX_NAME) throw new HttpError(400, 'Name is too long');
  return s;
}

function parseBirthDate(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v)))
    throw new HttpError(400, 'Birth date must be YYYY-MM-DD');
  return v;
}

function parseKind(v: unknown): MemberKind {
  if (v !== 'child' && v !== 'adult') throw new HttpError(400, 'kind must be child or adult');
  return v;
}

function parseUser(db: DB, v: unknown): number | null {
  if (v === null || v === undefined) return null;
  if (!Number.isInteger(v) || !db.prepare('SELECT 1 FROM users WHERE id = ? AND is_bot = 0').get(v)) throw new HttpError(400, 'No such account');
  return v as number;
}

export function registerFamilyRoutes(app: App, s: Services) {
  const { db, hub } = s;
  const read = requirePerson(s);
  const write = requireHuman(s);
  const get = (id: number) => db.prepare('SELECT * FROM family_members WHERE id = ?').get(id) as any;
  // Sleep shows the children, so it hears about changes too.
  const changed = (id: number) => {
    hub.publish(personIds(db), { type: 'family.changed' });
    hub.publish(personIds(db), { type: 'sleep.changed', childId: id });
  };

  app.get('/api/family/members', read, (c) => c.json({ members: listMembers(db) }));

  type Body = { name?: unknown; kind?: unknown; birthDate?: unknown; userId?: unknown };

  app.post('/api/family/members', write, async (c) => {
    const b = await readBody<Body>(c);
    const kind = parseKind(b.kind);
    const id = Number(
      db
        .prepare('INSERT INTO family_members (name, kind, birth_date, user_id, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(parseName(b.name), kind, parseBirthDate(b.birthDate), kind === 'adult' ? parseUser(db, b.userId) : null, now()).lastInsertRowid,
    );
    changed(id);
    return c.json({ member: toMember(get(id)) }, 201);
  });

  app.patch('/api/family/members/:id', write, async (c) => {
    const b = await readBody<Body>(c);
    const cur = get(Number(c.req.param('id')));
    if (!cur) return notFound(c);
    const kind = b.kind === undefined ? cur.kind : parseKind(b.kind);
    if (kind === 'adult' && cur.kind === 'child' && db.prepare('SELECT 1 FROM sleeps WHERE child_id = ?').get(cur.id))
      throw new HttpError(409, `${cur.name} has a sleep log: an adult can't have one`);
    const name = b.name === undefined ? cur.name : parseName(b.name);
    const birthDate = b.birthDate === undefined ? cur.birth_date : parseBirthDate(b.birthDate);
    const userId = kind === 'child' ? null : b.userId === undefined ? cur.user_id : parseUser(db, b.userId);
    db.prepare('UPDATE family_members SET name = ?, kind = ?, birth_date = ?, user_id = ? WHERE id = ?').run(name, kind, birthDate, userId, cur.id);
    if (kind === 'adult') db.prepare('UPDATE family_members SET wake_device_id = NULL WHERE id = ?').run(cur.id);
    changed(cur.id);
    return c.json({ member: toMember(get(cur.id)) });
  });

  app.delete('/api/family/members/:id', write, (c) => {
    const cur = get(Number(c.req.param('id')));
    if (!cur) return notFound(c);
    db.prepare('DELETE FROM family_members WHERE id = ?').run(cur.id);
    changed(cur.id);
    return c.json({ ok: true });
  });
}
