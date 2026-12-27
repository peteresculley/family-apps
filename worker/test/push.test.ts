import crypto from 'node:crypto';
import { importJWK, jwtVerify } from 'jose';
import { beforeEach, describe, expect, it } from 'vitest';
import { app, connect, ids, login, ORIGIN, sql, srv, web, type Who } from './harness.js';

const unb64 = (s: string) => Buffer.from(s, 'base64url');

/** What a browser does with a push (RFC 8291). */
function decrypt(body: Uint8Array, privateKey: string, auth: string): string {
  const b = Buffer.from(body);
  const [salt, theirs, sealed] = [b.subarray(0, 16), b.subarray(21, 86), b.subarray(86)];
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.setPrivateKey(unb64(privateKey));
  const hkdf = (secret: Uint8Array, s: Uint8Array, info: Uint8Array | string, n: number) => Buffer.from(crypto.hkdfSync('sha256', secret, s, info, n));
  const secret = hkdf(ecdh.computeSecret(theirs), unb64(auth), Buffer.concat([Buffer.from('WebPush: info\0'), ecdh.getPublicKey(), theirs]), 32);
  const d = crypto.createDecipheriv('aes-128-gcm', hkdf(secret, salt, 'Content-Encoding: aes128gcm\0', 16), hkdf(secret, salt, 'Content-Encoding: nonce\0', 12));
  d.setAuthTag(sealed.subarray(-16));
  const text = Buffer.concat([d.update(sealed.subarray(0, -16)), d.final()]);
  expect(text.at(-1)).toBe(2);
  return text.subarray(0, -1).toString();
}

// The example keys of RFC 8291, appendix A.
const PRIVATE = 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94';
const keys = { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' };

let pushes: { device: string; headers: Headers; data: any }[];
let answer: number;

beforeEach(() => {
  pushes = [];
  answer = 201;
  web.set('push.example', async (url, init) => {
    const body = new Uint8Array(await new Response(init.body).arrayBuffer());
    pushes.push({ device: url.pathname.slice(1), headers: new Headers(init.headers), data: JSON.parse(decrypt(body, PRIVATE, keys.auth)) });
    return new Response(null, { status: answer });
  });
});

const subscribe = (headers: object, device: string) =>
  app.inject({ method: 'POST', url: '/api/push/subscriptions', headers, payload: { endpoint: `https://push.example/${device}`, keys } });
const say = async (who: Who, body: string, chat = ids.us) =>
  (await app.inject({ method: 'POST', url: `/api/conversations/${chat}/messages`, headers: await login(who), payload: { body } })).json().message;
const settle = (ms = 300) => new Promise((r) => setTimeout(r, ms));

describe('notifications of new messages', () => {
  it('the test’s own decryption reads the example of RFC 8291', () => {
    const example = 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN';
    expect(decrypt(unb64(example), PRIVATE, keys.auth)).toBe('When I grow up, I want to be a watermelon');
  });

  it('reach every device of the others in the chat, encrypted and signed, but not the sender', async () => {
    const wife = await login('wife');
    expect((await subscribe(wife, 'phone')).statusCode).toBe(201);
    await subscribe(await login('wife'), 'laptop');
    await subscribe(await login('peter'), 'peter');
    await subscribe(await login('stranger'), 'stranger');
    const m = await say('peter', 'Dinner?');
    await expect.poll(() => pushes.map((p) => p.device).sort()).toEqual(['laptop', 'phone']);
    expect(pushes[0].data).toEqual({ conversationId: ids.us, messageId: m.id, title: 'Peter', body: 'Dinner?' });

    const [, jwt, k] = pushes[0].headers.get('authorization')!.match(/^vapid t=(.+), k=(.+)$/)!;
    expect((await app.inject({ url: '/api/push/key', headers: wife })).json().key).toBe(k);
    const raw = unb64(k);
    const jwk = { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') };
    const { payload } = await jwtVerify(jwt, await importJWK(jwk, 'ES256'), { audience: 'https://push.example' });
    expect(payload.sub).toBe(ORIGIN);
  });

  it('name the sender in a group, and fit however long the message is', async () => {
    await subscribe(await login('wife'), 'phone');
    const group = await srv.createConversation({ kind: 'group', title: 'Fam', memberIds: [ids.peter, ids.wife] });
    await say('peter', '👋'.repeat(5000), group);
    await expect.poll(() => pushes.length).toBe(1);
    expect(pushes[0].data).toMatchObject({ title: 'Fam', body: expect.stringMatching(/^Peter: 👋/) });
  });

  it('are skipped when the message is read at once in an open app', async () => {
    const wife = await connect('wife');
    await subscribe({ cookie: wife.cookie }, 'phone');
    const m = await say('peter', 'seen');
    await app.inject({ method: 'POST', url: `/api/conversations/${ids.us}/read`, headers: { cookie: wife.cookie }, payload: { messageId: m.id } });
    await say('peter', 'not seen');
    await expect.poll(() => pushes.map((p) => p.data.body), { timeout: 4000 }).toEqual(['not seen']);
    await settle();
    expect(pushes.length).toBe(1);
    wife.ws.close();
  });

  it('stop when the device signs out, or its browser is gone', async () => {
    const phone = await login('wife');
    await subscribe(phone, 'phone');
    await subscribe(await login('wife'), 'laptop');
    await app.inject({ method: 'POST', url: '/api/sign-out', headers: phone, payload: {} });
    answer = 410;
    await say('peter', 'one');
    await expect.poll(() => pushes.map((p) => p.device)).toEqual(['laptop']);
    await expect.poll(() => sql.all('SELECT endpoint FROM push_subscriptions')).toEqual([]);
  });

  it('go to whoever signed in on the browser last', async () => {
    await subscribe(await login('wife'), 'shared');
    await subscribe(await login('peter'), 'shared');
    expect(await sql.all('SELECT user_id FROM push_subscriptions')).toEqual([{ user_id: ids.peter }]);
  });

  it('refuse bots and bad subscriptions', async () => {
    const bot = { authorization: `Bearer ${await srv.createApiToken(ids.bot, 'test')}` };
    expect((await subscribe(bot, 'bot')).statusCode).toBe(403);
    const headers = await login('wife');
    for (const payload of [{}, { endpoint: 'http://push.example/x', keys }, { endpoint: 'https://push.example/x', keys: { p256dh: 'AA', auth: 'AA' } }])
      expect((await app.inject({ method: 'POST', url: '/api/push/subscriptions', headers, payload })).statusCode).toBe(400);
  });
});
