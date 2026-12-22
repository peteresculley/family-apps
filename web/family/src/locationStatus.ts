import type { PersonLocation } from './api';
import { ago, clock } from './time';

// How fresh someone's location is. The phone reports a fix while moving (every few minutes, or later when Android
// holds it back) and a heartbeat every 45 minutes while still, so: no word for 90 minutes = offline; on the move with
// a fix older than 20 minutes = stale. Still with a recent heartbeat is fine, however old the fix: they haven't moved.

export const OFFLINE_AFTER = 90 * 60_000;
export const STALE_AFTER = 20 * 60_000;

export type Freshness = 'live' | 'still' | 'stale' | 'offline' | 'paused' | 'no-phone' | 'waiting';

export function freshness(p: PersonLocation, now: number): Freshness {
  if (p.paused) return 'paused';
  if (!p.phone) return 'no-phone';
  if (!p.contactAt || !p.fix) return 'waiting';
  if (now - p.contactAt > OFFLINE_AFTER) return 'offline';
  if (p.moving && now - p.fix.at > STALE_AFTER) return 'stale';
  return p.moving ? 'live' : 'still';
}

/** Is the marker worth trusting as "where they are now"? */
export const isCurrent = (f: Freshness) => f === 'live' || f === 'still';

/** The line under the name. */
export function describe(p: PersonLocation, now: number): string {
  const f = freshness(p, now);
  switch (f) {
    case 'paused':
      return 'Paused sharing';
    case 'no-phone':
      return 'Not sharing from a phone yet';
    case 'waiting':
      return p.contactAt ? 'Phone set up, no location yet' : 'Waiting for the phone';
    case 'offline':
      return `Phone not heard from since ${when(p.contactAt!, now)}`;
    case 'stale':
      return `On the move · last location ${ago(p.fix!.at, now)}`;
    case 'live':
      return `On the move · ${ago(p.fix!.at, now)}`;
    case 'still':
      return `Not moving · phone checked in ${ago(p.contactAt!, now)}`;
  }
}

const when = (t: number, now: number) => (now - t < 20 * 3_600_000 ? clock(t) : ago(t, now));

export const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('');
