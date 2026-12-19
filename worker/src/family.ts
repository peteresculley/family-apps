import { requireHuman, requirePerson } from './auth.js';
import type { DB } from './db.js';
import { notFound, readBody, type App, type Services } from './http.js';
import { HttpError, now, personIds } from './store.js';
import { isRelationship, relationshipOrder, RELATIONSHIPS, type Relationship } from '../../server/src/relationships.js';

// The Family app: the family's people, each with a relationship (server/src/relationships.ts). Other apps use this
// list: Sleep tracks the ones whose relationship is 'child' (our children).
// Every person sees and changes it (there are no admins yet); bots don't see it, AI assistants only read it.
// Deleting someone deletes their sleep log too.

const MAX_NAME = 60;

export interface MemberDTO {
  id: number;
  name: string;
  relationship: Relationship;
  birthDate: string | null;
  /** The sign-in of this person, else null. */
  userId: number | null;
  createdAt: number;
}

const toMember = (r: any): MemberDTO => ({
  id: r.id,
  name: r.name,
  relationship: r.relationship,
  birthDate: r.birth_date,
  userId: r.user_id,
  createdAt: r.created_at,
});

/** In the order of RELATIONSHIPS, then oldest first. */
export function listMembers(db: DB): MemberDTO[] {
  return (db.prepare('SELECT * FROM family_members ORDER BY birth_date IS NULL, birth_date, id').all() as any[])
    .map(toMember)
    .sort((a, b) => relationshipOrder(a.relationship) - relationshipOrder(b.relationship));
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

function parseRelationship(v: unknown): Relationship {
  if (!isRelationship(v)) throw new HttpError(400, `relationship must be one of ${RELATIONSHIPS.map((r) => r.key).join(', ')}`);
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

  type Body = { name?: unknown; relationship?: unknown; birthDate?: unknown; userId?: unknown };

  app.post('/api/family/members', write, async (c) => {
    const b = await readBody<Body>(c);
    const id = Number(
      db
        .prepare('INSERT INTO family_members (name, relationship, birth_date, user_id, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(parseName(b.name), parseRelationship(b.relationship), parseBirthDate(b.birthDate), parseUser(db, b.userId), now()).lastInsertRowid,
    );
    changed(id);
    return c.json({ member: toMember(get(id)) }, 201);
  });

  app.patch('/api/family/members/:id', write, async (c) => {
    const b = await readBody<Body>(c);
    const cur = get(Number(c.req.param('id')));
    if (!cur) return notFound(c);
    const relationship = b.relationship === undefined ? cur.relationship : parseRelationship(b.relationship);
    if (relationship !== 'child' && cur.relationship === 'child' && db.prepare('SELECT 1 FROM sleeps WHERE child_id = ?').get(cur.id))
      throw new HttpError(409, `${cur.name} has a sleep log, so stays one of our children`);
    const name = b.name === undefined ? cur.name : parseName(b.name);
    const birthDate = b.birthDate === undefined ? cur.birth_date : parseBirthDate(b.birthDate);
    const userId = b.userId === undefined ? cur.user_id : parseUser(db, b.userId);
    db.prepare('UPDATE family_members SET name = ?, relationship = ?, birth_date = ?, user_id = ? WHERE id = ?').run(name, relationship, birthDate, userId, cur.id);
    // Only Sleep's children have a wake light.
    if (relationship !== 'child') db.prepare('UPDATE family_members SET wake_device_id = NULL WHERE id = ?').run(cur.id);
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
