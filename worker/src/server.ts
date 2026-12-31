import { DurableObject } from 'cloudflare:workers';
import { accessVerifier } from './access.js';
import { buildApp } from './app.js';
import { openDb, type DB } from './db.js';
import { fromLocal, localDate, localParts } from '../../server/src/localTime.js';
import type { Services } from './http.js';
import { fcmSender } from './fcm.js';
import { Hub } from './hub.js';
import { transcriber } from './improve.js';
import { pruneOAuth, pruneSessions } from './store.js';
import { pruneUnknownRoutes } from './unknownRoutes.js';
import { pruneUsage } from './usage.js';

export interface Env {
  FAMILY: DurableObjectNamespace<FamilyServer>;
  FILES: R2Bucket;
  ASSETS: Fetcher;
  /** Workers AI, for writing down spoken complaints (improve.ts). Always Cloudflare's, also when developing; missing in the tests. */
  AI?: Ai;
  /** IANA name, e.g. Europe/Berlin. */
  TZ: string;
  /** The Zero Trust team name, and the audience tag of the Access application that guards /login and /oauth/authorize. */
  ACCESS_TEAM?: string;
  ACCESS_AUD?: string;
  /** Secret: lets scripts/admin.mjs in. */
  ADMIN_TOKEN?: string;
  /** Secret: the Firebase service account's JSON key, for pushes to the Family app (fcm.ts). */
  FCM_SERVICE_ACCOUNT?: string;
  /** Only in .dev.vars: who you are on localhost, where there is no Access. */
  DEV_AUTH_EMAIL?: string;
}

/**
 * The one server: the database (SQLite), the API, every open WebSocket, and the timed jobs. There is a single instance, so
 * it is the same "one server, one database" as a process on a computer, except that it sleeps when nothing happens:
 * memory is lost then (the database and open sockets are not), and a timer is the Durable Object's one alarm.
 */
export class FamilyServer extends DurableObject<Env> {
  readonly db: DB;
  readonly services: Services;
  readonly parts: ReturnType<typeof buildApp>;
  /** What the alarm is set to, as far as we know. */
  private alarmAt: number | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = openDb(ctx.storage);
    this.services = {
      db: this.db,
      hub: new Hub(ctx),
      files: env.FILES,
      tz: env.TZ || 'UTC',
      verifyAccess: accessVerifier(env.ACCESS_TEAM, env.ACCESS_AUD),
      devEmail: env.DEV_AUTH_EMAIL || null,
      adminToken: env.ADMIN_TOKEN || null,
      fcm: fcmSender(env.FCM_SERVICE_ACCOUNT),
      transcribe: transcriber(env.AI),
      ctx,
    };
    this.parts = buildApp(this.services);
    void ctx.blockConcurrencyWhile(async () => {
      this.alarmAt = await ctx.storage.getAlarm();
      if (this.alarmAt === null) await this.schedule(Date.now());
    });
  }

  async fetch(req: Request): Promise<Response> {
    const res = await this.parts.app.fetch(req, this.env);
    // Anything but a plain read may have changed what is due next (a nap started, a button pressed, a socket opened).
    if (req.method !== 'GET' || res.status === 101) await this.schedule();
    return res;
  }

  async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
    // Apps only listen; they send through the API.
    const tags = this.ctx.getTags(ws);
    if (tags.includes('agent')) this.parts.buttons.onMessage(ws, data);
    else if (tags.includes('iot')) this.parts.devices.onMessage(ws, data);
    else if (tags.includes('music')) this.parts.music.onMessage(ws, data);
    else return;
    await this.schedule();
  }

  async webSocketClose(ws: WebSocket) {
    try {
      ws.close(); // answers the other side's close, or it waits for that
    } catch {
      // closed already
    }
    const tags = this.ctx.getTags(ws);
    if (tags.includes('agent')) this.parts.buttons.onClose(ws);
    else if (tags.includes('iot')) this.parts.devices.onClose(ws);
    else if (tags.includes('music')) this.parts.music.onClose(ws);
    else return;
    await this.schedule();
  }

  async webSocketError(ws: WebSocket) {
    await this.webSocketClose(ws);
  }

  async alarm() {
    this.alarmAt = null;
    const t = Date.now();
    const jobs: Record<string, () => void> = {
      buttons: () => this.parts.buttons.tick(t),
      devices: () => this.parts.devices.tick(t),
      music: () => this.parts.music.tick(t),
      'wake light': () => this.parts.wakeLight.tick(t),
      daily: () => this.daily(t),
    };
    for (const [name, job] of Object.entries(jobs)) {
      try {
        job();
      } catch (err) {
        console.error(`timed job failed: ${name}`, err);
      }
    }
    await this.schedule();
  }

  /** Once per local day: the repeating to-do items of the day, and clearing out what has expired. */
  private daily(t: number) {
    const today = localDate(t, this.services.tz);
    if (this.db.getMeta('daily') === today) return;
    this.parts.repeats.tick();
    pruneOAuth(this.db);
    pruneSessions(this.db);
    pruneUnknownRoutes(this.db, this.services.tz, t);
    pruneUsage(this.db, t);
    this.db.setMeta('daily', today);
  }

  /** Sets the alarm to when something is due next (or to `at`). */
  private async schedule(at?: number) {
    if (at === undefined) {
      const t = Date.now();
      const p = localParts(t, this.services.tz);
      // A failed daily run is tried again in a while, not only tomorrow.
      const midnight = fromLocal(p.year, p.month, p.day + 1, 0, 0, 2, this.services.tz);
      const daily = this.db.getMeta('daily') === localDate(t, this.services.tz) ? midnight : t + 60_000;
      at = Math.min(daily, this.parts.buttons.next(), this.parts.devices.next(), this.parts.music.next(), this.parts.wakeLight.next(t));
    }
    if (at === this.alarmAt) return;
    this.alarmAt = at;
    await this.ctx.storage.setAlarm(at);
  }
}
