// Account administration over the API (worker/src/admin.ts). Run `npm run admin` for the commands.
//
//   SITE          where the server is; default http://localhost:8787 (npm run dev:server)
//   ADMIN_TOKEN   its ADMIN_TOKEN secret
// Both come from the environment or worker/.dev.vars (local) / worker/.admin.env (live; not in git), with --live.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const USAGE = `npm run admin -- [--live] <command>

  users                              everyone, and emails that signed in but aren't linked to anyone
  link <user> <email>                this person signs in with this email ("none" takes it away)
  user-add <username> [name] [email]
  disable <user> | enable <user>     block or allow everything for this account
  devices <user>                     where this person is signed in (browsers and Android apps)
  sign-out <user> [id]               sign out one of those devices, or all of them
  delete <user>                      with their 1:1 chats, messages and personal lists

  convos
  convo-add <user> <user> [...] [--title "Name"]

  token-add <bot> [webhook url]      an API token for a bot (made if it doesn't exist)
  tokens <bot>
  token-revoke <bot> [id]
  assistants <user>                  connected AI assistants
  assistant-revoke <user> [id]

  location                           who shares their location on the Family app's Map (only these can see it)
  location-allow <user>              let this person share and see locations
  location-remove <user>

  tapo-hash [password]               the Tapo account's password the cameras are played with (asked if not
                                     given; only its SHA-256 is sent); "none" removes it
  improver-token                     a new key for laptop-improve/ ("npm run improve -- install" does this itself)
  nutrition [file.json]              foods in meals and dishes without saturated fat, sugar, kinds of fiber or confidence; with a
                                     file ([{name, amount, calories, saturated_fat, …}]), adds these where missing first
  unknown-routes [days]              requests that matched nothing
  counts                             rows per table
  backup <file.json>                 save the whole database (not the files in R2); holds secrets, keep it safe
  restore <file.json>                replace the whole database with a backup`;

const here = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const take = (flag, value = false) => {
  const i = args.indexOf(flag);
  if (i === -1) return undefined;
  return value ? args.splice(i, 2)[1] : !!args.splice(i, 1);
};
const live = take('--live');
const title = take('--title', true);
const yes = take('--yes');
const envFile = path.join(here, live ? '.admin.env' : '.dev.vars');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
const site = (process.env.SITE ?? (live ? '' : 'http://localhost:8787')).replace(/\/+$/, '');

const fail = (msg) => {
  console.error(msg);
  process.exit(1);
};

const [command, ...rest] = args;
if (!command) fail(USAGE);
if (!site || !process.env.ADMIN_TOKEN) fail(`Set SITE and ADMIN_TOKEN in ${path.relative(process.cwd(), envFile) || envFile}`);

async function call(name, body = {}) {
  const res = await fetch(`${site}/api/admin/${name}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${process.env.ADMIN_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).catch((e) => fail(`Can't reach ${site}: ${e.cause?.message ?? e.message}`));
  const data = await res.json().catch(() => ({}));
  if (res.status === 404 && data.error === 'Not found') fail('Refused: is ADMIN_TOKEN right?');
  if (!res.ok) fail(data.error ?? `HTTP ${res.status}`);
  return data;
}
const when = (t) => (t ? new Date(t).toLocaleString('sv-SE').slice(0, 16) : 'never');
/** What a browser calls itself, in short: "Android app", "Windows Firefox". */
function device(ua) {
  const system = ['Android', 'iPhone', 'iPad', 'Windows', 'Macintosh', 'Linux'].find((s) => ua.includes(s)) ?? ''; // Android says Linux too
  const browser = /; wv\)/.test(ua) ? 'app' : (/(Firefox|Edg|SamsungBrowser|Chrome|Safari)\//.exec(ua)?.[1] ?? '');
  return `${system} ${browser}`.trim() || ua.slice(0, 60) || 'unknown';
}
const need = (n) => rest.length < n && fail(USAGE);

switch (command) {
  case 'users': {
    const { users, unlinked } = await call('users');
    console.table(users);
    if (unlinked.length) {
      console.log('Signed in, but not linked to anyone (npm run admin -- link <user> <email>):');
      for (const u of unlinked) console.log(`  ${u.email}  ${when(u.lastSeenAt)}`);
    }
    break;
  }
  case 'link':
    need(2);
    await call('link', { user: rest[0], email: rest[1] === 'none' ? null : rest[1] });
    console.log('Done.');
    break;
  case 'user-add':
    need(1);
    console.log(`Added, id ${(await call('user-add', { username: rest[0], name: rest[1], email: rest[2] })).id}`);
    break;
  case 'disable':
  case 'enable':
    need(1);
    await call(command, { user: rest[0] });
    console.log('Done.');
    break;
  case 'devices':
    need(1);
    console.table((await call('devices', { user: rest[0] })).devices.map((d) => ({ id: d.id, device: device(d.user_agent), signedIn: when(d.created_at), used: when(d.last_used_at) })));
    break;
  case 'sign-out':
    need(1);
    console.log(`Signed out ${(await call('sign-out', { user: rest[0], id: rest[1] })).signedOut}`);
    break;
  case 'delete': {
    need(1);
    const plan = await call('deletion-plan', { user: rest[0] });
    console.log(JSON.stringify(plan, null, 2));
    if (!yes) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const answer = await rl.question(`Delete ${rest[0]} and the above for good? Type the username: `);
      rl.close();
      if (answer !== rest[0]) fail('Not deleted.');
    }
    await call('delete', { user: rest[0] });
    console.log('Deleted.');
    break;
  }
  case 'convos':
    console.table((await call('convos')).conversations.map((c) => ({ ...c, members: c.members.join(', ') })));
    break;
  case 'convo-add': {
    need(2);
    const r = await call('convo-add', { users: rest, title });
    console.log(`Made ${r.kind} chat ${r.id}`);
    break;
  }
  case 'token-add': {
    need(1);
    const r = await call('token-add', { user: rest[0], webhook: rest[1] });
    console.log(`API token (shown only now): ${r.token}`);
    if (r.webhookSecret) console.log(`Webhook secret: ${r.webhookSecret}`);
    break;
  }
  case 'tokens':
    need(1);
    console.table((await call('tokens', { user: rest[0] })).tokens.map((t) => ({ id: t.token_hash.slice(0, 8), label: t.label, created: when(t.created_at), used: when(t.last_used_at) })));
    break;
  case 'token-revoke':
    need(1);
    console.log(`Revoked ${(await call('token-revoke', { user: rest[0], id: rest[1] })).revoked}`);
    break;
  case 'assistants':
    need(1);
    console.table((await call('assistants', { user: rest[0] })).assistants.map((g) => ({ id: g.id, name: g.client_name, connected: when(g.created_at), used: when(g.last_used_at) })));
    break;
  case 'assistant-revoke':
    need(1);
    console.log(`Revoked ${(await call('assistant-revoke', { user: rest[0], id: rest[1] })).revoked}`);
    break;
  case 'tapo-hash': {
    // From the argument, else TAPO_PASSWORD in the environment, else asked. Only the hash leaves this computer.
    let password = rest[0] ?? process.env.TAPO_PASSWORD;
    if (password === undefined) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      password = await rl.question('Tapo account password: ');
      rl.close();
    }
    const hash = password === 'none' ? '' : crypto.createHash('sha256').update(password).digest('hex').toUpperCase();
    if (password !== 'none' && !password) fail('No password');
    console.log((await call('tapo-hash', { hash })).set ? 'Saved: the cameras play with this password.' : 'Removed.');
    break;
  }
  case 'location':
    console.table((await call('location')).people.map((p) => ({ ...p, phoneUsedAt: when(p.phoneUsedAt) })));
    break;
  case 'location-allow':
  case 'location-remove': {
    need(1);
    const r = await call(command, { user: rest[0] });
    if (r.removed === false) console.log(`${rest[0]} wasn't sharing.`);
    console.table(r.people.map((p) => ({ ...p, phoneUsedAt: when(p.phoneUsedAt) })));
    break;
  }
  case 'improver-token':
    console.log((await call('improver-token')).token);
    break;
  case 'nutrition': {
    const { changed, unused, lacking } = await call('nutrition', { estimates: rest[0] ? JSON.parse(fs.readFileSync(rest[0], 'utf8')) : [] });
    if (unused.length) console.log('Matched nothing:', unused);
    console.log(JSON.stringify(lacking, null, 1));
    console.log(`Added to ${changed} foods; ${lacking.length} different ones still lack something`);
    break;
  }
  case 'unknown-routes':
    console.table((await call('unknown-routes', { days: rest[0] })).routes);
    break;
  case 'backup': {
    need(1);
    const data = await call('export');
    fs.writeFileSync(rest[0], JSON.stringify(data), { mode: 0o600, flag: 'wx' });
    console.log(`Saved ${Object.values(data.tables).reduce((n, t) => n + t.length, 0)} rows in ${rest[0]}`);
    break;
  }
  case 'restore': {
    need(1);
    const { tables } = JSON.parse(fs.readFileSync(rest[0], 'utf8'));
    if (!yes) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const answer = await rl.question(`This replaces everything at ${site}. Type "replace" to go on: `);
      rl.close();
      if (answer !== 'replace') fail('Nothing changed.');
    }
    console.table(await call('import', { tables, replace: true }));
    break;
  }
  case 'counts':
    console.table(await call('counts'));
    break;
  default:
    fail(USAGE);
}
