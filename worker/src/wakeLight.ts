import { requireHuman } from './auth.js';
import type { ButtonsApi } from './buttons.js';
import type { DB } from './db.js';
import { notFound, readBody, type App, type Services } from './http.js';
import { isNight } from '../../server/src/sleepDays.js';
import { HttpError, now, personIds } from './store.js';

// Wake light: once a child's nap has lasted a set time and they are still asleep, press a Buttons button (e.g. one that
// turns a bulb in their room light blue: laptop-buttons/tapo-light.mjs). It is pressed as the person who chose it, so
// it must be a button they can see. Once per sleep, only for naps (not sleeps starting at night, see sleepDays.ts),
// and only within GRACE_MS of the due time (a computer that was offline, or a restart, doesn't light it much later).
// Logging the wake-up before then closes the sleep, so nothing happens. The Durable Object's alarm (server.ts) runs tick()
// at next(): the moment the next nap is due, or soon again while a due one couldn't be pressed.

const MIN = 60_000;
const GRACE_MS = 15 * MIN;
const RETRY_MS = 20_000;
const MIN_AFTER = 5;
const MAX_AFTER = 6 * 60;

export interface WakeLightDTO {
  childId: number;
  buttonId: number;
  buttonLabel: string;
  afterMin: number;
  setBy: number;
}

export function registerWakeLightRoutes(app: App, s: Services, buttons: ButtonsApi) {
  const { db, hub, tz } = s;
  const auth = requireHuman(s);

  const list = (): WakeLightDTO[] =>
    (
      db
        .prepare(
          `SELECT c.id, c.wake_button_id, c.wake_after_min, c.wake_set_by, b.label FROM children c
           JOIN buttons b ON b.id = c.wake_button_id WHERE c.wake_set_by IS NOT NULL ORDER BY c.id`,
        )
        .all() as any[]
    ).map((r) => ({ childId: r.id, buttonId: r.wake_button_id, buttonLabel: r.label, afterMin: r.wake_after_min, setBy: r.wake_set_by }));

  const changed = (childId: number) => hub.publish(personIds(db), { type: 'sleep.changed', childId });

  /** Every wake light, and the buttons this person could choose. */
  app.get('/api/sleep/wake-lights', auth, (c) => c.json({
    lights: list(),
    buttons: buttons.visibleButtons(c.var.user.id).map((b) => ({ id: b.id, label: b.label, machineName: b.machineName })),
  }));

  app.put(
    '/api/sleep/children/:id/wake-light',
    auth,
    async (c) => {
      const body = await readBody<{ buttonId?: unknown; afterMin?: unknown }>(c);
      const childId = Number(c.req.param('id'));
      if (!db.prepare('SELECT 1 FROM children WHERE id = ?').get(childId)) return notFound(c);
      const me = c.var.user.id;
      const buttonId = body.buttonId;
      const afterMin = body.afterMin;
      if (buttonId === null) {
        db.prepare('UPDATE children SET wake_button_id = NULL, wake_set_by = NULL WHERE id = ?').run(childId);
      } else {
        if (!buttons.visibleButtons(me).some((b) => b.id === buttonId)) return c.json({ error: 'No such button' }, 400);
        if (!Number.isInteger(afterMin) || (afterMin as number) < MIN_AFTER || (afterMin as number) > MAX_AFTER)
          return c.json({ error: `Minutes must be ${MIN_AFTER}–${MAX_AFTER}` }, 400);
        db.prepare('UPDATE children SET wake_button_id = ?, wake_after_min = ?, wake_set_by = ? WHERE id = ?').run(
          buttonId,
          afterMin,
          me,
          childId,
        );
      }
      changed(childId);
      return c.json({ lights: list() });
    },
  );

  /** Naps in progress that will need (or need) the light, with when. */
  const waiting = (): { id: number; childId: number; buttonId: number; setBy: number; at: number }[] =>
    (
      db
        .prepare(
          `SELECT s.id, s.child_id, s.start_at, c.wake_after_min, c.wake_button_id, c.wake_set_by FROM sleeps s JOIN children c ON c.id = s.child_id
           WHERE s.end_at IS NULL AND s.wake_pressed_at IS NULL AND c.wake_button_id IS NOT NULL AND c.wake_set_by IS NOT NULL`,
        )
        .all() as any[]
    )
      .filter((r) => !isNight({ startAt: r.start_at, endAt: null }, tz))
      .map((r) => ({ id: r.id, childId: r.child_id, buttonId: r.wake_button_id, setBy: r.wake_set_by, at: r.start_at + r.wake_after_min * MIN }));

  /** Presses the button for every nap that is due now. */
  function tick(t = now()) {
    for (const n of waiting()) {
      if (n.at > t || n.at + GRACE_MS <= t) continue;
      try {
        buttons.press(n.buttonId, n.setBy);
        db.prepare('UPDATE sleeps SET wake_pressed_at = ? WHERE id = ?').run(t, n.id);
        changed(n.childId);
      } catch (err) {
        // Offline or already running: tried again on the next tick, until GRACE_MS has passed.
        if (!(err instanceof HttpError)) throw err;
        console.warn(`wake light for sleep ${n.id}: ${err.message}`);
      }
    }
  }

  const next = (t = now()) => Math.min(Infinity, ...waiting().flatMap((n) => (n.at > t ? [n.at] : n.at + GRACE_MS > t ? [t + RETRY_MS] : [])));

  return { tick, next };
}
