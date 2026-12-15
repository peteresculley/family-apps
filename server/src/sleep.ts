import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { requirePerson } from './auth.js';
import type { DB } from './db.js';
import type { Hub } from './hub.js';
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

export function registerSleepRoutes(app: FastifyInstance, db: DB, hub: Hub) {
  const auth = { preHandler: requirePerson(db) };
  const changed = (childId: number) => hub.publish(personIds(db), { type: 'sleep.changed', childId });
  const fail = (reply: FastifyReply, err: unknown) => {
    if (err instanceof HttpError) return reply.code(err.statusCode).send({ error: err.message });
    throw err;
  };
  const childOf = (sleepId: number) =>
    (db.prepare('SELECT child_id FROM sleeps WHERE id = ?').get(sleepId) as { child_id: number } | undefined)?.child_id;

  app.get('/api/sleep/children', auth, async () => ({ children: listChildren(db) }));

  // The camera addresses hold the cameras' passwords, so AI assistants (OAuth tokens) don't get them.
  const cameraAuth = {
    preHandler: [
      requirePerson(db),
      async (req: FastifyRequest, reply: FastifyReply) => {
        if (req.authMethod === 'oauth') return reply.code(403).send({ error: 'Not available to AI assistants' });
      },
    ],
  };

  app.get('/api/sleep/cameras', cameraAuth, async () => ({ cameras: listCameras(db) }));

  app.put<{ Params: { slot: string }; Body: { name?: string; url?: string } }>(
    '/api/sleep/cameras/:slot',
    cameraAuth,
    async (req, reply) => {
      const slot = Number(req.params.slot);
      if (slot !== 1 && slot !== 2) return reply.code(404).send({ error: 'Not found' });
      try {
        const name = parseName(req.body?.name);
        const url = parseCameraUrl(req.body?.url);
        db.prepare(
          `INSERT INTO cameras (slot, name, url, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (slot) DO UPDATE SET name = excluded.name, url = excluded.url, updated_at = excluded.updated_at`,
        ).run(slot, name, url, now());
        hub.publish(personIds(db), { type: 'cameras.changed' });
        return { cameras: listCameras(db) };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Body: { name?: string; birthDate?: string | null } }>(
    '/api/sleep/children',
    auth,
    async (req, reply) => {
      try {
        const name = parseName(req.body?.name);
        const birthDate = parseBirthDate(req.body?.birthDate);
        const id = Number(
          db.prepare('INSERT INTO children (name, birth_date, created_at) VALUES (?, ?, ?)').run(name, birthDate, now()).lastInsertRowid,
        );
        changed(id);
        return reply.code(201).send({ child: listChildren(db).find((c) => c.id === id) });
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.patch<{ Params: { id: string }; Body: { name?: string; birthDate?: string | null } }>(
    '/api/sleep/children/:id',
    auth,
    async (req, reply) => {
      const id = Number(req.params.id);
      if (!childExists(db, id)) return reply.code(404).send({ error: 'Not found' });
      try {
        const b = req.body ?? {};
        if (b.name !== undefined) db.prepare('UPDATE children SET name = ? WHERE id = ?').run(parseName(b.name), id);
        if (b.birthDate !== undefined) db.prepare('UPDATE children SET birth_date = ? WHERE id = ?').run(parseBirthDate(b.birthDate), id);
        changed(id);
        return { child: listChildren(db).find((c) => c.id === id) };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.delete<{ Params: { id: string } }>('/api/sleep/children/:id', auth, async (req, reply) => {
    const id = Number(req.params.id);
    if (!childExists(db, id)) return reply.code(404).send({ error: 'Not found' });
    db.prepare('DELETE FROM children WHERE id = ?').run(id);
    changed(id);
    return { ok: true };
  });

  app.get<{ Params: { id: string }; Querystring: { from?: string; to?: string } }>(
    '/api/sleep/children/:id/sleeps',
    auth,
    async (req, reply) => {
      const id = Number(req.params.id);
      if (!childExists(db, id)) return reply.code(404).send({ error: 'Not found' });
      const to = Number(req.query.to) || now() + DAY;
      const from = Number(req.query.from) || to - 31 * DAY;
      if (to - from > 400 * DAY) return reply.code(400).send({ error: 'Range too long' });
      return { sleeps: listSleeps(db, id, from, to) };
    },
  );

  app.post<{ Params: { id: string }; Body: { startAt?: number; endAt?: number | null; note?: string } }>(
    '/api/sleep/children/:id/sleeps',
    auth,
    async (req, reply) => {
      const childId = Number(req.params.id);
      if (!childExists(db, childId)) return reply.code(404).send({ error: 'Not found' });
      try {
        const b = req.body ?? {};
        if (!isTime(b.startAt)) throw new HttpError(400, 'startAt is required');
        if (b.endAt != null && !isTime(b.endAt)) throw new HttpError(400, 'endAt must be a time');
        const endAt = b.endAt ?? null;
        const note = parseNote(b.note);
        const id = db.transaction(() => {
          validateSleep(db, childId, b.startAt!, endAt, null);
          return Number(
            db
              .prepare('INSERT INTO sleeps (child_id, start_at, end_at, note, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)')
              .run(childId, b.startAt, endAt, note, req.user!.id, now()).lastInsertRowid,
          );
        })();
        changed(childId);
        return reply.code(201).send({ sleep: getSleep(db, id) });
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.patch<{ Params: { id: string }; Body: { startAt?: number; endAt?: number | null; note?: string } }>(
    '/api/sleep/sleeps/:id',
    auth,
    async (req, reply) => {
      const id = Number(req.params.id);
      const childId = childOf(id);
      if (!childId || !childExists(db, childId)) return reply.code(404).send({ error: 'Not found' });
      try {
        const cur = getSleep(db, id)!;
        const b = req.body ?? {};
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
        return { sleep: getSleep(db, id) };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.delete<{ Params: { id: string } }>('/api/sleep/sleeps/:id', auth, async (req, reply) => {
    const id = Number(req.params.id);
    const childId = childOf(id);
    if (!childId || !childExists(db, childId)) return reply.code(404).send({ error: 'Not found' });
    db.prepare('DELETE FROM sleeps WHERE id = ?').run(id);
    changed(childId);
    return { ok: true };
  });
}
