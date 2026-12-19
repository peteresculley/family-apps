import { requireHuman, requirePerson } from './auth.js';
import type { DB } from './db.js';
import { notFound, rateLimit, readBody, type App, type Ctx, type Services } from './http.js';
import { PONG } from './hub.js';
import { HttpError, now, personIds, randomToken, sha256 } from './store.js';

// Home devices, in the Family app's Devices tab: the two baby cameras, and devices watched by a helper at home.
//
// The cameras are only addresses on the home network, plus the Tapo account's password as the cameras check it
// (a SHA-256 hash), which the Sleep app's players use to play them the way the Tapo app does; nothing here talks to them.
//
// The Worker can't reach anything on the home network, so a computer there runs laptop-iot/agent.mjs (`npm run iot`):
// a "hub". It connects out to /api/devices/agent with its token (made here, handed over by the page on that computer)
// and reads its devices every 30 s (today Tapo colour bulbs, listed in its own settings with the Tapo account, which
// never comes here). It reports what they are and their state, and sends a new report only when something changed;
// each change is kept as the device's history. A command from here only names one of the devices it reported and
// the light settings to set (on, brightness, colour); the helper checks both again. Nothing else can be sent to it.
// Every person sees and uses every device; AI assistants may too (not the cameras or the hubs' tokens).

export const HUB_TOKEN_PREFIX = 'pmi_';
const HELLO_TIMEOUT_MS = 10_000;
/** How long a request to change a light waits for the hub's answer. */
const ANSWER_MS = 10_000;
const MAX_DEVICES = 50;
const MAX_NAME = 60;
const DAY = 86_400_000;
/** A hub back within this long, with nothing changed, leaves no gap in the history. */
const BLIP_MS = 2 * 60_000;

// ---------- cameras ----------

export interface CameraDTO {
  slot: 1 | 2;
  name: string;
  /** The camera's address on the home network (IP address or name), or '' if not set up. */
  host: string;
}

/** Always both cameras, set up or not. */
export function listCameras(db: DB): CameraDTO[] {
  const rows = db.prepare('SELECT slot, name, host FROM cameras').all() as { slot: 1 | 2; name: string; host: string }[];
  return ([1, 2] as const).map((slot) => {
    const r = rows.find((x) => x.slot === slot);
    return { slot, name: r?.name ?? `Camera ${slot}`, host: r?.host ?? '' };
  });
}

/** The Tapo account's password as the cameras check it (SHA-256, upper case hex), or null if not set. */
export function tapoHash(db: DB): string | null {
  return (db.prepare('SELECT password_sha256 FROM tapo_account WHERE id = 1').get() as { password_sha256: string } | undefined)?.password_sha256 ?? null;
}

/** Sets (or, with '', removes) the Tapo account's password hash. */
export function setTapoHash(db: DB, v: unknown) {
  const hash = typeof v === 'string' ? v.trim().toUpperCase() : '';
  if (!hash) return void db.prepare('DELETE FROM tapo_account').run();
  if (!/^[0-9A-F]{64}$/.test(hash)) throw new HttpError(400, 'The hash must be a SHA-256 (64 hex digits)');
  db.prepare(
    `INSERT INTO tapo_account (id, password_sha256, updated_at) VALUES (1, ?, ?)
     ON CONFLICT (id) DO UPDATE SET password_sha256 = excluded.password_sha256, updated_at = excluded.updated_at`,
  ).run(hash, now());
}

/** The host part of an old rtsp:// camera address (backups from before the Tapo protocol). */
export function hostOfRtsp(url: string): string {
  try {
    return url ? new URL(url.replace(/^rtsp:/i, 'http:')).hostname : '';
  } catch {
    return '';
  }
}

function parseName(v: unknown, what = 'Name'): string {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s) throw new HttpError(400, `${what} is empty`);
  if (s.length > MAX_NAME) throw new HttpError(400, `${what} is too long`);
  return s;
}

/** An IP address or a name on the home network: nothing else (no port, user or path) is ever put in the Tapo address. */
function parseCameraHost(v: unknown): string {
  const s = typeof v === 'string' ? v.trim() : '';
  if (s && !/^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/i.test(s)) throw new HttpError(400, 'The camera address must be an IP address like 192.168.1.20');
  return s;
}

// ---------- lights ----------

/** What a light is set to. hue and saturation are null in white mode (colorTemp in kelvin), colorTemp null in colour mode, all three for a white-only bulb. */
export interface LightState {
  on: boolean;
  /** 1–100 */
  brightness: number;
  /** 0–360 */
  hue: number | null;
  /** 0–100 */
  saturation: number | null;
  /** kelvin, e.g. 2500–6500 */
  colorTemp: number | null;
}

/** A change to make: any of these. Colour (hue/saturation) and white (colorTemp) don't mix. */
export type LightChange = Partial<{ on: boolean; brightness: number; hue: number; saturation: number; colorTemp: number }>;

export interface LightDTO {
  id: number;
  name: string;
  model: string;
  hubId: number | null;
  hubName: string | null;
  /** Its hub is connected now, so what we know is current. */
  watched: boolean;
  /** It answered its hub's last reading. */
  reachable: boolean;
  /** The latest reading (null before the first). */
  state: LightState | null;
  /** When that was last confirmed. */
  seenAt: number | null;
  createdAt: number;
}

export type EventKind = 'state' | 'unreachable' | 'unwatched';
export interface LightEventDTO {
  id: number;
  at: number;
  kind: EventKind;
  state: LightState | null;
  /** 'app': someone in the apps (byName), 'wake': a child's wake light (childName), '': outside the apps. */
  cause: '' | 'app' | 'wake';
  byName: string | null;
  childName: string | null;
}

export interface HubDTO {
  id: number;
  name: string;
  online: boolean;
  /** null until it first connects. */
  lastSeenAt: number | null;
  addedBy: number | null;
  devices: number;
  createdAt: number;
}

const int = (v: unknown, min: number, max: number) => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;

/** A light's state as a hub reported it, or null when it doesn't make sense. */
export function cleanState(v: any): LightState | null {
  if (!v || typeof v !== 'object' || typeof v.on !== 'boolean' || !int(v.brightness, 0, 100)) return null;
  // White (colorTemp), colour (hue, saturation), or neither (a white-only bulb).
  const white = int(v.colorTemp, 1000, 10_000);
  const colour = !white && int(v.hue, 0, 360) && int(v.saturation, 0, 100);
  return {
    on: v.on,
    brightness: v.brightness,
    hue: colour ? v.hue : null,
    saturation: colour ? v.saturation : null,
    colorTemp: white ? v.colorTemp : null,
  };
}

/** A change asked for through the API; throws when it is not one. */
export function parseChange(b: any): LightChange {
  const out: LightChange = {};
  if (b?.on !== undefined) {
    if (typeof b.on !== 'boolean') throw new HttpError(400, 'on must be true or false');
    out.on = b.on;
  }
  if (b?.brightness !== undefined) {
    if (!int(b.brightness, 1, 100)) throw new HttpError(400, 'Brightness must be 1–100');
    out.brightness = b.brightness;
  }
  if (b?.hue !== undefined || b?.saturation !== undefined) {
    if (!int(b.hue, 0, 360) || !int(b.saturation, 0, 100)) throw new HttpError(400, 'A colour needs hue (0–360) and saturation (0–100)');
    out.hue = b.hue;
    out.saturation = b.saturation;
  }
  if (b?.colorTemp !== undefined) {
    if (out.hue !== undefined) throw new HttpError(400, 'Either a colour or a white (colorTemp), not both');
    if (!int(b.colorTemp, 2500, 6500)) throw new HttpError(400, 'colorTemp must be 2500–6500 (kelvin)');
    out.colorTemp = b.colorTemp;
  }
  if (!Object.keys(out).length) throw new HttpError(400, 'Nothing to change');
  return out;
}

const parseJson = (s: unknown) => {
  try {
    return typeof s === 'string' ? JSON.parse(s) : null;
  } catch {
    return null;
  }
};

/** What is attached to a hub's WebSocket (it outlives our memory, see hub.ts). */
interface HubSocket {
  /** null until its hello is accepted, and again once it is replaced or cut off. */
  hubId: number | null;
  connectedAt: number;
}

interface Cause {
  cause: 'app' | 'wake';
  by: number | null;
  childId?: number | null;
}

export function registerDeviceRoutes(app: App, s: Services) {
  const { db, hub, ctx } = s;
  const person = requirePerson(s);
  const human = requireHuman(s);

  const attached = (ws: WebSocket) => ws.deserializeAttachment() as HubSocket;
  const sockets = () => ctx.getWebSockets('iot').filter((ws) => ws.readyState === WebSocket.OPEN);
  const socketOf = (hubId: number) => sockets().find((ws) => attached(ws).hubId === hubId);
  const online = (hubId: number | null) => hubId !== null && !!socketOf(hubId);
  const cut = (ws: WebSocket, code: number, reason: string) => {
    ws.serializeAttachment({ ...attached(ws), hubId: null });
    ws.close(code, reason);
  };
  const changed = () => hub.publish(personIds(db), { type: 'devices.changed' });
  /** Requests waiting for a hub's answer to their command, by command id. Only lives as long as those requests. */
  const waiting = new Map<number, (error: string | null) => void>();

  // ---------- cameras ----------

  // With the Tapo account's password hash, so AI assistants (OAuth tokens) don't get them.
  const cameras = (c: Ctx) => c.json({ cameras: listCameras(db), tapoHash: tapoHash(db) });
  app.get('/api/devices/cameras', human, cameras);
  // Sleep pages loaded before the cameras moved here.
  app.get('/api/sleep/cameras', human, cameras);

  app.put('/api/devices/cameras/:slot', human, async (c) => {
    const body = await readBody<{ name?: string; host?: string }>(c);
    const slot = Number(c.req.param('slot'));
    if (slot !== 1 && slot !== 2) return notFound(c);
    const name = parseName(body.name);
    const host = parseCameraHost(body.host);
    db.prepare(
      `INSERT INTO cameras (slot, name, host, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (slot) DO UPDATE SET name = excluded.name, host = excluded.host, updated_at = excluded.updated_at`,
    ).run(slot, name, host, now());
    hub.publish(personIds(db), { type: 'cameras.changed' });
    return cameras(c);
  });

  // The page hashes the password; only the hash comes here.
  app.put('/api/devices/tapo', human, async (c) => {
    setTapoHash(db, (await readBody<{ hash?: string }>(c)).hash);
    hub.publish(personIds(db), { type: 'cameras.changed' });
    return cameras(c);
  });

  // ---------- lights ----------

  const LIGHT_SELECT = 'SELECT d.*, h.name AS hub_name FROM iot_devices d LEFT JOIN iot_hubs h ON h.id = d.hub_id';
  const toLight = (r: any): LightDTO => ({
    id: r.id,
    name: r.name,
    model: r.model,
    hubId: r.hub_id,
    hubName: r.hub_name,
    watched: online(r.hub_id),
    reachable: !!r.reachable,
    state: cleanState(parseJson(r.state)),
    seenAt: r.seen_at,
    createdAt: r.created_at,
  });
  const listLights = () => (db.prepare(`${LIGHT_SELECT} WHERE d.kind = 'light' ORDER BY d.name, d.id`).all() as any[]).map(toLight);
  const getLight = (id: number) => {
    const r = db.prepare(`${LIGHT_SELECT} WHERE d.id = ? AND d.kind = 'light'`).get(id);
    return r ? toLight(r) : null;
  };

  const lastEvents = (deviceId: number) =>
    db.prepare('SELECT id, at, kind, state FROM iot_events WHERE device_id = ? ORDER BY at DESC, id DESC LIMIT 2').all(deviceId) as {
      id: number;
      at: number;
      kind: EventKind;
      state: string | null;
    }[];

  /** Adds an event unless it says what the device's latest one says already. */
  function record(deviceId: number, kind: EventKind, state: LightState | null, cause?: Cause, at = now()) {
    const [last, before] = lastEvents(deviceId);
    const json = state && JSON.stringify(state);
    if (last && last.kind === kind && (kind !== 'state' || last.state === json)) return false;
    // A hub that was gone only briefly (a deploy restarts us and cuts every connection) and finds the device as it was:
    // that wasn't worth a gap in the history.
    if (kind === 'state' && last?.kind === 'unwatched' && at - last.at < BLIP_MS && before?.kind === 'state' && before.state === json && !cause) {
      db.prepare('DELETE FROM iot_events WHERE id = ?').run(last.id);
      return true;
    }
    db.prepare('INSERT INTO iot_events (device_id, at, kind, state, cause, by_user, child_id) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      deviceId,
      at,
      kind,
      json,
      cause?.cause ?? '',
      cause?.by ?? null,
      cause?.childId ?? null,
    );
    return true;
  }

  /** Every device of a hub that can't be seen any more (the hub disconnected or stopped watching it). */
  function unwatch(where: string, ...params: unknown[]) {
    const gone = db.prepare(`SELECT id FROM iot_devices WHERE ${where}`).all(...params) as { id: number }[];
    for (const d of gone) record(d.id, 'unwatched', null);
    return gone.length;
  }

  /** Sends a change to the light's hub; returns the command's id. Throws HttpError when it can't be sent now. */
  function sendLight(id: number, change: LightChange, cause: Cause): number {
    const d = db.prepare(`SELECT id, device_key, hub_id, name FROM iot_devices WHERE id = ? AND kind = 'light'`).get(id) as any;
    if (!d) throw new HttpError(404, 'Not found');
    const ws = d.hub_id !== null ? socketOf(d.hub_id) : undefined;
    if (!ws) throw new HttpError(409, `${d.name} isn't connected: its home helper is offline`);
    const cmdId = Number(
      db
        .prepare('INSERT INTO iot_commands (device_id, cause, by_user, child_id, sent_at) VALUES (?, ?, ?, ?, ?)')
        .run(d.id, cause.cause, cause.by, cause.childId ?? null, now()).lastInsertRowid,
    );
    ws.send(JSON.stringify({ type: 'set', cmdId, key: d.device_key, state: change }));
    return cmdId;
  }

  app.get('/api/devices/lights', person, (c) => c.json({ lights: listLights() }));

  /** Changes a light; answers once its hub has done it (with its new state), or with why not. */
  app.post('/api/devices/lights/:id', person, rateLimit(60, '1 minute'), async (c) => {
    const change = parseChange(await readBody(c));
    const id = Number(c.req.param('id'));
    const cmdId = sendLight(id, change, { cause: 'app', by: c.var.user.id });
    const error = await new Promise<string | null>((resolve) => {
      waiting.set(cmdId, resolve);
      setTimeout(() => resolve('No answer from the home helper'), ANSWER_MS);
    });
    waiting.delete(cmdId);
    if (error) {
      db.prepare('UPDATE iot_commands SET error = COALESCE(error, ?) WHERE id = ?').run(error, cmdId);
      throw new HttpError(502, error);
    }
    return c.json({ light: getLight(id) });
  });

  /** Forgets a light and its history (one that is gone; if its hub still watches it, it comes back). */
  app.delete('/api/devices/lights/:id', human, (c) => {
    if (!getLight(Number(c.req.param('id')))) return notFound(c);
    db.prepare('DELETE FROM iot_devices WHERE id = ?').run(Number(c.req.param('id')));
    changed();
    return c.json({ ok: true });
  });

  const toEvent = (r: any): LightEventDTO => ({
    id: r.id,
    at: r.at,
    kind: r.kind,
    state: cleanState(parseJson(r.state)),
    cause: r.cause,
    byName: r.by_name ?? null,
    childName: r.child_name ?? null,
  });
  const EVENT_SELECT = `SELECT e.*, u.display_name AS by_name, f.name AS child_name FROM iot_events e
    LEFT JOIN users u ON u.id = e.by_user LEFT JOIN family_members f ON f.id = e.child_id`;

  /** A light's history in [from, to), oldest first, and the event before it (what it was at `from`). */
  app.get('/api/devices/lights/:id/events', person, (c) => {
    const id = Number(c.req.param('id'));
    if (!getLight(id)) return notFound(c);
    const to = Number(c.req.query('to')) || now() + 60_000;
    const from = Number(c.req.query('from')) || to - DAY;
    if (to - from > 32 * DAY || to <= from) return c.json({ error: 'Range too long' }, 400);
    const events = (db.prepare(`${EVENT_SELECT} WHERE e.device_id = ? AND e.at >= ? AND e.at < ? ORDER BY e.at, e.id LIMIT 5000`).all(id, from, to) as any[]).map(toEvent);
    const before = db.prepare(`${EVENT_SELECT} WHERE e.device_id = ? AND e.at < ? ORDER BY e.at DESC, e.id DESC LIMIT 1`).get(id, from);
    return c.json({ events, before: before ? toEvent(before) : null });
  });

  // ---------- hubs ----------

  /** The hub's pings are answered while we sleep, so a connected one was last seen at its latest ping. */
  const lastSeen = (r: any) => {
    const ws = socketOf(r.id);
    const ping = ws && ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime();
    return ping ? Math.max(ping, r.last_seen_at ?? 0) : r.last_seen_at;
  };
  const toHub = (r: any): HubDTO => ({
    id: r.id,
    name: r.name,
    online: online(r.id),
    lastSeenAt: lastSeen(r),
    addedBy: r.added_by,
    devices: r.devices,
    createdAt: r.created_at,
  });
  const HUB_SELECT = 'SELECT h.*, (SELECT COUNT(*) FROM iot_devices d WHERE d.hub_id = h.id) AS devices FROM iot_hubs h';
  const listHubs = () => (db.prepare(`${HUB_SELECT} ORDER BY h.id`).all() as any[]).map(toHub);
  const getHub = (id: number) => db.prepare(`${HUB_SELECT} WHERE h.id = ?`).get(id) as any;

  /** Closes a hub's connection: what it still sends is ignored, its devices become unwatched. */
  function disconnect(hubId: number) {
    const ws = socketOf(hubId);
    if (ws) cut(ws, 4401, 'unauthorized');
    lost(hubId);
  }

  /** A hub is gone: its devices can't be seen, and its commands won't be answered. */
  function lost(hubId: number) {
    unwatch('hub_id = ?', hubId);
    const open = db
      .prepare('SELECT c.id FROM iot_commands c JOIN iot_devices d ON d.id = c.device_id WHERE d.hub_id = ? AND c.done_at IS NULL AND c.error IS NULL')
      .all(hubId) as { id: number }[];
    for (const c of open) finish(c.id, 'The home helper disconnected');
  }

  function finish(cmdId: number, error: string | null) {
    db.prepare('UPDATE iot_commands SET done_at = ?, error = ? WHERE id = ?').run(now(), error, cmdId);
    waiting.get(cmdId)?.(error);
  }

  app.get('/api/devices/hubs', human, (c) => c.json({ hubs: listHubs() }));

  /** A new hub. Its token is only shown now (the page hands it to the helper). */
  app.post('/api/devices/hubs', human, async (c) => {
    const name = parseName((await readBody<{ name?: unknown }>(c)).name, 'The computer’s name');
    const token = HUB_TOKEN_PREFIX + randomToken();
    const id = Number(
      db.prepare('INSERT INTO iot_hubs (name, token_hash, added_by, created_at) VALUES (?, ?, ?, ?)').run(name, sha256(token), c.var.user.id, now())
        .lastInsertRowid,
    );
    changed();
    return c.json({ hub: toHub(getHub(id)), token }, 201);
  });

  app.patch('/api/devices/hubs/:id', human, async (c) => {
    const name = parseName((await readBody<{ name?: unknown }>(c)).name, 'The computer’s name');
    const h = getHub(Number(c.req.param('id')));
    if (!h) return notFound(c);
    db.prepare('UPDATE iot_hubs SET name = ? WHERE id = ?').run(name, h.id);
    changed();
    return c.json({ hub: toHub(getHub(h.id)) });
  });

  /** A new token, for a lost or leaked one (or setting it up again): the old one stops working. */
  app.post('/api/devices/hubs/:id/token', human, (c) => {
    const h = getHub(Number(c.req.param('id')));
    if (!h) return notFound(c);
    const token = HUB_TOKEN_PREFIX + randomToken();
    db.prepare('UPDATE iot_hubs SET token_hash = ? WHERE id = ?').run(sha256(token), h.id);
    disconnect(h.id);
    changed();
    return c.json({ hub: toHub(getHub(h.id)), token }, 201);
  });

  /** Removes the hub. Its devices and their history stay (another hub may watch them). */
  app.delete('/api/devices/hubs/:id', human, (c) => {
    const h = getHub(Number(c.req.param('id')));
    if (!h) return notFound(c);
    disconnect(h.id);
    db.prepare('DELETE FROM iot_hubs WHERE id = ?').run(h.id);
    changed();
    return c.json({ ok: true });
  });

  // ---------- the hub's helper ----------
  //
  //   helper → {type: 'hello', token, version}             first, within 10 s
  //   server → {type: 'welcome', id, name}                  or a close with 4401
  //   helper → {type: 'devices', devices: [Reported, …]}   after the welcome, then whenever anything about them changed
  //   server → {type: 'set', cmdId, key, state: LightChange}
  //   helper → {type: 'done', cmdId, error?, device?: Reported}   device: its state after the change
  //   helper → {type: 'ping'}                               every 30 s; answered with {type: 'pong'} (by the runtime, hub.ts)
  //
  //   Reported = {key, kind: 'light', name, model, reachable, state: LightState | null}

  app.get('/api/devices/agent', (c: Ctx) => {
    if (c.req.header('upgrade')?.toLowerCase() !== 'websocket') return c.json({ error: 'Expected a WebSocket' }, 426);
    const { 0: client, 1: server } = new WebSocketPair();
    ctx.acceptWebSocket(server, ['iot']);
    server.serializeAttachment({ hubId: null, connectedAt: now() } satisfies HubSocket);
    return new Response(null, { status: 101, webSocket: client });
  });

  /** Stores one reported device of a hub; true when something changed. */
  function report(hubId: number, d: any, cause?: Cause): boolean {
    if (!d || typeof d.key !== 'string' || !d.key || d.key.length > 100 || d.kind !== 'light') return false;
    const name = typeof d.name === 'string' && d.name.trim() ? d.name.trim().slice(0, MAX_NAME) : 'Light';
    const model = typeof d.model === 'string' ? d.model.slice(0, MAX_NAME) : '';
    const state = d.reachable === true ? cleanState(d.state) : null;
    const t = now();
    let row = db.prepare('SELECT * FROM iot_devices WHERE device_key = ?').get(d.key) as any;
    if (!row) {
      const id = db
        .prepare('INSERT INTO iot_devices (device_key, hub_id, kind, name, model, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(d.key, hubId, 'light', name, model, t).lastInsertRowid;
      row = { id, hub_id: hubId, name, model, state: null, reachable: 0 };
    }
    const json = state ? JSON.stringify(state) : row.state;
    const differs = row.hub_id !== hubId || row.name !== name || row.model !== model || !!row.reachable !== !!state || json !== row.state;
    db.prepare('UPDATE iot_devices SET hub_id = ?, name = ?, model = ?, state = ?, reachable = ?, seen_at = ? WHERE id = ?').run(
      hubId,
      name,
      model,
      json,
      state ? 1 : 0,
      t,
      row.id,
    );
    const added = state ? record(row.id, 'state', state, cause, t) : record(row.id, 'unreachable', null, undefined, t);
    return differs || added;
  }

  function onMessage(ws: WebSocket, data: string | ArrayBuffer) {
    if (ws.readyState !== WebSocket.OPEN) return;
    let msg: any;
    try {
      msg = JSON.parse(String(data));
    } catch {
      return ws.close(4400, 'bad message');
    }
    const { hubId, connectedAt } = attached(ws);
    if (hubId === null) {
      const h =
        msg?.type === 'hello' && typeof msg.token === 'string' && msg.token.startsWith(HUB_TOKEN_PREFIX)
          ? (db.prepare('SELECT * FROM iot_hubs WHERE token_hash = ?').get(sha256(msg.token)) as any)
          : undefined;
      if (!h) return ws.close(4401, 'unauthorized');
      // The same hub connecting again (say, after a network change) replaces its old connection.
      const old = socketOf(h.id);
      if (old) cut(old, 4409, 'replaced');
      ws.serializeAttachment({ hubId: h.id, connectedAt } satisfies HubSocket);
      db.prepare('UPDATE iot_hubs SET last_seen_at = ? WHERE id = ?').run(now(), h.id);
      ws.send(JSON.stringify({ type: 'welcome', id: h.id, name: h.name }));
      changed();
    } else if (msg?.type === 'ping') {
      ws.send(PONG);
    } else if (msg?.type === 'devices' && Array.isArray(msg.devices) && msg.devices.length <= MAX_DEVICES) {
      let any = false;
      for (const d of msg.devices) any = report(hubId, d) || any;
      // Devices it no longer watches.
      const keys = msg.devices.map((d: any) => d?.key).filter((k: unknown) => typeof k === 'string');
      const gone = db
        .prepare(`SELECT id FROM iot_devices WHERE hub_id = ? AND device_key NOT IN (SELECT value FROM json_each(?))`)
        .all(hubId, JSON.stringify(keys)) as { id: number }[];
      for (const d of gone) {
        record(d.id, 'unwatched', null);
        db.prepare('UPDATE iot_devices SET hub_id = NULL WHERE id = ?').run(d.id);
      }
      if (any || gone.length) changed();
    } else if (msg?.type === 'done' && Number.isInteger(msg.cmdId)) {
      // Only this hub's own commands.
      const cmd = db
        .prepare('SELECT c.* FROM iot_commands c JOIN iot_devices d ON d.id = c.device_id WHERE c.id = ? AND d.hub_id = ? AND c.done_at IS NULL')
        .get(msg.cmdId, hubId) as any;
      if (!cmd) return;
      const error = msg.error ? String(msg.error).slice(0, 300) : null;
      if (msg.device) report(hubId, msg.device, { cause: cmd.cause, by: cmd.by_user, childId: cmd.child_id });
      finish(cmd.id, error);
      changed();
    }
  }

  function onClose(ws: WebSocket) {
    const { hubId } = attached(ws);
    if (hubId === null) return;
    ws.serializeAttachment({ ...attached(ws), hubId: null });
    db.prepare('UPDATE iot_hubs SET last_seen_at = ? WHERE id = ?').run(now(), hubId);
    lost(hubId);
    changed();
  }

  const silent = () => sockets().filter((ws) => attached(ws).hubId === null);

  /** Helpers that never said hello. */
  function tick(t = now()) {
    for (const ws of silent()) if (attached(ws).connectedAt + HELLO_TIMEOUT_MS <= t) ws.close(4401, 'unauthorized');
  }
  const next = () => Math.min(Infinity, ...silent().map((ws) => attached(ws).connectedAt + HELLO_TIMEOUT_MS));

  // Connections survive the Durable Object going to sleep, but not a deploy: devices of a hub that isn't connected any
  // more aren't watched (record() adds that only once).
  const watchedHubs = new Set(sockets().map((ws) => attached(ws).hubId).filter((id) => id !== null));
  unwatch(`hub_id IS NULL OR hub_id NOT IN (SELECT value FROM json_each(?))`, JSON.stringify([...watchedHubs]));

  return { sendLight, listLights, onMessage, onClose, tick, next };
}

/** What other apps (Sleep's wake light) may do with home devices. */
export type DevicesApi = ReturnType<typeof registerDeviceRoutes>;
