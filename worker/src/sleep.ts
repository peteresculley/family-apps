import { requirePerson } from './auth.js';
import type { DB } from './db.js';
import { notFound, readBody, type App, type Services } from './http.js';
import { HttpError, now, personIds } from './store.js';

// Sleep tracking, shared by every person (not bots). The children are the Family app's (family.ts) members with relationship
// 'child'; they are added, changed and removed there. A sleep runs from start_at (fell asleep) to end_at (woke up); end_at is null
// while the child is asleep. Times are epoch ms; all day-based analysis happens in the browser,
// in the viewer's time zone.
//
// A sleep can have resettles: moments when the child half woke and was settled again. They are only marks; the sleep
// runs on through them. A wake-up logged too early becomes one with POST …/resettled, which opens the sleep again.

const MAX_NOTE = 500;
const DAY = 86_400_000;
const MIN = 60_000;
/** Sleeps longer than this are almost certainly a forgotten "woke up". */
const MAX_SLEEP_MS = 24 * 60 * 60 * 1000;

export interface ChildDTO {
  id: number;
  name: string;
  birthDate: string | null;
  createdAt: number;
}

export interface SleepDTO {
  id: number;
  childId: number;
  startAt: number;
  endAt: number | null;
  note: string;
  createdBy: number | null;
  /** When the wake light was switched on for this sleep (wakeLight.ts), else null. */
  wakeLightAt: number | null;
  /** Oldest first. */
  resettles: ResettleDTO[];
}

export interface ResettleDTO {
  id: number;
  at: number;
}

const rowToSleep = (r: any, resettles: ResettleDTO[]): SleepDTO => ({
  id: r.id,
  childId: r.child_id,
  startAt: r.start_at,
  endAt: r.end_at,
  note: r.note,
  createdBy: r.created_by,
  wakeLightAt: r.wake_pressed_at ?? null,
  resettles,
});

/** Oldest child first. */
export function listChildren(db: DB): ChildDTO[] {
  const rows = db.prepare(`SELECT * FROM family_members WHERE relationship = 'child' ORDER BY birth_date IS NULL, birth_date, id`).all() as any[];
  return rows.map((r) => ({ id: r.id, name: r.name, birthDate: r.birth_date, createdAt: r.created_at }));
}

const childExists = (db: DB, id: number) => !!db.prepare(`SELECT 1 FROM family_members WHERE id = ? AND relationship = 'child'`).get(id);

/** Sleeps that overlap [from, to), oldest first. An ongoing sleep overlaps everything after its start. */
export function listSleeps(db: DB, childId: number, from: number, to: number): SleepDTO[] {
  const range = 's.child_id = ? AND s.start_at < ? AND (s.end_at IS NULL OR s.end_at > ?)';
  const resettles = new Map<number, ResettleDTO[]>();
  const marks = db
    .prepare(`SELECT r.id, r.sleep_id, r.at FROM resettles r JOIN sleeps s ON s.id = r.sleep_id WHERE ${range} ORDER BY r.at, r.id`)
    .all(childId, to, from) as any[];
  for (const m of marks) {
    if (!resettles.has(m.sleep_id)) resettles.set(m.sleep_id, []);
    resettles.get(m.sleep_id)!.push({ id: m.id, at: m.at });
  }
  const rows = db.prepare(`SELECT s.* FROM sleeps s WHERE ${range} ORDER BY s.start_at`).all(childId, to, from) as any[];
  return rows.map((r) => rowToSleep(r, resettles.get(r.id) ?? []));
}

function getSleep(db: DB, id: number): SleepDTO | null {
  const r = db.prepare('SELECT * FROM sleeps WHERE id = ?').get(id);
  return r ? rowToSleep(r, db.prepare('SELECT id, at FROM resettles WHERE sleep_id = ? ORDER BY at, id').all(id) as any[]) : null;
}

/** Throws unless [startAt, endAt) is a sensible sleep that doesn't overlap another of the same child. */
function validateSleep(db: DB, childId: number, startAt: number, endAt: number | null, ignoreId: number | null) {
  const t = now();
  if (startAt > t + 60_000) throw new HttpError(400, 'Sleep cannot start in the future');
  if (endAt !== null) {
    if (endAt <= startAt) throw new HttpError(400, 'Wake time must be after the sleep time');
    if (endAt > t + 60_000) throw new HttpError(400, 'Wake time cannot be in the future');
    if (endAt - startAt > MAX_SLEEP_MS) throw new HttpError(400, 'A sleep cannot be longer than 24 hours');
  }
  const clash = db
    .prepare(
      `SELECT start_at, end_at FROM sleeps
       WHERE child_id = ? AND id IS NOT ? AND start_at < ? AND (end_at IS NULL OR end_at > ?)
       LIMIT 1`,
    )
    .get(childId, ignoreId, endAt ?? Number.MAX_SAFE_INTEGER, startAt) as { start_at: number; end_at: number | null } | undefined;
  if (clash)
    throw new HttpError(409, clash.end_at === null ? 'Already asleep: log the wake-up first' : 'Overlaps another sleep');
}

/**
 * Throws if a resettling would lie outside the sleep. A minute of slack at both ends: times edited by hand are whole
 * minutes, the ones from the buttons aren't.
 */
function checkResettle(at: number, startAt: number, endAt: number | null) {
  if (at < startAt - MIN) throw new HttpError(400, 'A resettling must be after the child fell asleep');
  if (endAt !== null && at > endAt + MIN) throw new HttpError(400, 'A resettling must be before the child woke up');
  if (at > now() + MIN) throw new HttpError(400, 'A resettling cannot be in the future');
}

const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;

function parseNote(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') throw new HttpError(400, 'Note must be text');
  if (v.length > MAX_NOTE) throw new HttpError(400, 'Note is too long');
  return v.trim();
}

export function registerSleepRoutes(app: App, s: Services) {
  const { db, hub } = s;
  const auth = requirePerson(s);
  const changed = (childId: number) => hub.publish(personIds(db), { type: 'sleep.changed', childId });
  const childOf = (sleepId: number) =>
    (db.prepare('SELECT child_id FROM sleeps WHERE id = ?').get(sleepId) as { child_id: number } | undefined)?.child_id;

  app.get('/api/sleep/children', auth, (c) => c.json({ children: listChildren(db) }));

  // Each child now, for the Android app's home screen widget (SleepWidget.java): asleep or awake, since when (null = nothing logged).
  app.get('/api/sleep/status', auth, (c) => {
    const last = db.prepare('SELECT start_at, end_at FROM sleeps WHERE child_id = ? ORDER BY end_at IS NULL DESC, end_at DESC LIMIT 1');
    const children = listChildren(db).map(({ id, name }) => {
      const s = last.get(id) as { start_at: number; end_at: number | null } | undefined;
      const asleep = !!s && s.end_at === null;
      return { id, name, asleep, since: s ? (s.end_at ?? s.start_at) : null };
    });
    return c.json({ children });
  });

  app.get(
    '/api/sleep/children/:id/sleeps',
    auth,
    (c) => {
      const id = Number(c.req.param('id'));
      if (!childExists(db, id)) return notFound(c);
      const to = Number(c.req.query('to')) || now() + DAY;
      const from = Number(c.req.query('from')) || to - 31 * DAY;
      if (to - from > 400 * DAY) return c.json({ error: 'Range too long' }, 400);
      return c.json({ sleeps: listSleeps(db, id, from, to) });
    },
  );

  app.post(
    '/api/sleep/children/:id/sleeps',
    auth,
    async (c) => {
      const body = await readBody<{ startAt?: number; endAt?: number | null; note?: string }>(c);
      const childId = Number(c.req.param('id'));
      if (!childExists(db, childId)) return notFound(c);
      const b = body;
      if (!isTime(b.startAt)) throw new HttpError(400, 'startAt is required');
      if (b.endAt != null && !isTime(b.endAt)) throw new HttpError(400, 'endAt must be a time');
      const endAt = b.endAt ?? null;
      const note = parseNote(b.note);
      const id = db.transaction(() => {
        validateSleep(db, childId, b.startAt!, endAt, null);
        return Number(
          db
            .prepare('INSERT INTO sleeps (child_id, start_at, end_at, note, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)')
            .run(childId, b.startAt, endAt, note, c.var.user.id, now()).lastInsertRowid,
        );
      })();
      changed(childId);
      return c.json({ sleep: getSleep(db, id) }, 201);
    },
  );

  app.patch(
    '/api/sleep/sleeps/:id',
    auth,
    async (c) => {
      const body = await readBody<{ startAt?: number; endAt?: number | null; note?: string }>(c);
      const id = Number(c.req.param('id'));
      const childId = childOf(id);
      if (!childId || !childExists(db, childId)) return notFound(c);
      const cur = getSleep(db, id)!;
      const b = body;
      if (b.startAt !== undefined && !isTime(b.startAt)) throw new HttpError(400, 'startAt must be a time');
      if (b.endAt != null && !isTime(b.endAt)) throw new HttpError(400, 'endAt must be a time');
      const startAt = b.startAt ?? cur.startAt;
      const endAt = b.endAt === undefined ? cur.endAt : b.endAt;
      const note = b.note === undefined ? cur.note : parseNote(b.note);
      db.transaction(() => {
        validateSleep(db, childId, startAt, endAt, id);
        for (const r of cur.resettles) checkResettle(r.at, startAt, endAt);
        db.prepare('UPDATE sleeps SET start_at = ?, end_at = ?, note = ? WHERE id = ?').run(startAt, endAt, note, id);
      })();
      changed(childId);
      return c.json({ sleep: getSleep(db, id) });
    },
  );

  /** Woke up now, from the button on the cameras. Nothing changes if the wake-up was already logged. */
  app.post('/api/sleep/sleeps/:id/woke-up', auth, (c) => {
    const id = Number(c.req.param('id'));
    const childId = childOf(id);
    if (!childId || !childExists(db, childId)) return notFound(c);
    const cur = getSleep(db, id)!;
    if (cur.endAt === null) {
      const t = now();
      validateSleep(db, childId, cur.startAt, t, id);
      db.prepare('UPDATE sleeps SET end_at = ? WHERE id = ?').run(t, id);
      changed(childId);
    }
    return c.json({ sleep: getSleep(db, id) });
  });

  /** The child didn't really wake up: the sleep goes on, and its end becomes a resettling. */
  app.post('/api/sleep/sleeps/:id/resettled', auth, (c) => {
    const id = Number(c.req.param('id'));
    const childId = childOf(id);
    if (!childId || !childExists(db, childId)) return notFound(c);
    db.transaction(() => {
      const cur = getSleep(db, id)!;
      if (cur.endAt === null) throw new HttpError(409, 'Already back asleep');
      const later = db.prepare('SELECT 1 FROM sleeps WHERE child_id = ? AND start_at > ?').get(childId, cur.startAt);
      if (later) throw new HttpError(409, 'There is a later sleep');
      db.prepare('UPDATE sleeps SET end_at = NULL WHERE id = ?').run(id);
      db.prepare('INSERT INTO resettles (sleep_id, at, created_by, created_at) VALUES (?, ?, ?, ?)').run(id, cur.endAt, c.var.user.id, now());
    })();
    changed(childId);
    return c.json({ sleep: getSleep(db, id) });
  });

  app.post('/api/sleep/sleeps/:id/resettles', auth, async (c) => {
    const { at } = await readBody<{ at?: number }>(c);
    const id = Number(c.req.param('id'));
    const childId = childOf(id);
    if (!childId || !childExists(db, childId)) return notFound(c);
    if (!isTime(at)) throw new HttpError(400, 'at is required');
    const cur = getSleep(db, id)!;
    checkResettle(at, cur.startAt, cur.endAt);
    db.prepare('INSERT INTO resettles (sleep_id, at, created_by, created_at) VALUES (?, ?, ?, ?)').run(id, at, c.var.user.id, now());
    changed(childId);
    return c.json({ sleep: getSleep(db, id) }, 201);
  });

  const sleepOfResettle = (id: number) => {
    const r = db.prepare('SELECT sleep_id FROM resettles WHERE id = ?').get(id) as { sleep_id: number } | undefined;
    return r ? getSleep(db, r.sleep_id) : null;
  };

  app.patch('/api/sleep/resettles/:id', auth, async (c) => {
    const { at } = await readBody<{ at?: number }>(c);
    const id = Number(c.req.param('id'));
    const sleep = sleepOfResettle(id);
    if (!sleep || !childExists(db, sleep.childId)) return notFound(c);
    if (!isTime(at)) throw new HttpError(400, 'at is required');
    checkResettle(at, sleep.startAt, sleep.endAt);
    db.prepare('UPDATE resettles SET at = ? WHERE id = ?').run(at, id);
    changed(sleep.childId);
    return c.json({ sleep: getSleep(db, sleep.id) });
  });

  app.delete('/api/sleep/resettles/:id', auth, (c) => {
    const id = Number(c.req.param('id'));
    const sleep = sleepOfResettle(id);
    if (!sleep || !childExists(db, sleep.childId)) return notFound(c);
    db.prepare('DELETE FROM resettles WHERE id = ?').run(id);
    changed(sleep.childId);
    return c.json({ sleep: getSleep(db, sleep.id) });
  });

  app.delete('/api/sleep/sleeps/:id', auth, (c) => {
    const id = Number(c.req.param('id'));
    const childId = childOf(id);
    if (!childId || !childExists(db, childId)) return notFound(c);
    db.prepare('DELETE FROM sleeps WHERE id = ?').run(id);
    changed(childId);
    return c.json({ ok: true });
  });
}
