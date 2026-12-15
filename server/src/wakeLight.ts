import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { requirePerson } from './auth.js';
import type { ButtonsApi } from './buttons.js';
import type { DB } from './db.js';
import type { Hub } from './hub.js';
import { isNight } from './sleepDays.js';
import { HttpError, now, personIds } from './store.js';

// Wake light: once a child's nap has lasted a set time and they are still asleep, press a Buttons button (e.g. one that
// turns a bulb in their room light blue: laptop-buttons/tapo-light.mjs). It is pressed as the person who chose it, so
// it must be a button they can see. Once per sleep, only for naps (not sleeps starting at night, see sleepDays.ts),
// and only within GRACE_MS of the due time (a computer that was offline, or a restart, doesn't light it much later).
// Logging the wake-up before then closes the sleep, so nothing happens.

const MIN = 60_000;
const GRACE_MS = 15 * MIN;
const TICK_MS = 20_000;
const MIN_AFTER = 5;
const MAX_AFTER = 6 * 60;

/** Each app's tick, so tests can run it at a chosen time. */
const ticks = new WeakMap<FastifyInstance, (t: number) => void>();
export const pressDueWakeLights = (app: FastifyInstance, t: number) => ticks.get(app)?.(t);

export interface WakeLightDTO {
  childId: number;
  buttonId: number;
  buttonLabel: string;
  afterMin: number;
  setBy: number;
}

export function registerWakeLightRoutes(app: FastifyInstance, db: DB, hub: Hub, buttons: ButtonsApi) {
  const auth = {
    preHandler: [
      requirePerson(db),
      // Like Buttons itself: for the person, not their AI assistant.
      async (req: FastifyRequest, reply: FastifyReply) => {
        if (req.authMethod === 'oauth') return reply.code(403).send({ error: 'Not available to AI assistants' });
      },
    ],
  };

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
  app.get('/api/sleep/wake-lights', auth, async (req) => ({
    lights: list(),
    buttons: buttons.visibleButtons(req.user!.id).map((b) => ({ id: b.id, label: b.label, machineName: b.machineName })),
  }));

  app.put<{ Params: { id: string }; Body: { buttonId?: unknown; afterMin?: unknown } }>(
    '/api/sleep/children/:id/wake-light',
    auth,
    async (req, reply) => {
      const childId = Number(req.params.id);
      if (!db.prepare('SELECT 1 FROM children WHERE id = ?').get(childId)) return reply.code(404).send({ error: 'Not found' });
      const me = req.user!.id;
      const buttonId = req.body?.buttonId;
      const afterMin = req.body?.afterMin;
      if (buttonId === null) {
        db.prepare('UPDATE children SET wake_button_id = NULL, wake_set_by = NULL WHERE id = ?').run(childId);
      } else {
        if (!buttons.visibleButtons(me).some((b) => b.id === buttonId)) return reply.code(400).send({ error: 'No such button' });
        if (!Number.isInteger(afterMin) || (afterMin as number) < MIN_AFTER || (afterMin as number) > MAX_AFTER)
          return reply.code(400).send({ error: `Minutes must be ${MIN_AFTER}–${MAX_AFTER}` });
        db.prepare('UPDATE children SET wake_button_id = ?, wake_after_min = ?, wake_set_by = ? WHERE id = ?').run(
          buttonId,
          afterMin,
          me,
          childId,
        );
      }
      changed(childId);
      return { lights: list() };
    },
  );

  /** Presses the button for every nap that is due now. */
  function tick(t = now()) {
    const due = db
      .prepare(
        `SELECT s.id, s.child_id, s.start_at, c.wake_button_id, c.wake_set_by FROM sleeps s JOIN children c ON c.id = s.child_id
         WHERE s.end_at IS NULL AND s.wake_pressed_at IS NULL AND c.wake_button_id IS NOT NULL AND c.wake_set_by IS NOT NULL
           AND s.start_at + c.wake_after_min * 60000 <= ? AND s.start_at + c.wake_after_min * 60000 > ?`,
      )
      .all(t, t - GRACE_MS) as any[];
    for (const s of due) {
      if (isNight({ startAt: s.start_at, endAt: null })) continue;
      try {
        buttons.press(s.wake_button_id, s.wake_set_by);
        db.prepare('UPDATE sleeps SET wake_pressed_at = ? WHERE id = ?').run(t, s.id);
        changed(s.child_id);
      } catch (err) {
        // Offline or already running: tried again on the next tick, until GRACE_MS has passed.
        if (!(err instanceof HttpError)) throw err;
        app.log.warn(`wake light for sleep ${s.id}: ${err.message}`);
      }
    }
  }
  ticks.set(app, tick);
  const timer = setInterval(tick, TICK_MS);
  timer.unref();
  app.addHook('onClose', async () => clearInterval(timer));
}
