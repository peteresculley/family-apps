import { requireHuman } from './auth.js';
import type { DB } from './db.js';
import { readBody, rateLimit, type App, type Ctx, type Services } from './http.js';
import { HttpError, now, randomToken, sha256 } from './store.js';

// The Family app's Map: where the people who share their location are (the two of us), as their phones last said.
// Only the people in location_people (set with `npm run admin -- location-allow <user>`, never from the apps) can read
// or write any of it; bots and AI assistants never. Only the latest location is kept (location_latest, one row per
// person, overwritten), and it is not in backups. Pausing deletes it. Locations only travel in request bodies (no
// URLs, no logs).
//
// The Family Android app reports with its phone token (pml_…, valid only at /api/location/report, a public path in
// Access). When someone opens the map, the other phones are asked for a fresh fix with an FCM push (fcm.ts) that
// holds no location: {type: 'refresh'}; 'pause' and 'resume' tell a phone to stop or start.

export const PHONE_TOKEN_PREFIX = 'pml_';
/** One push per phone per this long, however often the map is opened. */
const REFRESH_EVERY_MS = 60_000;
const MAX_AGE_MS = 7 * 86_400_000;

interface PersonRow {
  user_id: number;
  display_name: string;
  paused_at: number | null;
  token_hash: string | null;
  fcm_token: string | null;
  phone_created_at: number | null;
  phone_used_at: number | null;
  refresh_asked_at: number | null;
}

interface LatestRow {
  user_id: number;
  lat: number | null;
  lng: number | null;
  accuracy: number | null;
  fix_at: number | null;
  battery: number | null;
  charging: number | null;
  moving: number | null;
  contact_at: number;
}

export interface PersonLocation {
  userId: number;
  name: string;
  paused: boolean;
  /** The Family app on a phone reports for this person. */
  phone: boolean;
  /** That phone can be asked for a fresh fix (it gave its push token, and pushes are set up here). */
  askable: boolean;
  /** When the phone last reported anything (a fix or a heartbeat): tells "still" from "offline". */
  contactAt: number | null;
  fix: { lat: number; lng: number; accuracy: number; at: number } | null;
  /** Percent, and whether it is charging, as of contactAt. */
  battery: number | null;
  charging: boolean | null;
  /** The phone thinks it is on the move (false: still). */
  moving: boolean | null;
}

const PEOPLE = `SELECT p.*, u.display_name FROM location_people p JOIN users u ON u.id = p.user_id
                WHERE u.disabled_at IS NULL AND u.is_bot = 0`;

export function sharerIds(db: DB): number[] {
  return (db.prepare(PEOPLE).all() as PersonRow[]).map((p) => p.user_id);
}

const bool = (v: number | null) => (v === null ? null : !!v);

function listLocations(s: Services): PersonLocation[] {
  const people = s.db.prepare(`${PEOPLE} ORDER BY u.display_name, u.id`).all() as PersonRow[];
  const latest = new Map((s.db.prepare('SELECT * FROM location_latest').all() as LatestRow[]).map((r) => [r.user_id, r]));
  return people.map((p) => {
    const l = p.paused_at ? undefined : latest.get(p.user_id);
    return {
      userId: p.user_id,
      name: p.display_name,
      paused: !!p.paused_at,
      phone: !!p.token_hash,
      askable: !!(p.token_hash && p.fcm_token && s.fcm),
      contactAt: l?.contact_at ?? null,
      fix: l && l.lat !== null && l.lng !== null && l.fix_at !== null ? { lat: l.lat, lng: l.lng, accuracy: l.accuracy ?? 0, at: l.fix_at } : null,
      battery: l?.battery ?? null,
      charging: l ? bool(l.charging) : null,
      moving: l ? bool(l.moving) : null,
    };
  });
}

const num = (v: unknown, min: number, max: number, what: string) => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) throw new HttpError(400, `Bad ${what}`);
  return v;
};

/** Admin: who shares (no locations), and adding or removing someone. */
export const locationAdmin = {
  list: (db: DB) =>
    (db.prepare(`${PEOPLE} ORDER BY u.id`).all() as PersonRow[]).map((p) => ({
      user: p.display_name,
      paused: !!p.paused_at,
      phone: !!p.token_hash,
      push: !!p.fcm_token,
      phoneUsedAt: p.phone_used_at,
    })),
  allow: (db: DB, userId: number) => db.prepare('INSERT OR IGNORE INTO location_people (user_id, created_at) VALUES (?, ?)').run(userId, now()),
  remove: (db: DB, userId: number) =>
    db.transaction(() => {
      db.prepare('DELETE FROM location_latest WHERE user_id = ?').run(userId);
      return db.prepare('DELETE FROM location_people WHERE user_id = ?').run(userId).changes > 0;
    })(),
};

export function registerLocationRoutes(app: App, s: Services) {
  const { db, hub } = s;
  const auth = requireHuman(s);
  const changed = () => hub.publish(sharerIds(db), { type: 'location.changed' });
  const person = (userId: number) => db.prepare(`${PEOPLE} AND p.user_id = ?`).get(userId) as PersonRow | undefined;
  /** The signed-in person, if they share; else the request is refused as if the routes weren't there for them. */
  const sharer = (c: Ctx) => person(c.var.user.id) ?? fail();
  const fail = (): never => {
    throw new HttpError(403, 'Location sharing is not on for you');
  };

  const push = async (p: PersonRow, type: 'refresh' | 'pause' | 'resume') => {
    if (!s.fcm || !p.fcm_token) return false;
    const r = await s.fcm.send(p.fcm_token, { type });
    if (r === 'gone') db.prepare('UPDATE location_people SET fcm_token = NULL WHERE user_id = ? AND fcm_token = ?').run(p.user_id, p.fcm_token);
    return r === 'sent';
  };

  // Answers everyone signed in, so the Family app knows whether to show the Map; only sharers get anything in it.
  app.get('/api/location', auth, (c) => {
    const me = person(c.var.user.id);
    if (!me) return c.json({ allowed: false });
    return c.json({
      allowed: true,
      now: now(),
      people: listLocations(s),
      myPhone: me.token_hash ? { createdAt: me.phone_created_at, lastUsedAt: me.phone_used_at } : null,
    });
  });

  app.post('/api/location/pause', auth, async (c) => {
    const me = sharer(c);
    const b = await readBody(c);
    if (typeof b.paused !== 'boolean') throw new HttpError(400, 'paused must be true or false');
    db.transaction(() => {
      db.prepare('UPDATE location_people SET paused_at = ? WHERE user_id = ?').run(b.paused ? now() : null, me.user_id);
      if (b.paused) db.prepare('DELETE FROM location_latest WHERE user_id = ?').run(me.user_id);
    })();
    changed();
    // The phone stops (or starts) at once; it also learns it from the answer to its next report.
    await push(me, b.paused ? 'pause' : 'resume');
    return c.json({ people: listLocations(s) });
  });

  /** Asks the other people's phones for a fresh fix; they report it as usual, and location.changed follows. */
  app.post('/api/location/refresh', auth, async (c) => {
    const me = sharer(c);
    const t = now();
    const others = (db.prepare(PEOPLE).all() as PersonRow[]).filter(
      (p) => p.user_id !== me.user_id && !p.paused_at && p.token_hash && p.fcm_token && (p.refresh_asked_at ?? 0) <= t - REFRESH_EVERY_MS,
    );
    for (const p of others) db.prepare('UPDATE location_people SET refresh_asked_at = ? WHERE user_id = ?').run(t, p.user_id);
    const sent = await Promise.all(others.map((p) => push(p, 'refresh')));
    return c.json({ asked: sent.filter(Boolean).length });
  });

  /** A new phone token for this person, replacing the old one (one phone each). Only shown now. */
  app.post('/api/location/phone', auth, (c) => {
    const me = sharer(c);
    const token = PHONE_TOKEN_PREFIX + randomToken();
    db.prepare('UPDATE location_people SET token_hash = ?, fcm_token = NULL, phone_created_at = ?, phone_used_at = NULL WHERE user_id = ?').run(
      sha256(token),
      now(),
      me.user_id,
    );
    changed();
    return c.json({ secret: token }, 201);
  });

  app.delete('/api/location/phone', auth, (c) => {
    const me = sharer(c);
    db.transaction(() => {
      db.prepare('UPDATE location_people SET token_hash = NULL, fcm_token = NULL, phone_created_at = NULL, phone_used_at = NULL WHERE user_id = ?').run(me.user_id);
      db.prepare('DELETE FROM location_latest WHERE user_id = ?').run(me.user_id);
    })();
    changed();
    return c.json({ ok: true });
  });

  // From the phone, with its token only (a public path in Access). Any of: fix {lat, lng, accuracy, at}, battery,
  // charging, moving, fcmToken. An empty report is a heartbeat. While paused nothing is stored, and the answer says so.
  app.post('/api/location/report', rateLimit(30, '1 minute'), async (c) => {
    const header = c.req.header('authorization');
    const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const p = token.startsWith(PHONE_TOKEN_PREFIX)
      ? (db.prepare(`${PEOPLE} AND p.token_hash = ?`).get(sha256(token)) as PersonRow | undefined)
      : undefined;
    if (!p) return c.json({ error: 'A phone token is required' }, 401);
    const b = await readBody(c, 8192);
    const t = now();
    const fix =
      b.fix === undefined || b.fix === null
        ? null
        : {
            lat: num(b.fix.lat, -90, 90, 'latitude'),
            lng: num(b.fix.lng, -180, 180, 'longitude'),
            accuracy: num(b.fix.accuracy ?? 0, 0, 100_000, 'accuracy'),
            at: Math.min(num(b.fix.at, t - MAX_AGE_MS, t + 5 * 60_000, 'fix time'), t),
          };
    const battery = b.battery === undefined || b.battery === null ? null : Math.round(num(b.battery, 0, 100, 'battery'));
    const flag = (v: unknown, what: string) => {
      if (v === undefined || v === null) return null;
      if (typeof v !== 'boolean') throw new HttpError(400, `Bad ${what}`);
      return v ? 1 : 0;
    };
    const charging = flag(b.charging, 'charging');
    const moving = flag(b.moving, 'moving');
    if (b.fcmToken !== undefined && (typeof b.fcmToken !== 'string' || b.fcmToken.length > 4096)) throw new HttpError(400, 'Bad fcmToken');

    db.transaction(() => {
      db.prepare('UPDATE location_people SET phone_used_at = ?, fcm_token = COALESCE(?, fcm_token) WHERE user_id = ?').run(t, b.fcmToken || null, p.user_id);
      if (p.paused_at) return;
      db.prepare('INSERT OR IGNORE INTO location_latest (user_id, contact_at) VALUES (?, ?)').run(p.user_id, t);
      db.prepare(
        `UPDATE location_latest SET contact_at = ?, battery = COALESCE(?, battery), charging = COALESCE(?, charging),
         moving = COALESCE(?, moving) WHERE user_id = ?`,
      ).run(t, battery, charging, moving, p.user_id);
      // An older fix than the one we have (a delayed upload) doesn't replace it.
      if (fix)
        db.prepare('UPDATE location_latest SET lat = ?, lng = ?, accuracy = ?, fix_at = ? WHERE user_id = ? AND (fix_at IS NULL OR fix_at < ?)').run(
          fix.lat,
          fix.lng,
          fix.accuracy,
          fix.at,
          p.user_id,
          fix.at,
        );
    })();
    if (!p.paused_at) changed();
    return c.json({ paused: !!p.paused_at });
  });
}
