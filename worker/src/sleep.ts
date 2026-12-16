import { requireHuman, requirePerson } from './auth.js';
import type { DB } from './db.js';
import { notFound, readBody, type App, type Services } from './http.js';
import { HttpError, now, personIds } from './store.js';

// Sleep tracking, shared by every person (not bots). A sleep runs from start_at (fell asleep) to end_at (woke up); end_at is null
// while the child is asleep. Times are epoch ms; all day-based analysis happens in the browser,
// in the viewer's time zone.

const MAX_NAME = 60;
const MAX_NOTE = 500;
const DAY = 86_400_000;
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
}

const rowToSleep = (r: any): SleepDTO => ({
  id: r.id,
  childId: r.child_id,
  startAt: r.start_at,
  endAt: r.end_at,
  note: r.note,
  createdBy: r.created_by,
  wakeLightAt: r.wake_pressed_at ?? null,
});

/** Oldest child first. */
export function listChildren(db: DB): ChildDTO[] {
  const rows = db.prepare('SELECT * FROM children ORDER BY birth_date IS NULL, birth_date, id').all() as any[];
  return rows.map((r) => ({ id: r.id, name: r.name, birthDate: r.birth_date, createdAt: r.created_at }));
}

const childExists = (db: DB, id: number) => !!db.prepare('SELECT 1 FROM children WHERE id = ?').get(id);

/** Sleeps that overlap [from, to), oldest first. An ongoing sleep overlaps everything after its start. */
export function listSleeps(db: DB, childId: number, from: number, to: number): SleepDTO[] {
  return (
    db
      .prepare(
        `SELECT * FROM sleeps WHERE child_id = ? AND start_at < ? AND (end_at IS NULL OR end_at > ?)
         ORDER BY start_at`,
      )
      .all(childId, to, from) as any[]
  ).map(rowToSleep);
}

function getSleep(db: DB, id: number): SleepDTO | null {
  const r = db.prepare('SELECT * FROM sleeps WHERE id = ?').get(id);
  return r ? rowToSleep(r) : null;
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

const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;

function parseBirthDate(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v)))
    throw new HttpError(400, 'Birth date must be YYYY-MM-DD');
  return v;
}

function parseName(v: unknown): string {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s) throw new HttpError(400, 'Name is empty');
  if (s.length > MAX_NAME) throw new HttpError(400, 'Name is too long');
  return s;
}

function parseNote(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') throw new HttpError(400, 'Note must be text');
  if (v.length > MAX_NOTE) throw new HttpError(400, 'Note is too long');
  return v.trim();
}

export interface CameraDTO {
  slot: 1 | 2;
  name: string;
  /** RTSP address including the camera's password, or '' if not set up. */
  url: string;
}

const MAX_CAMERA_URL = 500;

/** Always both cameras, set up or not. */
export function listCameras(db: DB): CameraDTO[] {
  const rows = db.prepare('SELECT slot, name, url FROM cameras').all() as { slot: 1 | 2; name: string; url: string }[];
  return ([1, 2] as const).map((slot) => {
    const r = rows.find((x) => x.slot === slot);
    return { slot, name: r?.name ?? `Camera ${slot}`, url: r?.url ?? '' };
  });
}

function parseCameraUrl(v: unknown): string {
  const s = typeof v === 'string' ? v.trim() : '';
  if (s && !/^rtsp:\/\/\S+$/i.test(s)) throw new HttpError(400, 'The camera address must start with rtsp://');
  if (s.length > MAX_CAMERA_URL) throw new HttpError(400, 'Camera address is too long');
  return s;
}

export function registerSleepRoutes(app: App, s: Services) {
  const { db, hub } = s;
  const auth = requirePerson(s);
  const changed = (childId: number) => hub.publish(personIds(db), { type: 'sleep.changed', childId });
  const childOf = (sleepId: number) =>
    (db.prepare('SELECT child_id FROM sleeps WHERE id = ?').get(sleepId) as { child_id: number } | undefined)?.child_id;

  app.get('/api/sleep/children', auth, (c) => c.json({ children: listChildren(db) }));

  // The camera addresses hold the cameras' passwords, so AI assistants (OAuth tokens) don't get them.
  const cameraAuth = requireHuman(s);

  app.get('/api/sleep/cameras', cameraAuth, (c) => c.json({ cameras: listCameras(db) }));

  app.put(
    '/api/sleep/cameras/:slot',
    cameraAuth,
    async (c) => {
      const body = await readBody<{ name?: string; url?: string }>(c);
      const slot = Number(c.req.param('slot'));
      if (slot !== 1 && slot !== 2) return notFound(c);
      const name = parseName(body.name);
      const url = parseCameraUrl(body.url);
      db.prepare(
        `INSERT INTO cameras (slot, name, url, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (slot) DO UPDATE SET name = excluded.name, url = excluded.url, updated_at = excluded.updated_at`,
      ).run(slot, name, url, now());
      hub.publish(personIds(db), { type: 'cameras.changed' });
      return c.json({ cameras: listCameras(db) });
    },
  );

  app.post(
    '/api/sleep/children',
    auth,
    async (c) => {
      const body = await readBody<{ name?: string; birthDate?: string | null }>(c);
      const name = parseName(body.name);
      const birthDate = parseBirthDate(body.birthDate);
      const id = Number(
        db.prepare('INSERT INTO children (name, birth_date, created_at) VALUES (?, ?, ?)').run(name, birthDate, now()).lastInsertRowid,
      );
      changed(id);
      return c.json({ child: listChildren(db).find((c) => c.id === id) }, 201);
    },
  );

  app.patch(
    '/api/sleep/children/:id',
    auth,
    async (c) => {
      const body = await readBody<{ name?: string; birthDate?: string | null }>(c);
      const id = Number(c.req.param('id'));
      if (!childExists(db, id)) return notFound(c);
      const b = body;
      if (b.name !== undefined) db.prepare('UPDATE children SET name = ? WHERE id = ?').run(parseName(b.name), id);
      if (b.birthDate !== undefined) db.prepare('UPDATE children SET birth_date = ? WHERE id = ?').run(parseBirthDate(b.birthDate), id);
      changed(id);
      return c.json({ child: listChildren(db).find((c) => c.id === id) });
    },
  );

  app.delete('/api/sleep/children/:id', auth, (c) => {
    const id = Number(c.req.param('id'));
    if (!childExists(db, id)) return notFound(c);
    db.prepare('DELETE FROM children WHERE id = ?').run(id);
    changed(id);
    return c.json({ ok: true });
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
        db.prepare('UPDATE sleeps SET start_at = ?, end_at = ?, note = ? WHERE id = ?').run(startAt, endAt, note, id);
      })();
      changed(childId);
      return c.json({ sleep: getSleep(db, id) });
    },
  );

  app.delete('/api/sleep/sleeps/:id', auth, (c) => {
    const id = Number(c.req.param('id'));
    const childId = childOf(id);
    if (!childId || !childExists(db, childId)) return notFound(c);
    db.prepare('DELETE FROM sleeps WHERE id = ?').run(id);
    changed(childId);
    return c.json({ ok: true });
  });
}
