import crypto from 'node:crypto';
import { hash, verify } from '@node-rs/argon2';
import type { DB } from './db.js';

export interface UserRow {
  id: number;
  username: string;
  display_name: string;
  password_hash: string | null;
  is_bot: number;
  webhook_url: string | null;
  webhook_secret: string | null;
  disabled_at: number | null;
  created_at: number;
}

export interface PublicUser {
  id: number;
  username: string;
  displayName: string;
  isBot: boolean;
}

export interface AttachmentRow {
  id: string;
  uploader_id: number;
  filename: string;
  mime: string;
  size: number;
  path: string;
  thumb_path: string | null;
  width: number | null;
  height: number | null;
}

export interface MessageDTO {
  id: number;
  conversationId: number;
  senderId: number;
  body: string;
  createdAt: number;
  attachment: AttachmentDTO | null;
  clientId?: string;
}

export interface AttachmentDTO {
  id: string;
  filename: string;
  mime: string;
  size: number;
  width: number | null;
  height: number | null;
  hasThumb: boolean;
}

export const now = () => Date.now();
export const randomToken = () => crypto.randomBytes(32).toString('base64url');
export const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

export function toPublicUser(u: UserRow): PublicUser {
  return { id: u.id, username: u.username, displayName: u.display_name, isBot: !!u.is_bot };
}

export function toAttachmentDTO(a: AttachmentRow): AttachmentDTO {
  return {
    id: a.id,
    filename: a.filename,
    mime: a.mime,
    size: a.size,
    width: a.width,
    height: a.height,
    hasThumb: !!a.thumb_path,
  };
}

// ---------- users ----------

export async function createUser(
  db: DB,
  opts: { username: string; displayName: string; password?: string; isBot?: boolean },
): Promise<UserRow> {
  const passwordHash = opts.password ? await hash(opts.password) : null;
  const tx = db.transaction(() => {
    const { lastInsertRowid } = db
      .prepare(
        `INSERT INTO users (username, display_name, password_hash, is_bot, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(opts.username, opts.displayName, passwordHash, opts.isBot ? 1 : 0, now());
    const userId = Number(lastInsertRowid);
    if (!opts.isBot) createConversation(db, { kind: 'self', title: 'Notes to self', memberIds: [userId] });
    return userId;
  });
  return getUser(db, tx())!;
}

export async function setPassword(db: DB, userId: number, password: string) {
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hash(password), userId);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
}

export function getUser(db: DB, id: number): UserRow | undefined {
  return db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
}

export function getUserByName(db: DB, username: string): UserRow | undefined {
  return db.prepare('SELECT * FROM users WHERE username = ?').get(username) as UserRow | undefined;
}

/** Every person (not bot); the audience for shared to-do lists and the sleep log. */
export function personIds(db: DB): number[] {
  return (db.prepare('SELECT id FROM users WHERE is_bot = 0').all() as { id: number }[]).map((r) => r.id);
}

export function listUsers(db: DB): UserRow[] {
  return db.prepare('SELECT * FROM users ORDER BY id').all() as UserRow[];
}

export function setWebhook(db: DB, userId: number, url: string | null, secret: string | null) {
  db.prepare('UPDATE users SET webhook_url = ?, webhook_secret = ? WHERE id = ?').run(url, secret, userId);
}

// Constant-ish time even for unknown users, so usernames can't be probed by timing.
const DUMMY_HASH = hash('not-a-real-password');

export async function checkPassword(db: DB, username: string, password: string): Promise<UserRow | null> {
  const user = getUserByName(db, username);
  if (!user || !user.password_hash || user.is_bot || user.disabled_at) {
    await verify(await DUMMY_HASH, password).catch(() => false);
    return null;
  }
  return (await verify(user.password_hash, password)) ? user : null;
}

// ---------- sessions & tokens ----------

/** A session dies after this long without use. Every use pushes it out again. */
export const SESSION_IDLE_MS = 365 * 24 * 60 * 60 * 1000;
/** Don't rewrite last_seen_at on every request; once an hour is plenty for a 1-year window. */
const TOUCH_EVERY_MS = 60 * 60 * 1000;

export interface SessionRow {
  token_hash: string;
  user_id: number;
  device_label: string | null;
  created_at: number;
  last_seen_at: number;
}

export interface ApiTokenRow {
  token_hash: string;
  user_id: number;
  label: string | null;
  created_at: number;
  last_used_at: number | null;
}

export function createSession(db: DB, userId: number, deviceLabel: string | null): string {
  const token = randomToken();
  const t = now();
  db.prepare(
    'INSERT INTO sessions (token_hash, user_id, device_label, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)',
  ).run(sha256(token), userId, deviceLabel, t, t);
  return token;
}

export function userForSession(db: DB, token: string): UserRow | undefined {
  return userForSessionHash(db, sha256(token));
}

export function userForSessionHash(db: DB, h: string): UserRow | undefined {
  const row = db
    .prepare(
      `SELECT u.*, s.last_seen_at AS _seen FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND u.disabled_at IS NULL`,
    )
    .get(h) as (UserRow & { _seen: number }) | undefined;
  if (!row) return undefined;
  const t = now();
  if (t - row._seen > SESSION_IDLE_MS) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(h);
    return undefined;
  }
  if (t - row._seen > TOUCH_EVERY_MS) db.prepare('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?').run(t, h);
  const { _seen, ...user } = row;
  return user;
}

export function deleteSession(db: DB, token: string) {
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
}

export function pruneExpiredSessions(db: DB): number {
  pruneOAuth(db);
  return db.prepare('DELETE FROM sessions WHERE last_seen_at < ?').run(now() - SESSION_IDLE_MS).changes;
}

export function listSessions(db: DB, userId: number): SessionRow[] {
  return db
    .prepare('SELECT * FROM sessions WHERE user_id = ? ORDER BY last_seen_at DESC')
    .all(userId) as SessionRow[];
}

export function createApiToken(db: DB, userId: number, label: string | null): string {
  const token = 'pm_' + randomToken();
  db.prepare('INSERT INTO api_tokens (token_hash, user_id, label, created_at) VALUES (?, ?, ?, ?)').run(
    sha256(token),
    userId,
    label,
    now(),
  );
  return token;
}

export function userForApiToken(db: DB, token: string): UserRow | undefined {
  return userForApiTokenHash(db, sha256(token));
}

export function userForApiTokenHash(db: DB, h: string): UserRow | undefined {
  const row = db
    .prepare(
      `SELECT u.*, t.last_used_at AS _used FROM api_tokens t JOIN users u ON u.id = t.user_id
       WHERE t.token_hash = ? AND u.disabled_at IS NULL`,
    )
    .get(h) as (UserRow & { _used: number | null }) | undefined;
  if (!row) return undefined;
  const t = now();
  if (!row._used || t - row._used > TOUCH_EVERY_MS)
    db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE token_hash = ?').run(t, h);
  const { _used, ...user } = row;
  return user;
}

export function listApiTokens(db: DB, userId: number): ApiTokenRow[] {
  return db
    .prepare('SELECT * FROM api_tokens WHERE user_id = ? ORDER BY created_at')
    .all(userId) as ApiTokenRow[];
}

/** Deletes the user's sessions or tokens whose hash starts with `prefix` (or all of them). */
export function revokeCredentials(db: DB, table: 'sessions' | 'api_tokens', userId: number, prefix: string | null) {
  const sql = `DELETE FROM ${table} WHERE user_id = ?` + (prefix ? ' AND token_hash LIKE ?' : '');
  const args: unknown[] = prefix ? [userId, prefix.toLowerCase().replace(/[^0-9a-f]/g, '') + '%'] : [userId];
  return db.prepare(sql).run(...args).changes;
}

// ---------- OAuth (AI assistants connecting to /mcp) ----------

/** Access tokens are short-lived; the client refreshes them with the refresh token. */
export const OAUTH_ACCESS_MS = 60 * 60 * 1000;
/** A connection that isn't used for this long expires (each refresh pushes it out again). */
export const OAUTH_REFRESH_MS = 90 * 24 * 60 * 60 * 1000;
export const OAUTH_TOKEN_PREFIX = 'pmo_';

export interface OAuthGrantRow {
  id: number;
  client_id: string;
  client_name: string;
  user_id: number;
  created_at: number;
  last_used_at: number;
}

/** New access + refresh tokens for a grant. */
export function issueOAuthTokens(db: DB, grantId: number) {
  const access = OAUTH_TOKEN_PREFIX + randomToken();
  const refresh = OAUTH_TOKEN_PREFIX + randomToken();
  const t = now();
  const ins = db.prepare('INSERT INTO oauth_tokens (token_hash, grant_id, kind, expires_at) VALUES (?, ?, ?, ?)');
  ins.run(sha256(access), grantId, 'access', t + OAUTH_ACCESS_MS);
  ins.run(sha256(refresh), grantId, 'refresh', t + OAUTH_REFRESH_MS);
  return { access, refresh, expiresIn: OAUTH_ACCESS_MS / 1000 };
}

export function userForOAuthTokenHash(db: DB, h: string): UserRow | undefined {
  const row = db
    .prepare(
      `SELECT u.*, g.id AS _grant, g.last_used_at AS _used FROM oauth_tokens t
         JOIN oauth_grants g ON g.id = t.grant_id JOIN users u ON u.id = g.user_id
       WHERE t.token_hash = ? AND t.kind = 'access' AND t.expires_at > ? AND u.disabled_at IS NULL AND u.is_bot = 0`,
    )
    .get(h, now()) as (UserRow & { _grant: number; _used: number }) | undefined;
  if (!row) return undefined;
  const t = now();
  if (t - row._used > TOUCH_EVERY_MS) db.prepare('UPDATE oauth_grants SET last_used_at = ? WHERE id = ?').run(t, row._grant);
  const { _grant, _used, ...user } = row;
  return user;
}

export function listOAuthGrants(db: DB, userId: number): OAuthGrantRow[] {
  return db
    .prepare(
      `SELECT g.*, c.name AS client_name FROM oauth_grants g JOIN oauth_clients c ON c.id = g.client_id
       WHERE g.user_id = ? ORDER BY g.created_at`,
    )
    .all(userId) as OAuthGrantRow[];
}

/** Disconnects one of the user's AI connections (or all of them). Returns how many were removed. */
export function revokeOAuthGrants(db: DB, userId: number, grantId: number | null): number {
  return grantId === null
    ? db.prepare('DELETE FROM oauth_grants WHERE user_id = ?').run(userId).changes
    : db.prepare('DELETE FROM oauth_grants WHERE user_id = ? AND id = ?').run(userId, grantId).changes;
}

/** Expired codes and tokens, connections with no live token left, and clients nobody connected within a day. */
export function pruneOAuth(db: DB) {
  const t = now();
  db.prepare('DELETE FROM oauth_codes WHERE expires_at < ?').run(t);
  db.prepare('DELETE FROM oauth_tokens WHERE expires_at < ?').run(t);
  db.prepare('DELETE FROM oauth_grants WHERE id NOT IN (SELECT grant_id FROM oauth_tokens)').run();
  db.prepare(
    `DELETE FROM oauth_clients WHERE created_at < ?
       AND id NOT IN (SELECT client_id FROM oauth_grants) AND id NOT IN (SELECT client_id FROM oauth_codes)`,
  ).run(t - 24 * 60 * 60 * 1000);
}

// ---------- admin: disable / delete ----------

export function setDisabled(db: DB, userId: number, disabled: boolean) {
  db.transaction(() => {
    db.prepare('UPDATE users SET disabled_at = ? WHERE id = ?').run(disabled ? now() : null, userId);
    if (disabled) {
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
      db.prepare('DELETE FROM oauth_grants WHERE user_id = ?').run(userId);
    }
  })();
}

/** What deleteUser would remove, for a confirmation prompt. */
export function deletionPlan(db: DB, userId: number) {
  const convs = db
    .prepare(
      `SELECT c.id, c.kind, c.title,
         (SELECT COUNT(*) FROM members o WHERE o.conversation_id = c.id) AS memberCount
       FROM conversations c JOIN members m ON m.conversation_id = c.id
       WHERE m.user_id = ? ORDER BY c.id`,
    )
    .all(userId) as { id: number; kind: string; title: string | null; memberCount: number }[];
  // Groups go too when this user is the last one left in them.
  const removed = convs.filter((c) => c.kind !== 'group' || c.memberCount <= 1);
  const left = convs.filter((c) => c.kind === 'group' && c.memberCount > 1);
  const messages = (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM messages WHERE sender_id = ?
         OR conversation_id IN (${removed.map(() => '?').join(',') || 'NULL'})`,
      )
      .get(userId, ...removed.map((c) => c.id)) as { n: number }
  ).n;
  const removedLists = db.prepare('SELECT id, title AS name FROM todo_lists WHERE owner_id = ? ORDER BY id').all(userId) as {
    id: number;
    name: string;
  }[];
  return { removedConversations: removed, leftGroups: left, messages, removedLists };
}

/**
 * Permanently removes a user: their notes-to-self and 1:1 chats (both sides), their messages in
 * groups, their sessions/tokens, and attachments in any of that. Their personal to-do lists go too;
 * shared lists and the sleep log stay. Returns attachment file paths
 * (relative to the uploads dir) for the caller to unlink.
 */
export function deleteUser(db: DB, userId: number): string[] {
  return db.transaction(() => {
    const { removedConversations } = deletionPlan(db, userId); // personal to-do lists go by ON DELETE CASCADE
    const convIds = removedConversations.map((c) => c.id);
    const inConvs = convIds.length ? `OR conversation_id IN (${convIds.map(() => '?').join(',')})` : '';
    const doomed = `SELECT id FROM messages WHERE sender_id = ? ${inConvs}`;
    const attachments = db
      .prepare(
        `SELECT * FROM attachments WHERE uploader_id = ?
         OR id IN (SELECT attachment_id FROM messages WHERE id IN (${doomed}))`,
      )
      .all(userId, userId, ...convIds) as AttachmentRow[];
    db.prepare(`DELETE FROM messages WHERE id IN (${doomed})`).run(userId, ...convIds);
    // Attachments still referenced elsewhere can't exist (one message per attachment), but be safe.
    const delAtt = db.prepare(
      'DELETE FROM attachments WHERE id = ? AND NOT EXISTS (SELECT 1 FROM messages WHERE attachment_id = ?)',
    );
    const files: string[] = [];
    for (const a of attachments) {
      if (delAtt.run(a.id, a.id).changes) files.push(a.path, ...(a.thumb_path ? [a.thumb_path] : []));
    }
    if (convIds.length) db.prepare(`DELETE FROM conversations WHERE id IN (${convIds.map(() => '?').join(',')})`).run(...convIds);
    db.prepare('DELETE FROM users WHERE id = ?').run(userId);
    return files;
  })();
}

// ---------- conversations ----------

export function createConversation(
  db: DB,
  opts: { kind: 'self' | 'direct' | 'group'; title: string | null; memberIds: number[] },
): number {
  return db.transaction(() => {
    const { lastInsertRowid } = db
      .prepare('INSERT INTO conversations (kind, title, created_at) VALUES (?, ?, ?)')
      .run(opts.kind, opts.title, now());
    const id = Number(lastInsertRowid);
    const add = db.prepare('INSERT INTO members (conversation_id, user_id) VALUES (?, ?)');
    for (const m of new Set(opts.memberIds)) add.run(id, m);
    return id;
  })();
}

export function isMember(db: DB, conversationId: number, userId: number): boolean {
  return !!db
    .prepare('SELECT 1 FROM members WHERE conversation_id = ? AND user_id = ?')
    .get(conversationId, userId);
}

export function memberIds(db: DB, conversationId: number): number[] {
  return (
    db.prepare('SELECT user_id FROM members WHERE conversation_id = ?').all(conversationId) as {
      user_id: number;
    }[]
  ).map((r) => r.user_id);
}

export function getConversation(db: DB, id: number) {
  return db.prepare('SELECT * FROM conversations WHERE id = ?').get(id) as
    | { id: number; kind: string; title: string | null; created_at: number }
    | undefined;
}

export function listConversations(db: DB, userId: number) {
  const rows = db
    .prepare(
      `SELECT c.id, c.kind, c.title, c.created_at, m.last_read_message_id,
              (SELECT MAX(id) FROM messages WHERE conversation_id = c.id) AS last_message_id,
              (SELECT COUNT(*) FROM messages
                 WHERE conversation_id = c.id AND id > m.last_read_message_id AND sender_id != ?) AS unread
         FROM conversations c JOIN members m ON m.conversation_id = c.id
        WHERE m.user_id = ?`,
    )
    .all(userId, userId) as {
    id: number;
    kind: string;
    title: string | null;
    created_at: number;
    last_read_message_id: number;
    last_message_id: number | null;
    unread: number;
  }[];
  const convs = rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    title: r.title,
    memberIds: memberIds(db, r.id),
    unread: r.unread,
    lastReadMessageId: r.last_read_message_id,
    lastMessage: r.last_message_id ? getMessage(db, r.last_message_id) : null,
    createdAt: r.created_at,
  }));
  const sortKey = (c: (typeof convs)[number]) => c.lastMessage?.createdAt ?? c.createdAt;
  return convs.sort((a, b) => sortKey(b) - sortKey(a));
}

export function markRead(db: DB, conversationId: number, userId: number, messageId: number) {
  db.prepare(
    `UPDATE members SET last_read_message_id = MAX(last_read_message_id, ?)
      WHERE conversation_id = ? AND user_id = ?`,
  ).run(messageId, conversationId, userId);
}

// ---------- messages ----------

const MESSAGE_SELECT = `
  SELECT m.id, m.conversation_id, m.sender_id, m.body, m.created_at,
         a.id AS a_id, a.filename AS a_filename, a.mime AS a_mime, a.size AS a_size,
         a.width AS a_width, a.height AS a_height, a.thumb_path AS a_thumb
    FROM messages m LEFT JOIN attachments a ON a.id = m.attachment_id`;

function rowToMessage(r: any): MessageDTO {
  return {
    id: r.id,
    conversationId: r.conversation_id,
    senderId: r.sender_id,
    body: r.body,
    createdAt: r.created_at,
    attachment: r.a_id
      ? {
          id: r.a_id,
          filename: r.a_filename,
          mime: r.a_mime,
          size: r.a_size,
          width: r.a_width,
          height: r.a_height,
          hasThumb: !!r.a_thumb,
        }
      : null,
  };
}

export function getMessage(db: DB, id: number): MessageDTO | null {
  const r = db.prepare(`${MESSAGE_SELECT} WHERE m.id = ?`).get(id);
  return r ? rowToMessage(r) : null;
}

export function listMessages(
  db: DB,
  conversationId: number,
  opts: { before?: number; after?: number; limit: number },
): MessageDTO[] {
  if (opts.after !== undefined) {
    return (
      db
        .prepare(`${MESSAGE_SELECT} WHERE m.conversation_id = ? AND m.id > ? ORDER BY m.id ASC LIMIT ?`)
        .all(conversationId, opts.after, opts.limit) as any[]
    ).map(rowToMessage);
  }
  const rows = db
    .prepare(`${MESSAGE_SELECT} WHERE m.conversation_id = ? AND m.id < ? ORDER BY m.id DESC LIMIT ?`)
    .all(conversationId, opts.before ?? Number.MAX_SAFE_INTEGER, opts.limit) as any[];
  return rows.reverse().map(rowToMessage);
}

export class HttpError extends Error {
  constructor(
    public statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

export function createMessage(
  db: DB,
  opts: { conversationId: number; senderId: number; body: string; attachmentId?: string | null },
): MessageDTO {
  return db.transaction(() => {
    if (opts.attachmentId) {
      const a = getAttachment(db, opts.attachmentId);
      if (!a || a.uploader_id !== opts.senderId) throw new HttpError(400, 'Unknown attachment');
      if (db.prepare('SELECT 1 FROM messages WHERE attachment_id = ?').get(opts.attachmentId))
        throw new HttpError(400, 'Attachment already used');
    }
    const { lastInsertRowid } = db
      .prepare(
        'INSERT INTO messages (conversation_id, sender_id, body, attachment_id, created_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(opts.conversationId, opts.senderId, opts.body, opts.attachmentId ?? null, now());
    const id = Number(lastInsertRowid);
    markRead(db, opts.conversationId, opts.senderId, id);
    return getMessage(db, id)!;
  })();
}

// ---------- attachments ----------

export function insertAttachment(db: DB, a: AttachmentRow) {
  db.prepare(
    `INSERT INTO attachments (id, uploader_id, filename, mime, size, path, thumb_path, width, height, created_at)
     VALUES (@id, @uploader_id, @filename, @mime, @size, @path, @thumb_path, @width, @height, @created_at)`,
  ).run({ ...a, created_at: now() });
}

export function getAttachment(db: DB, id: string): AttachmentRow | undefined {
  return db.prepare('SELECT * FROM attachments WHERE id = ?').get(id) as AttachmentRow | undefined;
}

/** Uploader can always see it; otherwise you must be in the conversation it was posted to. */
export function canReadAttachment(db: DB, a: AttachmentRow, userId: number): boolean {
  if (a.uploader_id === userId) return true;
  const msg = db.prepare('SELECT conversation_id FROM messages WHERE attachment_id = ?').get(a.id) as
    | { conversation_id: number }
    | undefined;
  return !!msg && isMember(db, msg.conversation_id, userId);
}

/**
 * Manual ordering (to-do items, the shopping list): moves row `id` to just after row `afterId` among the rows that
 * `scope` selects (or first when afterId is null), by giving it a `position` halfway between its new neighbours.
 * When those get too close, the rows are renumbered first. Throws 400 if afterId isn't one of those rows.
 */
export function placeAfter(
  db: DB,
  table: 'todo_items' | 'shopping_items',
  scope: { where: string; params: unknown[] },
  id: number,
  afterId: number | null,
) {
  db.transaction(() => {
    const rows = () =>
      db
        .prepare(`SELECT id, position FROM ${table} WHERE ${scope.where} AND id != ? ORDER BY position, id`)
        .all(...scope.params, id) as { id: number; position: number }[];
    let list = rows();
    const at = afterId === null ? -1 : list.findIndex((r) => r.id === afterId);
    if (at === -1 && afterId !== null) throw new HttpError(400, 'That item isn’t open on this list');
    const between = () => {
      const prev = at >= 0 ? list[at].position : null;
      const next = at + 1 < list.length ? list[at + 1].position : null;
      if (prev === null) return { pos: next === null ? 1 : next - 1, ok: true };
      if (next === null) return { pos: prev + 1, ok: true };
      return { pos: (prev + next) / 2, ok: next - prev > 1e-6 };
    };
    let { pos, ok } = between();
    if (!ok) {
      const renumber = db.prepare(`UPDATE ${table} SET position = ? WHERE id = ?`);
      list.forEach((r, n) => renumber.run(n + 1, r.id));
      list = rows();
      pos = between().pos;
    }
    db.prepare(`UPDATE ${table} SET position = ? WHERE id = ?`).run(pos, id);
  })();
}
