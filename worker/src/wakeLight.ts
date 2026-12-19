import { requireHuman } from './auth.js';
import type { DevicesApi, LightChange } from './devices.js';
import { notFound, readBody, type App, type Services } from './http.js';
import { isNight } from '../../server/src/sleepDays.js';
import { HttpError, now, personIds } from './store.js';

// Wake light: once a child's nap has lasted a set time and they are still asleep, turn a light in their room on in a
// soft blue (a home device, see devices.ts). Once per sleep, only for naps (not sleeps starting at night, see
// sleepDays.ts), and only within GRACE_MS of the due time (a home helper that was offline, or a restart, doesn't light
// it much later). Logging the wake-up before then closes the sleep, so nothing happens. The Durable Object's alarm
// (server.ts) runs tick() at next(): the moment the next nap is due, or soon again while a due one couldn't be sent.

const MIN = 60_000;
const GRACE_MS = 15 * MIN;
const RETRY_MS = 20_000;
const MIN_AFTER = 5;
const MAX_AFTER = 6 * 60;
/** Light blue, at the brightness the light already has. */
export const WAKE_COLOUR: LightChange = { on: true, hue: 200, saturation: 55 };

export interface WakeLightDTO {
  childId: number;
  deviceId: number;
  deviceName: string;
  afterMin: number;
  setBy: number | null;
}

export function registerWakeLightRoutes(app: App, s: Services, devices: DevicesApi) {
  const { db, hub, tz } = s;
  const auth = requireHuman(s);

  const list = (): WakeLightDTO[] =>
    (
      db
        .prepare(
          `SELECT c.id, c.wake_device_id, c.wake_after_min, c.wake_set_by, d.name FROM family_members c
           JOIN iot_devices d ON d.id = c.wake_device_id WHERE c.relationship = 'child' ORDER BY c.id`,
        )
        .all() as any[]
    ).map((r) => ({ childId: r.id, deviceId: r.wake_device_id, deviceName: r.name, afterMin: r.wake_after_min, setBy: r.wake_set_by }));

  const changed = (childId: number) => hub.publish(personIds(db), { type: 'sleep.changed', childId });

  /** Every wake light, and the lights to choose from. */
  app.get('/api/sleep/wake-lights', auth, (c) =>
    c.json({ lights: list(), devices: devices.listLights().map((l) => ({ id: l.id, name: l.name, watched: l.watched })) }),
  );

  app.put('/api/sleep/children/:id/wake-light', auth, async (c) => {
    const body = await readBody<{ deviceId?: unknown; afterMin?: unknown }>(c);
    const childId = Number(c.req.param('id'));
    if (!db.prepare(`SELECT 1 FROM family_members WHERE id = ? AND relationship = 'child'`).get(childId)) return notFound(c);
    const { deviceId, afterMin } = body;
    if (deviceId === null) {
      db.prepare('UPDATE family_members SET wake_device_id = NULL, wake_set_by = NULL WHERE id = ?').run(childId);
    } else {
      if (!devices.listLights().some((l) => l.id === deviceId)) return c.json({ error: 'No such light' }, 400);
      if (!Number.isInteger(afterMin) || (afterMin as number) < MIN_AFTER || (afterMin as number) > MAX_AFTER)
        return c.json({ error: `Minutes must be ${MIN_AFTER}–${MAX_AFTER}` }, 400);
      db.prepare('UPDATE family_members SET wake_device_id = ?, wake_after_min = ?, wake_set_by = ? WHERE id = ?').run(
        deviceId,
        afterMin,
        c.var.user.id,
        childId,
      );
    }
    changed(childId);
    return c.json({ lights: list() });
  });

  /** Naps in progress that will need (or need) the light, with when. */
  const waiting = (): { id: number; childId: number; deviceId: number; setBy: number | null; at: number }[] =>
    (
      db
        .prepare(
          `SELECT s.id, s.child_id, s.start_at, c.wake_after_min, c.wake_device_id, c.wake_set_by FROM sleeps s
           JOIN family_members c ON c.id = s.child_id
           WHERE s.end_at IS NULL AND s.wake_pressed_at IS NULL AND c.wake_device_id IS NOT NULL`,
        )
        .all() as any[]
    )
      .filter((r) => !isNight({ startAt: r.start_at, endAt: null }, tz))
      .map((r) => ({ id: r.id, childId: r.child_id, deviceId: r.wake_device_id, setBy: r.wake_set_by, at: r.start_at + r.wake_after_min * MIN }));

  /** Turns the light on for every nap that is due now. */
  function tick(t = now()) {
    for (const n of waiting()) {
      if (n.at > t || n.at + GRACE_MS <= t) continue;
      try {
        devices.sendLight(n.deviceId, WAKE_COLOUR, { cause: 'wake', by: n.setBy, childId: n.childId });
        db.prepare('UPDATE sleeps SET wake_pressed_at = ? WHERE id = ?').run(t, n.id);
        changed(n.childId);
      } catch (err) {
        // The home helper is offline: tried again on the next tick, until GRACE_MS has passed.
        if (!(err instanceof HttpError)) throw err;
        console.warn(`wake light for sleep ${n.id}: ${err.message}`);
      }
    }
  }

  const next = (t = now()) => Math.min(Infinity, ...waiting().flatMap((n) => (n.at > t ? [n.at] : n.at + GRACE_MS > t ? [t + RETRY_MS] : [])));

  return { tick, next };
}
