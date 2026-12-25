import { requireHuman, requirePerson } from './auth.js';
import type { DB } from './db.js';
import { notFound, rateLimit, type App, type Services } from './http.js';
import { listCameras } from './devices.js';
import { youngest } from '../../server/src/sleepDays.js';
import { listChildren } from './sleep.js';
import { HttpError, now, personIds, randomToken, sha256 } from './store.js';

// Baby crying, detected by a camera. The cameras' own cry detection only reaches the parents' phones as a
// notification of the camera's app, so an automation app on each phone (MacroDroid) forwards that notification
// here with the person's cry token. Both phones get the same notification, so one cry per camera is kept per
// DEDUPE_MS. Open apps get it as a cries.changed event with the new cry in it, to flash a sign over the picture. APKs
// from before that poll GET /api/sleep/cries?since= instead; it can go once every phone has the new one.

export const CRY_TOKEN_PREFIX = 'pmc_';
const DEDUPE_MS = 2 * 60_000;
const DAY = 86_400_000;
const MAX_TEXT = 1000;

export interface CryDTO {
  id: number;
  at: number;
  /** null when the notification named neither camera. */
  cameraSlot: 1 | 2 | null;
  /** The camera's current name (the addresses aren't given to AI assistants, but the names are). */
  cameraName: string | null;
  reportedBy: number | null;
}

function toCries(db: DB, rows: any[]): CryDTO[] {
  const cameras = listCameras(db);
  return rows.map((r) => ({
    id: r.id,
    at: r.at,
    cameraSlot: r.camera_slot,
    cameraName: cameras.find((c) => c.slot === r.camera_slot)?.name ?? null,
    reportedBy: r.reported_by,
  }));
}

export function listCries(db: DB, from: number, to: number): CryDTO[] {
  return toCries(db, db.prepare('SELECT * FROM cries WHERE at >= ? AND at < ? ORDER BY at, id').all(from, to) as any[]);
}

/**
 * The camera the notification is about. Tapo puts the camera's name in quotes at the start of the text
 * ("Baby": Baby Crying was detected at 02:14:05am), so a quoted name decides: ours, or null if it names another camera
 * (not a guess from the rest of the text, which says "Baby" anyway). Without quotes, the camera whose name appears
 * as whole words, the longest name first ("Room 2" over "Room"). Names are compared ignoring case.
 */
export function matchCamera(cameras: { slot: 1 | 2; name: string }[], text: string): 1 | 2 | null {
  const named = cameras.filter((c) => c.name.trim());
  const key = (s: string) => s.trim().toLowerCase();
  const quoted = [...text.matchAll(/["“”„«»]([^"“”„«»\n]{1,80})["“”„«»]/g)].map((m) => key(m[1]));
  if (quoted.length) return named.find((c) => quoted.includes(key(c.name)))?.slot ?? null;
  const t = ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ')} `;
  const words = (s: string) => ` ${s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
  const hits = named.filter((c) => words(c.name).trim() && t.includes(words(c.name)));
  hits.sort((a, b) => b.name.trim().length - a.name.trim().length);
  return hits[0]?.slot ?? null;
}

/** The person a cry token belongs to, or null (unknown token, bot, disabled). */
function userForCryToken(db: DB, token: string): number | null {
  if (!token.startsWith(CRY_TOKEN_PREFIX)) return null;
  const row = db
    .prepare(
      `SELECT u.id FROM cry_tokens t JOIN users u ON u.id = t.user_id
       WHERE t.token_hash = ? AND u.disabled_at IS NULL AND u.is_bot = 0`,
    )
    .get(sha256(token)) as { id: number } | undefined;
  return row?.id ?? null;
}

const parseJson = (s: string): any => {
  try {
    return JSON.parse(s);
  } catch {
    throw new HttpError(400, 'Not valid JSON');
  }
};

const text = (v: unknown) => (typeof v === 'string' ? v.slice(0, MAX_TEXT) : '');

export function registerCryRoutes(app: App, s: Services) {
  const { db, hub } = s;
  const auth = requirePerson(s);
  // Cry tokens are made in the Sleep app by a person, not by their AI assistant.
  const tokenAuth = requireHuman(s);
  /** cry: the new one; not given when one was deleted. */
  const changed = (cry?: CryDTO) => hub.publish(personIds(db), { type: 'cries.changed', ...(cry && { cry }) });

  // Only a cry token works here, and a cry token works nowhere else. The body is the notification: plain text
  // (robust whatever characters it holds), or JSON { title, text }.
  app.post(
    '/api/sleep/cries',
    rateLimit(30, '1 minute'),
    async (c) => {
      const header = c.req.header('authorization');
      const userId = header?.startsWith('Bearer ') ? userForCryToken(db, header.slice(7).trim()) : null;
      if (!userId) return c.json({ error: 'A cry token is required' }, 401);
      const t = now();
      db.prepare('UPDATE cry_tokens SET last_used_at = ? WHERE user_id = ?').run(t, userId);
      const raw = await c.req.text();
      const b = (c.req.header('content-type') ?? '').includes('json') ? parseJson(raw) : raw;
      const said = typeof b === 'string' ? text(b) : `${text(b?.title)}\n${text(b?.text)}`;
      const slot = matchCamera(listCameras(db), said);
      const result = db.transaction(() => {
        const recent = db
          .prepare('SELECT * FROM cries WHERE camera_slot IS ? AND at > ? ORDER BY at DESC LIMIT 1')
          .get(slot, t - DEDUPE_MS);
        if (recent) return { cry: toCries(db, [recent])[0], duplicate: true };
        const id = Number(
          db
            .prepare('INSERT INTO cries (at, camera_slot, reported_by, created_at) VALUES (?, ?, ?, ?)')
            .run(t, slot, userId, t).lastInsertRowid,
        );
        return { cry: toCries(db, [db.prepare('SELECT * FROM cries WHERE id = ?').get(id)])[0], duplicate: false };
      })();
      if (!result.duplicate) changed(result.cry);
      return c.json(result, result.duplicate ? 200 : 201);
    },
  );

  // ?since=<ms>: cries after that time (for the camera player), and with &child=<id> also `asleepSince`, the start
  // of that child's sleep in progress (null when awake), for the sleeping time over the cameras. `wakeUp` is for the
  // player's button that logs the baby's wake-up (POST /api/sleep/sleeps/<sleepId>/woke-up): null while they are awake.
  // Or ?from&to, by default the last 31 days.
  const openSleep = (childId: number) =>
    db.prepare('SELECT id, start_at FROM sleeps WHERE child_id = ? AND end_at IS NULL ORDER BY start_at DESC LIMIT 1').get(childId) as
      | { id: number; start_at: number }
      | undefined;
  const wakeUp = () => {
    const baby = youngest(listChildren(db));
    const sleep = baby && openSleep(baby.id);
    return sleep ? { sleepId: sleep.id, label: `${baby.name} woke up` } : null;
  };

  app.get('/api/sleep/cries', auth, (c) => {
    const since = Number(c.req.query('since'));
    if (c.req.query('since') !== undefined) {
      if (!Number.isFinite(since) || since < 0) return c.json({ error: 'Bad since' }, 400);
      const body: { cries: unknown[]; now: number; asleepSince?: number | null; wakeUp: ReturnType<typeof wakeUp> } = {
        cries: listCries(db, since + 1, Number.MAX_SAFE_INTEGER),
        now: now(),
        wakeUp: wakeUp(),
      };
      if (c.req.query('child') !== undefined) {
        body.asleepSince = openSleep(Number(c.req.query('child')))?.start_at ?? null;
      }
      return c.json(body);
    }
    const to = Number(c.req.query('to')) || now() + DAY;
    const from = Number(c.req.query('from')) || to - 32 * DAY;
    if (to - from > 400 * DAY) return c.json({ error: 'Range too long' }, 400);
    return c.json({ cries: listCries(db, from, to), now: now() });
  });

  app.delete('/api/sleep/cries/:id', auth, (c) => {
    const res = db.prepare('DELETE FROM cries WHERE id = ?').run(Number(c.req.param('id')));
    if (!res.changes) return notFound(c);
    changed();
    return c.json({ ok: true });
  });

  const tokenInfo = (userId: number) => {
    const r = db.prepare('SELECT created_at, last_used_at FROM cry_tokens WHERE user_id = ?').get(userId) as
      | { created_at: number; last_used_at: number | null }
      | undefined;
    return r ? { createdAt: r.created_at, lastUsedAt: r.last_used_at } : null;
  };

  /** This person's cry token: whether one exists and when it was last used (never the token itself). */
  app.get('/api/sleep/cry-token', tokenAuth, (c) => c.json({ token: tokenInfo(c.var.user.id) }));

  /** A new token for this person, replacing the old one. The token is only shown now. */
  app.post('/api/sleep/cry-token', tokenAuth, (c) => {
    const token = CRY_TOKEN_PREFIX + randomToken();
    db.prepare(
      `INSERT INTO cry_tokens (user_id, token_hash, created_at) VALUES (?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET token_hash = excluded.token_hash, created_at = excluded.created_at, last_used_at = NULL`,
    ).run(c.var.user.id, sha256(token), now());
    return c.json({ secret: token, token: tokenInfo(c.var.user.id) }, 201);
  });

  app.delete('/api/sleep/cry-token', tokenAuth, (c) => {
    db.prepare('DELETE FROM cry_tokens WHERE user_id = ?').run(c.var.user.id);
    return c.json({ ok: true });
  });
}
