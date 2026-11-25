// Account administration. Run `npm run admin` (or `node dist/scripts/admin.js` in the container) for help.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { parseArgs } from 'node:util';
import { loadConfig } from '../src/config.js';
import {
  deleteUser,
  deletionPlan,
  getUserByName,
  listApiTokens,
  listOAuthGrants,
  listSessions,
  listUsers,
  revokeCredentials,
  revokeOAuthGrants,
  setDisabled,
  type UserRow,
} from '../src/store.js';
import { listUnknownRoutes, UNKNOWN_ROUTE_RETENTION_DAYS } from '../src/unknownRoutes.js';
import { db as openDb, die } from './_common.js';

const HELP = `Usage: admin <command> [args]

  users                         List all accounts (people and bots)
  convos                        List all conversations and their members
  disable <user>                Block sign-in and sign out every device (bots: block their tokens)
  enable <user>                 Undo disable
  delete <user> [--yes]         Permanently delete the account, its 1:1 chats and notes, its
                                messages in groups, and its personal to-do lists.
                                Asks for confirmation unless --yes.
  sessions <user>               List signed-in devices
  session-revoke <user> <id>    Sign out one device (id from 'sessions'), or --all
  tokens <bot>                  List a bot's API tokens
  token-revoke <bot> <id>       Revoke one API token (id from 'tokens'), or --all
  assistants <user>             List AI assistants (Claude, ChatGPT) the person connected
  assistant-revoke <user> <id>  Disconnect one assistant (id from 'assistants'), or --all
  unknown-routes [--days N]     Daily request counts for paths the app doesn't serve (default 7 days;
                                kept for ${UNKNOWN_ROUTE_RETENTION_DAYS})

Accounts are created with user-add (people) and token-add (bots).`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { yes: { type: 'boolean' }, all: { type: 'boolean' }, days: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
});
const [cmd, a1, a2] = positionals;
if (!cmd || values.help) {
  console.log(HELP);
  process.exit(cmd ? 0 : 1);
}

const db = openDb();
// Local time (TZ env var; set in deploy/.env). 'sv-SE' formats as YYYY-MM-DD HH:MM.
const fmt = (t: number | null) => (t ? new Date(t).toLocaleString('sv-SE').slice(0, 16) : '-');
const shortId = (hash: string) => hash.slice(0, 8);
const need = (name: string | undefined, what = 'user'): UserRow => {
  if (!name) die(`Missing <${what}>.\n\n${HELP}`);
  return getUserByName(db, name) ?? die(`No such ${what}: ${name}`);
};

function table(rows: Record<string, unknown>[]) {
  if (!rows.length) return console.log('(none)');
  const cols = Object.keys(rows[0]);
  const w = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c] ?? '').length)));
  const line = (vals: unknown[]) => vals.map((v, i) => String(v ?? '').padEnd(w[i])).join('  ').trimEnd();
  console.log(line(cols));
  for (const r of rows) console.log(line(cols.map((c) => r[c])));
}

/** Turn a user agent into something like "Chrome on Android". */
function device(ua: string | null): string {
  if (!ua) return '-';
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : '?';
  return `${browser} on ${os}`;
}

function confirm(question: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(question, (a) => (rl.close(), resolve(/^y(es)?$/i.test(a.trim())))));
}

function revoke(table: 'sessions' | 'api_tokens', user: UserRow, id: string | undefined, noun: string) {
  if (!id && !values.all) die(`Give a ${noun} id, or --all.`);
  if (id && id.length < 4) die('Use at least 4 characters of the id.');
  const n = revokeCredentials(db, table, user.id, values.all ? null : id!);
  if (!n) die(`No matching ${noun} for ${user.username}.`);
  console.log(`Revoked ${n} ${noun}${n === 1 ? '' : 's'} for ${user.username}. Open connections drop within a minute.`);
}

switch (cmd) {
  case 'users': {
    const sessions = db.prepare('SELECT user_id, COUNT(*) AS n FROM sessions GROUP BY user_id').all() as { user_id: number; n: number }[];
    const tokens = db.prepare('SELECT user_id, COUNT(*) AS n FROM api_tokens GROUP BY user_id').all() as { user_id: number; n: number }[];
    const count = (rows: { user_id: number; n: number }[], id: number) => rows.find((r) => r.user_id === id)?.n ?? 0;
    table(
      listUsers(db).map((u) => ({
        id: u.id,
        username: u.username,
        name: u.display_name,
        type: u.is_bot ? 'bot' : 'person',
        status: u.disabled_at ? `disabled ${fmt(u.disabled_at)}` : 'active',
        devices: u.is_bot ? '' : count(sessions, u.id),
        tokens: u.is_bot ? count(tokens, u.id) : '',
        created: fmt(u.created_at),
      })),
    );
    break;
  }
  case 'convos': {
    const rows = db
      .prepare(
        `SELECT c.id, c.kind, c.title, GROUP_CONCAT(u.username, ', ') AS members,
           (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS messages
         FROM conversations c JOIN members mb ON mb.conversation_id = c.id JOIN users u ON u.id = mb.user_id
         GROUP BY c.id ORDER BY c.id`,
      )
      .all() as Record<string, unknown>[];
    table(rows.map((r) => ({ ...r, title: r.title ?? '' })));
    break;
  }
  case 'disable': {
    const u = need(a1);
    if (u.disabled_at) die(`${u.username} is already disabled.`);
    setDisabled(db, u.id, true);
    console.log(`Disabled ${u.username}: signed out everywhere and can't sign in${u.is_bot ? '; API tokens blocked' : ''}. Undo with: enable ${u.username}`);
    break;
  }
  case 'enable': {
    const u = need(a1);
    if (!u.disabled_at) die(`${u.username} is not disabled.`);
    setDisabled(db, u.id, false);
    console.log(`Enabled ${u.username}.${u.is_bot ? ' Its existing API tokens work again.' : ''}`);
    break;
  }
  case 'delete': {
    const u = need(a1);
    const plan = deletionPlan(db, u.id);
    console.log(`This permanently deletes ${u.username} (${u.display_name}):`);
    for (const c of plan.removedConversations)
      console.log(
        `  - conversation ${c.id}: ${
          c.kind === 'self' ? 'their notes to self' : c.kind === 'group' ? `group${c.title ? ` "${c.title}"` : ''}, they are the last member` : '1:1 chat, removed for both people'
        }`,
      );
    for (const c of plan.leftGroups) console.log(`  - their messages in group ${c.id}${c.title ? ` "${c.title}"` : ''}`);
    console.log(`  - ${plan.messages} message(s) in total, with their attachments`);
    for (const l of plan.removedLists) console.log(`  - their personal to-do list "${l.name}"`);
    if (!values.yes && !(await confirm(`Type "yes" to delete ${u.username}: `))) die('Cancelled.');
    const files = deleteUser(db, u.id);
    const uploads = path.join(loadConfig().dataDir, 'uploads');
    for (const f of files) fs.rmSync(path.join(uploads, f), { force: true });
    console.log(`Deleted ${u.username} and ${files.length} file(s). Open connections drop within a minute.`);
    break;
  }
  case 'sessions': {
    const u = need(a1);
    table(
      listSessions(db, u.id).map((s) => ({
        id: shortId(s.token_hash),
        device: device(s.device_label),
        'signed in': fmt(s.created_at),
        'last used': fmt(s.last_seen_at),
      })),
    );
    break;
  }
  case 'session-revoke':
    revoke('sessions', need(a1), a2, 'session');
    break;
  case 'tokens': {
    const u = need(a1, 'bot');
    if (!u.is_bot) die(`${u.username} is a person; see 'sessions'.`);
    table(
      listApiTokens(db, u.id).map((t) => ({
        id: shortId(t.token_hash),
        label: t.label ?? '',
        created: fmt(t.created_at),
        'last used': fmt(t.last_used_at),
      })),
    );
    break;
  }
  case 'token-revoke':
    revoke('api_tokens', need(a1, 'bot'), a2, 'token');
    break;
  case 'assistants': {
    const u = need(a1);
    table(
      listOAuthGrants(db, u.id).map((g) => ({
        id: g.id,
        assistant: g.client_name,
        connected: fmt(g.created_at),
        'last used': fmt(g.last_used_at),
      })),
    );
    break;
  }
  case 'assistant-revoke': {
    const u = need(a1);
    if (!a2 && !values.all) die('Give an assistant id, or --all.');
    const n = revokeOAuthGrants(db, u.id, values.all ? null : Number(a2));
    if (!n) die(`No matching assistant for ${u.username}.`);
    console.log(`Disconnected ${n} assistant${n === 1 ? '' : 's'} for ${u.username}.`);
    break;
  }
  case 'unknown-routes': {
    const days = Number(values.days ?? 7);
    if (!Number.isInteger(days) || days < 1) die('--days must be a positive whole number.');
    table(listUnknownRoutes(db, days));
    break;
  }
  default:
    die(`Unknown command: ${cmd}\n\n${HELP}`);
}
