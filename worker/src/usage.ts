import type { MiddlewareHandler } from 'hono';
import { routePath } from 'hono/route';
import { requireHuman } from './auth.js';
import { parseDate } from './daily.js';
import type { DB } from './db.js';
import { readBody, type App, type AppEnv, type Services } from './http.js';
import { orImprover } from './improve.js';
import { HttpError, now } from './store.js';
import { fromLocal, localDate, localParts } from '../../server/src/localTime.js';

// How the apps are used, to make them better: nothing of it is shown in the apps, only given to AI assistants (list_usage and
// the like in mcp.ts). Three sources:
//   - the web apps (web/shared/track.ts) and the Android apps (Usage.java) send what happens on screen to POST /api/usage;
//   - every request of someone signed in is counted per hour (usage_requests), and those that change something are also events;
//   - each use of a tool by an assistant is an event.
// What people write or see never comes in here: no messages, names of items, typed text or places, only what the
// apps' own buttons say, screens (with ids left out), times and counts.
// Not in TABLES: it would make backups too big for the server's memory.

const MAX_EVENTS = 200;
const DAY = 86_400_000;
const RETENTION_DAYS = 730;
const MAX_DAYS = 366;
const MAX_ROWS = 1000;
/** A phone that was offline sends what it kept. Older than this, or in the future, its clock is wrong. */
const OLDEST = 30 * DAY;

/** Which app an address of the API belongs to. */
const APP_OF: Record<string, string> = {
  conversations: 'messages', messages: 'messages', uploads: 'messages', push: 'messages',
  shopping: 'todo', todo: 'todo', sleep: 'sleep', recipes: 'recipes', buttons: 'buttons', daily: 'today',
  complaints: 'improve', improvements: 'improve',
  family: 'family', devices: 'family', location: 'family', meals: 'family', dishes: 'family', music: 'family',
};

export interface UsageEvent {
  key: string;
  app: string;
  kind: string;
  name: string;
  screen?: string;
  at: number;
  /** How long it lasted, and how much of that the person was doing something. */
  ms?: number | null;
  activeMs?: number | null;
  /** The rest of something longer: not to be counted again. */
  cont?: boolean;
  data?: object | null;
}

/** The same event may come again: sent twice, or longer than it was. */
function save(db: DB, userId: number, device: string, e: UsageEvent) {
  db.prepare(
    `INSERT INTO usage_events (key, user_id, device, app, kind, name, screen, at, ms, active_ms, cont, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET ms = excluded.ms, active_ms = excluded.active_ms, data = excluded.data
       WHERE user_id = excluded.user_id AND excluded.ms > COALESCE(ms, 0)`,
  ).run(e.key, userId, device, e.app, e.kind, e.name, e.screen ?? '', e.at, e.ms ?? null, e.activeMs ?? null, e.cont ? 1 : 0, e.data ? JSON.stringify(e.data) : null);
}

export function recordTool(db: DB, userId: number, tokenHash: string, tool: string, at: number, failed: boolean) {
  const client = db
    .prepare('SELECT c.name FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id JOIN oauth_clients c ON c.id = g.client_id WHERE t.token_hash = ?')
    .get(tokenHash) as { name: string } | undefined;
  save(db, userId, '', { key: crypto.randomUUID(), app: 'assistant', kind: 'tool', name: tool, screen: client?.name, at, data: failed ? { failed } : null });
}

/** Counts every request of someone signed in. Must come before all routes. Never in the way: what goes wrong here is only logged. */
export function countRequests(s: Services): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    await next();
    const user = c.var.user;
    if (!user) return; // strangers, and the helpers and phones with keys of their own
    try {
      const route = `${c.req.method} ${routePath(c, -1)}`;
      if (route.includes(' /api/usage')) return;
      const t = now();
      const via = c.var.authMethod === 'cookie' ? 'app' : c.var.authMethod === 'oauth' ? 'assistant' : 'bot';
      const status = c.res.status;
      s.db
        .prepare('INSERT INTO usage_requests (hour, user_id, via, route, status, count) VALUES (?, ?, ?, ?, ?, 1) ON CONFLICT DO UPDATE SET count = count + 1')
        .run(Math.floor(t / 3_600_000), user.id, via, route, status);
      if (via !== 'app') return; // an assistant's tools are events already
      const failed = status >= 400;
      if (c.req.method === 'GET' && !failed) return;
      const app = APP_OF[c.req.path.split('/')[2]] ?? '';
      save(s.db, user.id, '', { key: crypto.randomUUID(), app, kind: failed ? 'failed' : 'change', name: route, at: t, data: failed ? { status } : null });
    } catch (err) {
      console.error('failed to count a request', err);
    }
  };
}

export function pruneUsage(db: DB, t = now()) {
  db.prepare('DELETE FROM usage_events WHERE at < ?').run(t - RETENTION_DAYS * DAY);
  db.prepare('DELETE FROM usage_requests WHERE hour < ?').run(Math.floor((t - RETENTION_DAYS * DAY) / 3_600_000));
}

// ---------- what it can be split by ----------

const COLUMNS: Record<string, string> = { person: 'user_id', app: 'app', kind: 'kind', name: 'name', screen: 'screen', device: 'device' };
const TIMES = ['day', 'hour', 'weekday'];
export const USAGE_SPLITS = [...Object.keys(COLUMNS), ...TIMES];
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');
const span = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(Math.min(Math.max(v, 0), 2 * DAY)) : null);

export function registerUsageRoutes(app: App, s: Services) {
  const { db, tz } = s;

  app.post('/api/usage', requireHuman(s), async (c) => {
    const b = await readBody<Record<string, unknown>>(c, 256 * 1024);
    if (!Array.isArray(b.events) || b.events.length > MAX_EVENTS) throw new HttpError(400, `events must be a list of at most ${MAX_EVENTS}`);
    const user = c.get('user').id;
    const app = text(b.app, 30);
    const device = text(b.device, 64);
    const t = now();
    // The device's clock may be off: what counts is how long ago it says it was.
    const off = typeof b.sentAt === 'number' && Number.isFinite(b.sentAt) ? t - b.sentAt : 0;
    let saved = 0;
    db.transaction(() => {
      if (device)
        db.prepare(
          `INSERT INTO usage_devices (id, user_id, about, first_at, last_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET user_id = excluded.user_id, last_at = excluded.last_at, about = CASE excluded.about WHEN '' THEN about ELSE excluded.about END`,
        ).run(device, user, text(b.about, 300), t, t);
      for (const e of b.events as unknown[]) {
        // One odd event must not lose the others.
        if (!isObject(e) || typeof e.key !== 'string' || !/^[\w-]{8,64}$/.test(e.key) || typeof e.kind !== 'string' || !/^[a-z_]{1,30}$/.test(e.kind)) continue;
        if (typeof e.at !== 'number' || !(e.at + off > t - OLDEST && e.at + off < t + 60_000)) continue;
        const data = isObject(e.data) && JSON.stringify(e.data).length <= 1000 ? e.data : null;
        save(db, user, device, {
          key: e.key, app, kind: e.kind, name: text(e.name, 120), screen: text(e.screen, 160), at: Math.round(e.at + off), ms: span(e.ms), activeMs: span(e.activeMs), cont: e.cont === true, data,
        });
        saved++;
      }
    })();
    return c.json({ saved });
  });

  /** From the start of one local date to the end of another, and the filters. */
  function filter(q: (name: string) => string | undefined) {
    const today = localDate(now(), tz);
    const to = q('to') === undefined ? today : parseDate(q('to'), 'to');
    const from = q('from') === undefined ? to : parseDate(q('from'), 'from');
    if (from > to) throw new HttpError(400, 'from must not be after to');
    if (Date.parse(to) - Date.parse(from) >= MAX_DAYS * DAY) throw new HttpError(400, `At most ${MAX_DAYS} days at once`);
    const midnight = (date: string, add: number) => {
      const [y, m, d] = date.split('-').map(Number);
      return fromLocal(y, m, d + add, 0, 0, 0, tz);
    };
    const start = midnight(from, 0);
    const end = midnight(to, 1);
    const where: string[] = [];
    const args: unknown[] = [];
    for (const [key, column] of Object.entries(COLUMNS)) {
      const v = q(key);
      if (v === undefined) continue;
      where.push(`AND ${column} = ?`);
      args.push(key === 'person' ? Number(v) : v);
    }
    return { from, to, start, end, where: where.join(' '), args };
  }

  // Counted and added up, split by any of USAGE_SPLITS.
  app.get('/api/usage', orImprover(s), (c) => {
    const f = filter((n) => c.req.query(n));
    const by = [...new Set((c.req.query('by') ?? 'app').split(',').filter(Boolean))];
    const odd = by.find((x) => !USAGE_SPLITS.includes(x));
    if (odd) throw new HttpError(400, `Can't split by ${odd}, only by ${USAGE_SPLITS.join(', ')}`);
    const timed = by.some((x) => TIMES.includes(x));
    // SQLite doesn't know our time zone: it adds up whole hours, which are put into local days and hours here.
    const cols = [...by.filter((x) => COLUMNS[x]).map((x) => `${COLUMNS[x]} AS ${x}`), ...(timed ? ['at / 3600000 AS h'] : [])];
    const rows = db
      .prepare(
        `SELECT ${[...cols, 'SUM(cont = 0) AS n', 'SUM(ms) AS ms', 'SUM(active_ms) AS activeMs'].join(', ')} FROM usage_events
         WHERE at >= ? AND at < ? ${f.where} ${cols.length ? `GROUP BY ${cols.map((_, i) => i + 1).join(', ')}` : ''}`,
      )
      .all(f.start, f.end, ...f.args) as any[];
    const groups = new Map<string, any>();
    for (const r of rows) {
      const p = timed ? localParts(r.h * 3_600_000, tz) : null;
      const key: Record<string, unknown> = {};
      for (const x of by) {
        key[x] =
          x === 'day' ? localDate(r.h * 3_600_000, tz) : x === 'hour' ? p!.hour : x === 'weekday' ? WEEKDAYS[new Date(Date.UTC(p!.year, p!.month - 1, p!.day)).getUTCDay()] : r[x];
      }
      const id = JSON.stringify(key);
      const g = groups.get(id) ?? { ...key, n: 0, ms: 0, activeMs: 0 };
      g.n += r.n ?? 0;
      g.ms += r.ms ?? 0;
      g.activeMs += r.activeMs ?? 0;
      groups.set(id, g);
    }
    const all = [...groups.values()].sort((a, b) => b.ms - a.ms || b.n - a.n);
    return c.json({ from: f.from, to: f.to, rows: all.slice(0, MAX_ROWS), left: Math.max(0, all.length - MAX_ROWS) });
  });

  // One by one, the newest first.
  app.get('/api/usage/events', orImprover(s), (c) => {
    const f = filter((n) => c.req.query(n));
    const limit = Math.min(Math.max(Math.floor(Number(c.req.query('limit') ?? 100)) || 100, 1), 500);
    const skip = Math.max(Math.floor(Number(c.req.query('skip') ?? 0)) || 0, 0);
    const rows = db
      .prepare(`SELECT * FROM usage_events WHERE at >= ? AND at < ? ${f.where} ORDER BY at DESC, key LIMIT ? OFFSET ?`)
      .all(f.start, f.end, ...f.args, limit + 1, skip) as any[];
    return c.json({
      from: f.from,
      to: f.to,
      more: rows.length > limit,
      events: rows.slice(0, limit).map((r) => ({
        person: r.user_id, device: r.device, app: r.app, kind: r.kind, name: r.name, screen: r.screen, at: r.at, ms: r.ms, activeMs: r.active_ms, cont: !!r.cont, data: r.data ? JSON.parse(r.data) : null,
      })),
    });
  });

  app.get('/api/usage/devices', orImprover(s), (c) =>
    c.json({ devices: (db.prepare('SELECT * FROM usage_devices ORDER BY last_at DESC').all() as any[]).map((d) => ({ id: d.id, person: d.user_id, about: d.about, firstAt: d.first_at, lastAt: d.last_at })) }),
  );

  app.get('/api/usage/requests', orImprover(s), (c) => {
    const f = filter((n) => (n === 'from' || n === 'to' ? c.req.query(n) : undefined));
    const requests = db
      .prepare(
        `SELECT user_id AS person, via, route, status, SUM(count) AS n FROM usage_requests WHERE hour >= ? AND hour < ? GROUP BY 1, 2, 3, 4 ORDER BY n DESC LIMIT ${MAX_ROWS}`,
      )
      .all(Math.floor(f.start / 3_600_000), Math.ceil(f.end / 3_600_000));
    return c.json({ from: f.from, to: f.to, requests });
  });
}
