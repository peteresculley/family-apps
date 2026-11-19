// Usage: npm run user:add -- <username> "<Display Name>" [--password <pw>] [--reset]
import { parseArgs } from 'node:util';
import { createUser, getUserByName, setPassword } from '../src/store.js';
import { db as openDb, die, promptHidden } from './_common.js';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { password: { type: 'string' }, reset: { type: 'boolean' } },
});
const [username, displayName] = positionals;
if (!username) die('Usage: npm run user:add -- <username> "<Display Name>" [--password <pw>] [--reset]');

const db = openDb();
const existing = getUserByName(db, username);
if (existing && !values.reset) die(`User "${username}" exists. Use --reset to change the password.`);

let password = values.password ?? (await promptHidden(`Password for ${username}: `));
if (!values.password) {
  const again = await promptHidden('Repeat password: ');
  if (again !== password) die('Passwords do not match.');
}
if (password.length < 8) die('Password must be at least 8 characters.');

if (existing) {
  await setPassword(db, existing.id, password);
  console.log(`Password reset for ${username}; their existing sessions were logged out.`);
} else {
  const u = await createUser(db, { username, displayName: displayName ?? username, password });
  console.log(`Created user ${u.username} (id ${u.id}) with a "Notes to self" chat.`);
}
