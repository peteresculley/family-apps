import crypto from 'node:crypto';
import { notFound, readBody, type App, type Services } from './http.js';
import { TABLES } from './schema.js';
import type { ButtonsApi } from './buttons.js';
import {
  createApiToken,
  createConversation,
  createUser,
  deletionPlan,
  deleteUser,
  getUserByName,
  HttpError,
  linkEmail,
  listApiTokens,
  listOAuthGrants,
  listSessions,
  listUsers,
  memberIds,
  personIds,
  revokeApiTokens,
  revokeOAuthGrants,
  setDisabled,
  setWebhook,
  signOutEverywhere,
  type UserRow,
} from './store.js';
import { listUnknownRoutes } from './unknownRoutes.js';
import { fillNutrition } from './dishes.js';
import { hostOfRtsp, setTapoHash, tapoHash } from './devices.js';
import { newImproverToken } from './improve.js';
import { locationAdmin } from './location.js';

// Account administration, for scripts/admin.mjs (`npm run admin`) with the ADMIN_TOKEN secret. One POST per command,
// with its arguments as JSON. Without the secret these routes don't exist.

type Args = Record<string, any>;

export function registerAdminRoutes(app: App, s: Services, buttons: ButtonsApi) {
  const { db, hub, files } = s;

  const need = (a: Args, key = 'user'): UserRow => {
    if (typeof a[key] !== 'string' || !a[key]) throw new HttpError(400, `Missing ${key}`);
    return getUserByName(db, a[key]) ?? fail(404, `No such user: ${a[key]}`);
  };
  const fail = (status: number, message: string): never => {
    throw new HttpError(status, message);
  };
  const bot = (a: Args) => {
    const u = need(a);
    return u.is_bot ? u : fail(400, `"${u.username}" is a person; tokens are for bots.`);
  };

  const commands: Record<string, (a: Args) => unknown> = {
    users: () => ({
      users: listUsers(db).map((u) => ({ id: u.id, username: u.username, name: u.display_name, kind: u.is_bot ? 'bot' : 'person', email: u.email, disabled: !!u.disabled_at, webhook: u.webhook_url })),
      unlinked: db.prepare('SELECT email, last_seen_at AS lastSeenAt FROM unlinked_logins ORDER BY last_seen_at DESC').all(),
    }),
    'user-add': (a) => {
      if (typeof a.username !== 'string' || !/^[\w.-]{1,40}$/.test(a.username)) fail(400, 'Bad username');
      if (getUserByName(db, a.username)) fail(409, `${a.username} exists already`);
      const u = createUser(db, { username: a.username, displayName: a.name || a.username, email: a.email });
      return { id: u.id };
    },
    link: (a) => {
      const u = need(a);
      if (u.is_bot) fail(400, 'Bots have no email');
      if (a.email !== null && !/^[^@\s]+@[^@\s]+$/.test(String(a.email))) fail(400, 'Bad email');
      linkEmail(db, u.id, a.email);
      hub.disconnect(u.id, 'cookie');
      return { ok: true };
    },
    disable: (a) => {
      const u = need(a);
      setDisabled(db, u.id, true);
      hub.disconnect(u.id);
      buttons.disconnectOwner(u.id);
      return { ok: true };
    },
    enable: (a) => (setDisabled(db, need(a).id, false), { ok: true }),
    'deletion-plan': (a) => deletionPlan(db, need(a).id),
    delete: async (a) => {
      const u = need(a);
      hub.disconnect(u.id);
      buttons.disconnectOwner(u.id);
      const gone = deleteUser(db, u.id);
      if (gone.length) await files.delete(gone.map((f) => `uploads/${f}`));
      return { files: gone.length };
    },
    convos: () => ({
      conversations: (db.prepare('SELECT id, kind, title FROM conversations ORDER BY id').all() as { id: number; kind: string; title: string | null }[])
        .map((c) => ({ ...c, members: memberIds(db, c.id).map((id) => listUsers(db).find((u) => u.id === id)?.username) })),
    }),
    'convo-add': (a) => {
      const names: string[] = Array.isArray(a.users) ? a.users : [];
      if (names.length < 2) fail(400, 'Give at least two users');
      const ids = names.map((n) => need({ user: n }).id);
      const kind = ids.length === 2 && !a.title ? 'direct' : 'group';
      return { kind, id: createConversation(db, { kind, title: a.title ?? null, memberIds: ids }) };
    },
    tokens: (a) => ({ tokens: listApiTokens(db, bot(a).id) }),
    /** A new API token for a bot, made if it doesn't exist; with a webhook, also the secret it is signed with. */
    'token-add': (a) => {
      if (typeof a.user !== 'string' || !/^[\w.-]{1,40}$/.test(a.user)) fail(400, 'Bad username');
      if (a.webhook && !/^https?:\/\//.test(a.webhook)) fail(400, 'Bad webhook URL');
      const u = getUserByName(db, a.user) ? bot(a) : createUser(db, { username: a.user, displayName: a.name || a.user, isBot: true });
      const secret = a.webhook && !a.noSecret ? crypto.randomBytes(24).toString('base64url') : null;
      if (a.webhook) setWebhook(db, u.id, a.webhook, secret);
      return { token: createApiToken(db, u.id, 'cli'), webhookSecret: secret };
    },
    'token-revoke': (a) => {
      const u = bot(a);
      const revoked = revokeApiTokens(db, u.id, a.id ?? null);
      hub.disconnect(u.id);
      return { revoked };
    },
    assistants: (a) => ({ assistants: listOAuthGrants(db, need(a).id) }),
    'assistant-revoke': (a) => {
      const u = need(a);
      const revoked = revokeOAuthGrants(db, u.id, a.id === undefined ? null : Number(a.id));
      hub.disconnect(u.id, 'oauth');
      return { revoked };
    },
    /** A person's signed-in browsers and Android apps. */
    devices: (a) => ({ devices: listSessions(db, need(a).id) }),
    /** Signs out one device (`id`), or all of them. */
    'sign-out': (a) => {
      const u = need(a);
      if (a.id === undefined) {
        const signedOut = signOutEverywhere(db, u.id);
        hub.disconnect(u.id, 'cookie');
        return { signedOut };
      }
      const row = db.prepare('DELETE FROM sessions WHERE user_id = ? AND id = ? RETURNING token_hash').get(u.id, Number(a.id)) as { token_hash: string } | undefined;
      if (row) hub.disconnect(u.id, 'cookie', row.token_hash);
      return { signedOut: row ? 1 : 0 };
    },
    /** The Tapo account's password hash the cameras are played with ('' removes it). */
    'tapo-hash': (a) => (setTapoHash(db, a.hash ?? ''), { set: tapoHash(db) !== null }),
    /** Who shares their location on the Family app's Map (never where they are). */
    location: () => ({ people: locationAdmin.list(db) }),
    'location-allow': (a) => (locationAdmin.allow(db, need(a).id), { people: locationAdmin.list(db) }),
    'location-remove': (a) => ({ removed: locationAdmin.remove(db, need(a).id), people: locationAdmin.list(db) }),
    /** The key of the computer that improves the apps (laptop-improve/); a new one replaces the old. */
    'improver-token': () => ({ token: newImproverToken(db) }),
    /** Adds estimates to foods recorded without them (all of them or none), and says which still lack some. */
    nutrition: (a) => {
      const done = fillNutrition(db, a.estimates ?? []);
      if (done.changed) hub.publish(personIds(db), { type: 'meals.changed' });
      return done;
    },
    'unknown-routes': (a) => ({ routes: listUnknownRoutes(db, Number(a.days) || 7, s.tz) }),
    /** Rows per table, to compare with where an import came from. */
    counts: () => Object.fromEntries(TABLES.map((t) => [t, (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n])),
    /** Everything, in the form `import` takes: a backup. Holds secrets (token hashes, the Tapo password hash). */
    export: () => ({ tables: Object.fromEntries(TABLES.map((t) => [t, db.prepare(`SELECT * FROM ${t}`).all()])) }),
    import: (a) => importData(a.tables, a.replace === true),
  };

  /**
   * Moving in from the old server, or putting back a backup: fills every table from {table: [row, …]}. Refuses when there are users already, unless
   * `replace` (then everything is wiped first). All or nothing.
   */
  function importData(tables: Record<string, Args[]>, replace: boolean) {
    if (!tables || typeof tables !== 'object') fail(400, 'tables missing');
    // Backups from before the Family app call the family_members table children.
    if (tables.children && !tables.family_members) {
      tables = { ...tables, family_members: tables.children };
      delete tables.children;
    }
    // Backups from before the Tapo protocol have the cameras' RTSP addresses.
    if (tables.cameras?.some((r) => 'url' in r)) {
      tables = { ...tables, cameras: tables.cameras.map(({ url, ...r }) => ({ ...r, host: hostOfRtsp(String(url ?? '')) })) };
    }
    // Backups from before the Gigatron tools were removed have their shop logins, which are dropped.
    if ('gigatron_accounts' in tables) {
      tables = { ...tables };
      delete tables.gigatron_accounts;
    }
    const unknown = Object.keys(tables).filter((t) => !TABLES.includes(t));
    if (unknown.length) fail(400, `Unknown tables: ${unknown.join(', ')}`);
    if (!replace && listUsers(db).length) fail(409, 'There is data already (pass replace to wipe it first)');
    db.transaction(() => {
      for (const t of ['location_latest', 'push_subscriptions', 'sessions']) db.prepare(`DELETE FROM ${t}`).run(); // not in backups
      for (const t of [...TABLES].reverse()) db.prepare(`DELETE FROM ${t}`).run();
      for (const t of TABLES) {
        const columns = new Set((db.prepare(`SELECT name FROM pragma_table_info('${t}')`).all() as { name: string }[]).map((r) => r.name));
        for (const row of tables[t] ?? []) {
          const cols = Object.keys(row);
          const odd = cols.filter((c) => !columns.has(c));
          if (odd.length) fail(400, `${t} has no column ${odd.join(', ')}`);
          db.prepare(`INSERT INTO ${t} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => row[c]));
        }
      }
    })();
    return commands.counts({});
  }

  app.post('/api/admin/:command', async (c) => {
    const given = Buffer.from(c.req.header('authorization') ?? '');
    const wanted = Buffer.from(`Bearer ${s.adminToken}`);
    if (!s.adminToken || given.length !== wanted.length || !crypto.timingSafeEqual(given, wanted)) return notFound(c);
    const command = c.req.param('command');
    if (!Object.hasOwn(commands, command)) throw new HttpError(400, `No such command: ${command}`);
    return c.json((await commands[command](await readBody(c, 20 * 1024 * 1024))) as object);
  });
}
