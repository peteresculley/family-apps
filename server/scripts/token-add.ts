// Usage: npm run token:add -- <botname> [--display "OpenClaw"] [--webhook <url>] [--no-secret]
// Creates the bot user if needed, prints a new API token, and optionally sets its webhook.
import crypto from 'node:crypto';
import { parseArgs } from 'node:util';
import { createApiToken, createUser, getUserByName, setWebhook } from '../src/store.js';
import { db as openDb, die } from './_common.js';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { display: { type: 'string' }, webhook: { type: 'string' }, 'no-secret': { type: 'boolean' } },
});
const [name] = positionals;
if (!name) die('Usage: npm run token:add -- <botname> [--display "OpenClaw"] [--webhook <url>]');

const db = openDb();
let user = getUserByName(db, name);
if (user && !user.is_bot) die(`"${name}" is a human user; tokens are for bots.`);
if (!user) {
  user = await createUser(db, { username: name, displayName: values.display ?? name, isBot: true });
  console.log(`Created bot user ${name} (id ${user.id}).`);
}

const token = createApiToken(db, user.id, 'cli');
console.log(`\nAPI token (shown once, store it somewhere safe):\n  ${token}\n`);

if (values.webhook) {
  const secret = values['no-secret'] ? null : crypto.randomBytes(24).toString('base64url');
  setWebhook(db, user.id, values.webhook, secret);
  console.log(`Webhook set: ${values.webhook}`);
  if (secret) console.log(`Webhook secret (verify the X-Signature-256 HMAC with it):\n  ${secret}\n`);
}
console.log(`Next: npm run convo:add -- <you> ${name}   (to start a chat with the bot)`);
