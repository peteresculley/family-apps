// Usage: npm run convo:add -- <user1> <user2> [more users...] [--title "Family"]
import { parseArgs } from 'node:util';
import { createConversation, getUserByName } from '../src/store.js';
import { db as openDb, die } from './_common.js';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { title: { type: 'string' } } });
if (positionals.length < 2) die('Usage: npm run convo:add -- <user1> <user2> [...] [--title "Name"]');

const db = openDb();
const ids = positionals.map((n) => getUserByName(db, n)?.id ?? die(`No such user: ${n}`));
const kind = ids.length === 2 && !values.title ? 'direct' : 'group';
const id = createConversation(db, { kind, title: values.title ?? null, memberIds: ids });
console.log(`Created ${kind} conversation ${id} with ${positionals.join(', ')}.`);
