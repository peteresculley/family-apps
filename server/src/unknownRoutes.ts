import type { DB } from './db.js';

// Requests to paths the app doesn't serve (mostly scanners probing for /.env, /key.json, ...).
// Instead of logging each one, we keep a daily count per method + path, with nothing about the caller.

const MAX_PATH = 200;
/** Distinct paths kept per day; further new paths are counted under OTHER, so random URLs can't grow the table without bound. */
const MAX_PATHS_PER_DAY = 1000;
export const OTHER = '(other)';
export const UNKNOWN_ROUTE_RETENTION_DAYS = 90;

/** Local calendar day (process TZ), YYYY-MM-DD. */
const localDay = (t: number) => new Date(t).toLocaleDateString('sv-SE');

export function recordUnknownRoute(db: DB, method: string, url: string, now = Date.now()) {
  const day = localDay(now);
  let p = url.split('?')[0].slice(0, MAX_PATH);
  const known = db.prepare('SELECT 1 FROM unknown_routes WHERE day = ? AND method = ? AND path = ?').get(day, method, p);
  if (!known) {
    const { n } = db.prepare('SELECT COUNT(*) AS n FROM unknown_routes WHERE day = ?').get(day) as { n: number };
    if (n >= MAX_PATHS_PER_DAY) {
      method = '*';
      p = OTHER;
    }
  }
  db.prepare(
    `INSERT INTO unknown_routes (day, method, path, count) VALUES (?, ?, ?, 1)
     ON CONFLICT (day, method, path) DO UPDATE SET count = count + 1`,
  ).run(day, method, p);
}

export function pruneUnknownRoutes(db: DB, now = Date.now()) {
  const cutoff = localDay(now - UNKNOWN_ROUTE_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  db.prepare('DELETE FROM unknown_routes WHERE day < ?').run(cutoff);
}

export function listUnknownRoutes(db: DB, days: number, now = Date.now()) {
  const since = localDay(now - (days - 1) * 24 * 60 * 60 * 1000);
  return db
    .prepare('SELECT day, method, path, count FROM unknown_routes WHERE day >= ? ORDER BY day DESC, count DESC, path')
    .all(since) as { day: string; method: string; path: string; count: number }[];
}
