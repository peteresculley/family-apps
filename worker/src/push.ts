import { getCookie } from 'hono/cookie';
import { importJWK, SignJWT, type JWK } from 'jose';
import { requireHuman, SESSION_COOKIE } from './auth.js';
import type { DB } from './db.js';
import { readBody, type App, type Services } from './http.js';
import { getConversation, getUser, HttpError, memberIds, now, sha256, type MessageDTO } from './store.js';

// Notifications of new chat messages (Web Push) in people's browsers and installed web apps. The browser's maker passes them
// on (Google, Mozilla, Apple), encrypted so that only the browser can read them. A subscription belongs to the session it was
// made in and goes with it, so a signed-out device gets nothing; the app registers it again every time it opens.

interface Subscription {
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** How long a phone that is off or offline can still get it. */
const TTL_SECONDS = 7 * 86_400;
/** Someone with an app open gets this long to see the message there, before their devices are notified. */
const READ_FIRST_MS = 2_000;
const MAX_TEXT = 300;

const b64 = (b: ArrayBuffer | Uint8Array) => Buffer.from(b as Uint8Array).toString('base64url');
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, 'base64url'));

// ---------- our key (VAPID, RFC 8292) ----------

/** The key that proves pushes come from us: made on first use, kept in the database (not in backups). */
async function vapidKey(db: DB): Promise<JWK> {
  const saved = () => JSON.parse(db.getMeta('vapid') ?? 'null') as JWK | null;
  const key = saved();
  if (key) return key;
  const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const { kty, crv, x, y, d } = (await crypto.subtle.exportKey('jwk', pair.privateKey)) as JWK;
  // Another request may have made one meanwhile.
  if (!saved()) db.setMeta('vapid', JSON.stringify({ kty, crv, x, y, d }));
  return saved()!;
}

const publicKey = (k: JWK) => b64(Buffer.concat([Buffer.from([4]), unb64(k.x!), unb64(k.y!)]));

// ---------- encryption (RFC 8291, aes128gcm) ----------

async function hkdf(salt: Uint8Array, secret: ArrayBuffer | Uint8Array, info: Uint8Array | string, bytes: number) {
  const key = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
  return crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: Buffer.from(info as string) }, key, bytes * 8);
}

async function encrypt(to: Subscription, text: string): Promise<Uint8Array> {
  const theirs = unb64(to.p256dh);
  const pair = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair;
  const ours = new Uint8Array((await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer);
  const theirKey = await crypto.subtle.importKey('raw', theirs, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: theirKey } as any, pair.privateKey, 256);
  const secret = await hkdf(unb64(to.auth), shared, Buffer.concat([Buffer.from('WebPush: info\0'), theirs, ours]), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', await hkdf(salt, secret, 'Content-Encoding: aes128gcm\0', 16), 'AES-GCM', false, ['encrypt']);
  const iv = await hkdf(salt, secret, 'Content-Encoding: nonce\0', 12);
  // One record, ended by a 2; the header is the salt, the record size (4096) and our public key.
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, Buffer.concat([Buffer.from(text), Buffer.from([2])]));
  return Buffer.concat([salt, Buffer.from([0, 0, 16, 0, ours.length]), ours, new Uint8Array(sealed)]);
}

// ---------- sending ----------

async function send(db: DB, to: Subscription, text: string, origin: string) {
  try {
    const jwk = await vapidKey(db);
    const jwt = await new SignJWT({})
      .setProtectedHeader({ alg: 'ES256', typ: 'JWT' })
      .setAudience(new URL(to.endpoint).origin)
      .setExpirationTime('12h')
      .setSubject(origin)
      .sign(await importJWK(jwk, 'ES256'));
    const res = await fetch(to.endpoint, {
      method: 'POST',
      headers: {
        authorization: `vapid t=${jwt}, k=${publicKey(jwk)}`,
        'content-type': 'application/octet-stream',
        'content-encoding': 'aes128gcm',
        ttl: String(TTL_SECONDS),
        urgency: 'high',
      },
      body: await encrypt(to, text),
      signal: AbortSignal.timeout(10_000),
    });
    await res.body?.cancel();
    // The browser unsubscribed, or the app was removed.
    if (res.status === 404 || res.status === 410) db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(to.endpoint);
    else if (!res.ok) console.error(`push: HTTP ${res.status}`);
  } catch (err) {
    console.error('push failed', err instanceof Error ? err.message : err);
  }
}

/** Notifies the chat's other people. Their service worker (web/messages/public/push-sw.js) shows it, unless the app is on screen. */
export function pushMessage({ db, hub, ctx }: Services, message: MessageDTO, origin: string) {
  const chat = getConversation(db, message.conversationId);
  const sender = getUser(db, message.senderId);
  if (!chat || !sender) return;
  const a = message.attachment;
  const text = message.body.slice(0, MAX_TEXT) || (a?.mime.startsWith('image/') ? '📷 Photo' : `📎 ${a?.filename.slice(0, MAX_TEXT)}`);
  const inGroup = chat.kind === 'group' && !!chat.title;
  const payload = JSON.stringify({
    conversationId: chat.id,
    messageId: message.id,
    title: inGroup ? chat.title!.slice(0, 100) : sender.display_name,
    body: inGroup ? `${sender.display_name}: ${text}` : text,
  });

  const notify = async (userId: number) => {
    if (hub.isConnected(userId)) {
      await new Promise((r) => setTimeout(r, READ_FIRST_MS));
      const read = db.prepare('SELECT last_read_message_id AS id FROM members WHERE conversation_id = ? AND user_id = ?').get(chat.id, userId) as { id: number } | undefined;
      if (!read || read.id >= message.id) return;
    }
    const devices = db.prepare('SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ?').all(userId) as Subscription[];
    await Promise.all(devices.map((d) => send(db, d, payload, origin)));
  };
  for (const id of memberIds(db, chat.id)) if (id !== sender.id) ctx.waitUntil(notify(id));
}

// ---------- the browser's side ----------

export function registerPushRoutes(app: App, s: Services) {
  const { db } = s;

  app.get('/api/push/key', requireHuman(s), async (c) => c.json({ key: publicKey(await vapidKey(db)) }));

  /** This browser wants notifications for whoever is signed in; a PushSubscription's toJSON(). */
  app.post('/api/push/subscriptions', requireHuman(s), async (c) => {
    const { endpoint, keys } = await readBody(c);
    const p256dh = String(keys?.p256dh ?? '');
    const auth = String(keys?.auth ?? '');
    const valid = typeof endpoint === 'string' && endpoint.length <= 2000 && URL.canParse(endpoint) && new URL(endpoint).protocol === 'https:';
    if (!valid || unb64(p256dh).length !== 65 || unb64(auth).length !== 16) throw new HttpError(400, 'Not a push subscription');
    // null only in development, where there are no sessions.
    const session = db.prepare('SELECT id FROM sessions WHERE token_hash = ?').get(sha256(getCookie(c, SESSION_COOKIE) ?? '')) as { id: number } | undefined;
    db.prepare(
      `INSERT INTO push_subscriptions (endpoint, user_id, session_id, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (endpoint) DO UPDATE SET user_id = excluded.user_id, session_id = excluded.session_id, p256dh = excluded.p256dh, auth = excluded.auth`,
    ).run(endpoint, c.var.user.id, session?.id ?? null, p256dh, auth, now());
    return c.json({ ok: true }, 201);
  });
}
