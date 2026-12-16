import { requireHuman } from './auth.js';
import type { DB } from './db.js';
import { notFound, rateLimit, readBody, type App, type Ctx, type Services } from './http.js';
import { PONG } from './hub.js';
import { HttpError, now, personIds, randomToken, sha256 } from './store.js';

// Buttons: a person presses a button on their phone and a script runs on their own computer.
//
// The computer runs the helper in laptop-buttons/ (`npm run buttons`). It connects out to /api/buttons/agent with
// the computer's token (made here, shown once) and reports the scripts in its folder. A press sends it only a
// script's name; the helper runs a script only if it is in that folder, with no arguments. So nothing here (nor
// anyone who takes over the server or an account) can make a computer run anything its owner didn't put there.
//
// A button belongs to its computer's owner and only they see it, unless they share it: then every person can see
// and press it (only the owner changes it). The output of a run is shown to the owner and to whoever pressed.
// Not for bots or AI assistants.

export const MACHINE_TOKEN_PREFIX = 'pmb_';
/** The helper stops a script after 5 minutes; this catches a helper that never answers. */
const RUN_TIMEOUT_MS = 6 * 60_000;
const HELLO_TIMEOUT_MS = 10_000;
const MAX_OUTPUT = 4000;
const MAX_SCRIPTS = 300;
/** A file name in the folder: no folders, no hidden files, no control characters. */
const SCRIPT_NAME = /^[^/\\\x00-\x1f.][^/\\\x00-\x1f]{0,199}$/;
const COLOR = /^#[0-9a-f]{6}$/i;

type RunStatus = 'running' | 'ok' | 'failed' | 'timeout' | 'lost';

export interface ButtonRunDTO {
  id: number;
  buttonId: number | null;
  status: RunStatus;
  exitCode: number | null;
  /** The last lines the script printed; null for someone else's press on a shared button. */
  output: string | null;
  pressedBy: number | null;
  startedAt: number;
  finishedAt: number | null;
}

export interface ButtonDTO {
  id: number;
  machineId: number;
  machineName: string;
  ownerId: number;
  ownerName: string;
  mine: boolean;
  script: string;
  label: string;
  /** An emoji (or a few characters); '' for none. */
  icon: string;
  /** #rrggbb; '' for the app's colour. */
  color: string;
  shared: boolean;
  /** Ask "Run …?" before running. */
  confirm: boolean;
  position: number;
  /** The computer is connected now. */
  online: boolean;
  /** The script is still in the computer's folder (as it last reported). */
  scriptFound: boolean;
  lastRun: ButtonRunDTO | null;
  createdAt: number;
}

export interface MachineDTO {
  id: number;
  name: string;
  online: boolean;
  /** null until the helper first connects. */
  lastSeenAt: number | null;
  scripts: string[];
  createdAt: number;
}

interface MachineRow {
  id: number;
  owner_id: number;
  name: string;
  token_hash: string;
  scripts: string;
  last_seen_at: number | null;
  created_at: number;
}

const parseScripts = (s: string): string[] => {
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
};

const cleanScripts = (v: unknown): string[] | null =>
  Array.isArray(v) && v.length <= MAX_SCRIPTS && v.every((s) => typeof s === 'string' && SCRIPT_NAME.test(s))
    ? [...new Set(v as string[])].sort((a, b) => a.localeCompare(b))
    : null;

function machineForToken(db: DB, token: string): MachineRow | undefined {
  if (!token.startsWith(MACHINE_TOKEN_PREFIX)) return undefined;
  return db
    .prepare(
      `SELECT m.* FROM button_machines m JOIN users u ON u.id = m.owner_id
       WHERE m.token_hash = ? AND u.disabled_at IS NULL AND u.is_bot = 0`,
    )
    .get(sha256(token)) as MachineRow | undefined;
}

/** What is attached to a helper's WebSocket (it outlives our memory, see hub.ts). */
interface Agent {
  /** null until its hello is accepted, and again once it is replaced or cut off. */
  machineId: number | null;
  connectedAt: number;
}

export function registerButtonRoutes(app: App, s: Services) {
  const { db, hub, ctx } = s;
  const attached = (ws: WebSocket) => ws.deserializeAttachment() as Agent;
  const sockets = () => ctx.getWebSockets('agent').filter((ws) => ws.readyState === WebSocket.OPEN);
  /** The connected helper of a computer. */
  const agentOf = (machineId: number) => sockets().find((ws) => attached(ws).machineId === machineId);
  const online = (machineId: number) => !!agentOf(machineId);
  /** Closes a helper's connection; what it still sends is ignored. */
  const cut = (ws: WebSocket, code: number, reason: string) => {
    ws.serializeAttachment({ ...attached(ws), machineId: null });
    ws.close(code, reason);
  };

  const changed = () => hub.publish(personIds(db), { type: 'buttons.changed' });

  const auth = requireHuman(s);

  const toRun = (r: any, viewer: number, ownerId: number): ButtonRunDTO => ({
    id: r.id,
    buttonId: r.button_id,
    status: r.status,
    exitCode: r.exit_code,
    output: viewer === ownerId || viewer === r.pressed_by ? r.output : null,
    pressedBy: r.pressed_by,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
  });

  const lastRun = (buttonId: number) => db.prepare('SELECT * FROM button_runs WHERE button_id = ? ORDER BY id DESC LIMIT 1').get(buttonId);

  function toButton(b: any, viewer: number): ButtonDTO {
    const run = lastRun(b.id);
    return {
      id: b.id,
      machineId: b.machine_id,
      machineName: b.machine_name,
      ownerId: b.owner_id,
      ownerName: b.owner_name,
      mine: b.owner_id === viewer,
      script: b.script,
      label: b.label,
      icon: b.icon,
      color: b.color,
      shared: !!b.shared,
      confirm: !!b.confirm,
      position: b.position,
      online: online(b.machine_id),
      scriptFound: parseScripts(b.scripts).includes(b.script),
      lastRun: run ? toRun(run, viewer, b.owner_id) : null,
      createdAt: b.created_at,
    };
  }

  const BUTTON_SELECT = `SELECT b.*, m.owner_id, m.name AS machine_name, m.scripts, u.display_name AS owner_name
    FROM buttons b JOIN button_machines m ON m.id = b.machine_id JOIN users u ON u.id = m.owner_id`;

  /** Buttons this person can see: their own, then the ones others shared. */
  const visibleButtons = (viewer: number) =>
    (
      db
        .prepare(`${BUTTON_SELECT} WHERE m.owner_id = ? OR b.shared = 1 ORDER BY m.owner_id = ? DESC, m.owner_id, b.position, b.id`)
        .all(viewer, viewer) as any[]
    ).map((b) => toButton(b, viewer));

  /** A button this person can see (and press), or undefined. */
  const visibleButton = (id: number, viewer: number) =>
    db.prepare(`${BUTTON_SELECT} WHERE b.id = ? AND (m.owner_id = ? OR b.shared = 1)`).get(id, viewer) as any;

  /** The helper's pings are answered while we sleep, so a connected one was last seen at its latest ping. */
  const lastSeen = (m: MachineRow) => {
    const ws = agentOf(m.id);
    const ping = ws && ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime();
    return ping ? Math.max(ping, m.last_seen_at ?? 0) : m.last_seen_at;
  };

  const toMachine = (m: MachineRow): MachineDTO => ({
    id: m.id,
    name: m.name,
    online: online(m.id),
    lastSeenAt: lastSeen(m),
    scripts: parseScripts(m.scripts),
    createdAt: m.created_at,
  });

  const ownMachine = (id: number, owner: number) =>
    db.prepare('SELECT * FROM button_machines WHERE id = ? AND owner_id = ?').get(id, owner) as MachineRow | undefined;

  function finishRun(runId: number, status: RunStatus, exitCode: number | null, output: string) {
    const res = db
      .prepare(`UPDATE button_runs SET status = ?, exit_code = ?, output = ?, finished_at = ? WHERE id = ? AND status = 'running'`)
      .run(status, exitCode, output.slice(-MAX_OUTPUT), now(), runId);
    if (res.changes) changed();
  }

  function disconnect(machineId: number, code = 4401, reason = 'unauthorized') {
    const ws = agentOf(machineId);
    if (ws) cut(ws, code, reason);
    loseRuns(machineId);
  }

  function loseRuns(machineId: number) {
    const open = db.prepare(`SELECT id FROM button_runs WHERE machine_id = ? AND status = 'running'`).all(machineId) as { id: number }[];
    for (const r of open) finishRun(r.id, 'lost', null, 'The computer disconnected before the script finished.');
  }

  // ---------- the person's API ----------

  app.get('/api/buttons', auth, (c) => {
    const me = c.var.user.id;
    const machines = (db.prepare('SELECT * FROM button_machines WHERE owner_id = ? ORDER BY id').all(me) as MachineRow[]).map(toMachine);
    return c.json({ buttons: visibleButtons(me), machines });
  });

  type ButtonBody = {
    machineId?: unknown;
    script?: unknown;
    label?: unknown;
    icon?: unknown;
    color?: unknown;
    shared?: unknown;
    confirm?: unknown;
  };

  /** Validated fields from a body; `partial` for PATCH (missing fields stay as they are). */
  function readButton(body: ButtonBody, partial: boolean, owner: number) {
    const out: Record<string, unknown> = {};
    if (body.machineId !== undefined || !partial) {
      const m = ownMachine(Number(body.machineId), owner);
      if (!m) throw new Error('Pick one of your computers');
      out.machine_id = m.id;
    }
    if (body.script !== undefined || !partial) {
      if (typeof body.script !== 'string' || !SCRIPT_NAME.test(body.script)) throw new Error('Pick a script');
      out.script = body.script;
    }
    if (body.label !== undefined || !partial) {
      const label = typeof body.label === 'string' ? body.label.trim() : '';
      if (!label || label.length > 60) throw new Error('Give the button a name (up to 60 characters)');
      out.label = label;
    }
    if (body.icon !== undefined) {
      const icon = typeof body.icon === 'string' ? body.icon.trim() : '';
      if ([...icon].length > 4) throw new Error('The icon is one emoji or a few letters');
      out.icon = icon;
    }
    if (body.color !== undefined) {
      if (body.color !== '' && !(typeof body.color === 'string' && COLOR.test(body.color))) throw new Error('Bad colour');
      out.color = body.color;
    }
    if (body.shared !== undefined) out.shared = body.shared ? 1 : 0;
    if (body.confirm !== undefined) out.confirm = body.confirm ? 1 : 0;
    return out;
  }

  app.post('/api/buttons', auth, async (c) => {
    const body = await readBody<ButtonBody>(c);
    const me = c.var.user.id;
    let f;
    try {
      f = readButton(body, false, me);
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
    const t = now();
    const max = db
      .prepare('SELECT MAX(b.position) AS p FROM buttons b JOIN button_machines m ON m.id = b.machine_id WHERE m.owner_id = ?')
      .get(me) as { p: number | null };
    const id = Number(
      db
        .prepare(
          `INSERT INTO buttons (machine_id, script, label, icon, color, shared, confirm, position, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(f.machine_id, f.script, f.label, f.icon ?? '', f.color ?? '', f.shared ?? 0, f.confirm ?? 0, (max.p ?? 0) + 1, t, t)
        .lastInsertRowid,
    );
    changed();
    return c.json({ button: toButton(visibleButton(id, me), me) }, 201);
  });

  /** The button, if this person owns it; else throws a 404 (or 403 when they can see it but it's someone else's). */
  function ownButton(id: number, me: number) {
    const b = visibleButton(id, me);
    if (!b) throw new HttpError(404, 'Not found');
    if (b.owner_id !== me) throw new HttpError(403, 'Only its owner can change this button');
    return b;
  }

  app.patch('/api/buttons/:id', auth, async (c) => {
    const body = await readBody<ButtonBody>(c);
    const me = c.var.user.id;
    const b = ownButton(Number(c.req.param('id')), me);
    let f;
    try {
      f = readButton(body, true, me);
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
    const cols = Object.keys(f);
    if (cols.length) {
      db.prepare(`UPDATE buttons SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(
        ...cols.map((c) => f[c]),
        now(),
        b.id,
      );
      changed();
    }
    return c.json({ button: toButton(visibleButton(b.id, me), me) });
  });

  app.delete('/api/buttons/:id', auth, (c) => {
    const b = ownButton(Number(c.req.param('id')), c.var.user.id);
    db.prepare('DELETE FROM buttons WHERE id = ?').run(b.id);
    changed();
    return c.json({ ok: true });
  });

  /** Puts one of this person's buttons just after another of theirs (or first, when afterId is null). */
  app.post('/api/buttons/:id/move', auth, async (c) => {
    const body = await readBody<{ afterId?: number | null }>(c);
    const me = c.var.user.id;
    const b = ownButton(Number(c.req.param('id')), me);
    const afterId = body.afterId ?? null;
    const mine = (
      db
        .prepare(
          `SELECT b.id, b.position FROM buttons b JOIN button_machines m ON m.id = b.machine_id
           WHERE m.owner_id = ? AND b.id != ? ORDER BY b.position, b.id`,
        )
        .all(me, b.id) as { id: number; position: number }[]
    );
    const at = afterId === null ? -1 : mine.findIndex((x) => x.id === afterId);
    if (afterId !== null && at < 0) return c.json({ error: 'Bad afterId' }, 400);
    const prev = mine[at]?.position, next = mine[at + 1]?.position;
    const position = prev === undefined ? (next ?? 1) - 1 : next === undefined ? prev + 1 : (prev + next) / 2;
    db.prepare('UPDATE buttons SET position = ?, updated_at = ? WHERE id = ?').run(position, now(), b.id);
    changed();
    return c.json({ button: toButton(visibleButton(b.id, me), me) });
  });

  /** Presses a button as person `by` (who must be able to see it); throws HttpError if it can't run now. */
  function press(id: number, by: number): ButtonRunDTO {
    const b = visibleButton(id, by);
    if (!b) throw new HttpError(404, 'Not found');
    const ws = agentOf(b.machine_id);
    if (!ws) throw new HttpError(409, `${b.machine_name} is offline`);
    if (!parseScripts(b.scripts).includes(b.script))
      throw new HttpError(409, `${b.script} is no longer in ${b.machine_name}'s folder`);
    if (db.prepare(`SELECT 1 FROM button_runs WHERE button_id = ? AND status = 'running'`).get(b.id))
      throw new HttpError(409, 'Already running');
    const runId = Number(
      db
        .prepare(
          `INSERT INTO button_runs (button_id, machine_id, script, pressed_by, status, started_at) VALUES (?, ?, ?, ?, 'running', ?)`,
        )
        .run(b.id, b.machine_id, b.script, by, now()).lastInsertRowid,
    );
    ws.send(JSON.stringify({ type: 'run', runId, script: b.script }));
    changed();
    return toRun(db.prepare('SELECT * FROM button_runs WHERE id = ?').get(runId), by, b.owner_id);
  }

  app.post(
    '/api/buttons/:id/run',
    auth, rateLimit(30, '1 minute'),
    (c) => {
      const me = c.var.user.id;
      const run = press(Number(c.req.param('id')), me);
      return c.json({ run }, 202);
    },
  );

  /** Recent presses: all of them for the owner, one's own for others. */
  app.get('/api/buttons/:id/runs', auth, (c) => {
    const me = c.var.user.id;
    const b = visibleButton(Number(c.req.param('id')), me);
    if (!b) return notFound(c);
    const rows = db
      .prepare(`SELECT * FROM button_runs WHERE button_id = ? AND (? OR pressed_by = ?) ORDER BY id DESC LIMIT 20`)
      .all(b.id, b.owner_id === me ? 1 : 0, me);
    return c.json({ runs: rows.map((r) => toRun(r, me, b.owner_id)) });
  });

  // ---------- computers ----------

  const machineName = (v: unknown) => {
    const name = typeof v === 'string' ? v.trim() : '';
    return name && name.length <= 60 ? name : null;
  };

  /** A new computer. Its token is only shown now. */
  app.post('/api/buttons/machines', auth, async (c) => {
    const body = await readBody<{ name?: unknown }>(c);
    const name = machineName(body.name);
    if (!name) return c.json({ error: 'Give the computer a name (up to 60 characters)' }, 400);
    const token = MACHINE_TOKEN_PREFIX + randomToken();
    const id = Number(
      db
        .prepare('INSERT INTO button_machines (owner_id, name, token_hash, created_at) VALUES (?, ?, ?, ?)')
        .run(c.var.user.id, name, sha256(token), now()).lastInsertRowid,
    );
    changed();
    return c.json({ machine: toMachine(ownMachine(id, c.var.user.id)!), token }, 201);
  });

  app.patch('/api/buttons/machines/:id', auth, async (c) => {
    const body = await readBody<{ name?: unknown }>(c);
    const m = ownMachine(Number(c.req.param('id')), c.var.user.id);
    if (!m) return notFound(c);
    const name = machineName(body.name);
    if (!name) return c.json({ error: 'Give the computer a name (up to 60 characters)' }, 400);
    db.prepare('UPDATE button_machines SET name = ? WHERE id = ?').run(name, m.id);
    changed();
    return c.json({ machine: toMachine(ownMachine(m.id, c.var.user.id)!) });
  });

  /** A new token, for a lost or leaked one: the old one stops working and its helper is disconnected. */
  app.post('/api/buttons/machines/:id/token', auth, (c) => {
    const m = ownMachine(Number(c.req.param('id')), c.var.user.id);
    if (!m) return notFound(c);
    const token = MACHINE_TOKEN_PREFIX + randomToken();
    db.prepare('UPDATE button_machines SET token_hash = ? WHERE id = ?').run(sha256(token), m.id);
    disconnect(m.id);
    changed();
    return c.json({ machine: toMachine(ownMachine(m.id, c.var.user.id)!), token }, 201);
  });

  /** Removes the computer and its buttons. */
  app.delete('/api/buttons/machines/:id', auth, (c) => {
    const m = ownMachine(Number(c.req.param('id')), c.var.user.id);
    if (!m) return notFound(c);
    disconnect(m.id);
    db.prepare('DELETE FROM button_machines WHERE id = ?').run(m.id);
    changed();
    return c.json({ ok: true });
  });

  // ---------- the computer's helper ----------
  //
  //   helper → {type: 'hello', token, scripts: [...]}   first, within 10 s
  //   server → {type: 'welcome', id, name}                  or a close with 4401
  //   server → {type: 'run', runId, script}
  //   helper → {type: 'scripts', scripts: [...]}         when the folder changes
  //   helper → {type: 'done', runId, exitCode, output, timedOut?}
  //   helper → {type: 'ping'}                             every 30 s; answered with {type: 'pong'} (by the runtime, hub.ts)

  app.get('/api/buttons/agent', (c: Ctx) => {
    if (c.req.header('upgrade')?.toLowerCase() !== 'websocket') return c.json({ error: 'Expected a WebSocket' }, 426);
    const { 0: client, 1: server } = new WebSocketPair();
    ctx.acceptWebSocket(server, ['agent']);
    server.serializeAttachment({ machineId: null, connectedAt: now() } satisfies Agent);
    return new Response(null, { status: 101, webSocket: client });
  });

  function onMessage(ws: WebSocket, data: string | ArrayBuffer) {
    if (ws.readyState !== WebSocket.OPEN) return;
    let msg: any;
    try {
      msg = JSON.parse(String(data));
    } catch {
      return ws.close(4400, 'bad message');
    }
    const { machineId, connectedAt } = attached(ws);
    if (machineId === null) {
      const m = msg?.type === 'hello' && typeof msg.token === 'string' ? machineForToken(db, msg.token) : undefined;
      if (!m) return ws.close(4401, 'unauthorized');
      // The same computer connecting again (say, after a network change) replaces its old connection.
      const old = agentOf(m.id);
      if (old) cut(old, 4409, 'replaced');
      ws.serializeAttachment({ machineId: m.id, connectedAt } satisfies Agent);
      if (old) loseRuns(m.id);
      const scripts = cleanScripts(msg.scripts) ?? [];
      db.prepare('UPDATE button_machines SET scripts = ?, last_seen_at = ? WHERE id = ?').run(JSON.stringify(scripts), now(), m.id);
      ws.send(JSON.stringify({ type: 'welcome', id: m.id, name: m.name }));
      changed();
    } else if (msg?.type === 'ping') {
      ws.send(PONG);
    } else if (msg?.type === 'scripts') {
      const scripts = cleanScripts(msg.scripts);
      if (!scripts) return;
      db.prepare('UPDATE button_machines SET scripts = ?, last_seen_at = ? WHERE id = ?').run(JSON.stringify(scripts), now(), machineId);
      changed();
    } else if (msg?.type === 'done' && Number.isInteger(msg.runId)) {
      // Only this computer's own runs.
      const run = db.prepare(`SELECT id FROM button_runs WHERE id = ? AND machine_id = ?`).get(msg.runId, machineId);
      if (!run) return;
      const exitCode = Number.isInteger(msg.exitCode) ? msg.exitCode : null;
      const output = typeof msg.output === 'string' ? msg.output : '';
      finishRun(msg.runId, msg.timedOut ? 'timeout' : exitCode === 0 ? 'ok' : 'failed', exitCode, output);
    }
  }

  function onClose(ws: WebSocket) {
    const { machineId } = attached(ws);
    if (machineId === null) return;
    ws.serializeAttachment({ ...attached(ws), machineId: null });
    db.prepare('UPDATE button_machines SET last_seen_at = ? WHERE id = ?').run(now(), machineId);
    loseRuns(machineId);
    changed();
  }

  /** Cuts off a person's computers, after their account was disabled. */
  function disconnectOwner(ownerId: number) {
    for (const m of db.prepare('SELECT id FROM button_machines WHERE owner_id = ?').all(ownerId) as { id: number }[]) disconnect(m.id);
    changed();
  }

  const running = () => db.prepare(`SELECT id, machine_id, started_at FROM button_runs WHERE status = 'running'`).all() as { id: number; machine_id: number; started_at: number }[];
  const silent = () => sockets().filter((ws) => attached(ws).machineId === null);

  /** Runs that were never answered, and helpers that never said hello. */
  function tick(t = now()) {
    for (const r of running()) if (r.started_at + RUN_TIMEOUT_MS <= t) finishRun(r.id, 'timeout', null, 'No answer from the computer.');
    for (const ws of silent()) if (attached(ws).connectedAt + HELLO_TIMEOUT_MS <= t) ws.close(4401, 'unauthorized');
  }

  /** When tick() next has something to do. */
  const next = () =>
    Math.min(Infinity, ...running().map((r) => r.started_at + RUN_TIMEOUT_MS), ...silent().map((ws) => attached(ws).connectedAt + HELLO_TIMEOUT_MS));

  // Connections survive the Durable Object going to sleep, but not a deploy: runs of a computer that isn't connected
  // any more will never be answered.
  for (const r of running()) if (!online(r.machine_id)) finishRun(r.id, 'lost', null, 'The computer disconnected before the script finished.');

  return { press, visibleButtons, onMessage, onClose, disconnectOwner, tick, next };
}

/** What other apps (Sleep's wake light) may do with buttons: list the ones a person can see, press one as them. */
export type ButtonsApi = ReturnType<typeof registerButtonRoutes>;
