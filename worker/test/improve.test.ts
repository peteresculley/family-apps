import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fromLocal } from '../../server/src/localTime.js';
import { app, bindings, ids, inServer, login, sql, srv, TZ } from './harness.js';

// The apps improving themselves: complaints (spoken ones are written down by a made-up transcriber), and what the improver remembers.

let p: { cookie: string };
let w: { cookie: string };
let improver: { authorization: string };
let hear: (audio: Uint8Array) => Promise<string>;
const at = (d: number, h: number) => fromLocal(2027, 1, d, h, 0, 0, TZ);
const req = async (method: string, url: string, headers: object, payload?: any) => {
  const r = await app.inject({ method, url, headers, payload });
  return { status: r.statusCode, ...(r.body ? r.json() : {}) };
};
const say = (headers: object, more = '') =>
  req('POST', `/api/complaints/voice?app=sleep&screen=/s/${more}`, { ...headers, 'content-type': 'audio/webm;codecs=opus' }, new Uint8Array([1, 2, 3]));
const recordings = async () => (await bindings.FILES.list({ prefix: 'complaints/' })).objects.length;
const admin = { authorization: 'Bearer test-admin' };

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(at(10, 20));
  [p, w] = [await login('peter'), await login('wife')];
  hear = async () => 'The list jumps';
  await inServer((s) => void (s.services.transcribe = (a) => hear(a)));
  improver = { authorization: `Bearer ${(await req('POST', '/api/admin/improver-token', admin)).token}` };
});
afterEach(() => void vi.useRealTimers());

const ship = async (more: object = {}) =>
  (await req('POST', '/api/improve/improvements', improver, { app: 'sleep', kind: 'complaint', state: 'shipped', title: 'No jumping', question: 'Does the list stay put now?', checkOn: '2027-01-24', commit: 'abc', ...more })).improvement;
const question = async (who: object, a = 'sleep') => (await req('GET', `/api/improvements/question?app=${a}`, who)).question;

describe('complaints', () => {
  it('writes down what is said and keeps no recording', async () => {
    const { status, complaint } = await say(w);
    expect(status).toBe(201);
    expect(complaint).toMatchObject({ person: ids.wife, app: 'sleep', screen: '/s/', via: 'voice', text: 'The list jumps', state: 'new' });
    expect(await recordings()).toBe(0);
    hear = async () => '';
    expect((await say(w)).status).toBe(422);
    // Taking it back: one's own only.
    expect((await req('DELETE', `/api/complaints/${complaint.id}`, p)).status).toBe(404);
    expect((await req('DELETE', `/api/complaints/${complaint.id}`, w)).status).toBe(200);
    expect(await sql.all('SELECT * FROM complaints')).toEqual([]);
  });

  it('keeps a recording that could not be written down until it can be', async () => {
    hear = async () => Promise.reject(new Error('down'));
    expect((await say(w)).complaint.text).toBe(null);
    expect(await recordings()).toBe(1);
    await req('POST', '/api/improve/start', improver);
    expect(await recordings()).toBe(1);
    hear = async (a) => `heard ${a.length} bytes`;
    await req('POST', '/api/improve/start', improver);
    expect(await recordings()).toBe(0);
    expect(await sql.get('SELECT text, recording, state FROM complaints')).toEqual({ text: 'heard 3 bytes', recording: null, state: 'new' });
    // It doesn't stay for ever either.
    hear = async () => Promise.reject(new Error('down'));
    await say(w);
    for (let i = 0; i < 5; i++) await req('POST', '/api/improve/start', improver);
    expect(await recordings()).toBe(0);
    expect(await sql.get('SELECT text, state FROM complaints WHERE id = 2')).toEqual({ text: '', state: 'declined' });
  });

  it('takes only recordings, of a normal size', async () => {
    expect((await req('POST', '/api/complaints/voice', { ...w, 'content-type': 'text/plain' }, 'x')).status).toBe(415);
    expect((await req('POST', '/api/complaints/voice', { ...w, 'content-type': 'audio/mp4' }, new Uint8Array(5 * 1024 * 1024 + 1))).status).toBe(413);
    expect((await req('POST', '/api/complaints', w, { text: '  ' })).status).toBe(400);
    expect((await req('POST', '/api/complaints', w, { text: 'Too small', app: 'nonsense' })).complaint).toMatchObject({ app: '', via: 'typed' });
  });
});

describe('improvements', () => {
  it('asks whoever complained whether it is better, later, in that app, and not too often', async () => {
    const { complaint } = await say(w);
    const i = await ship({ complaints: [complaint.id] });
    expect(i).toMatchObject({ complaints: [complaint.id], state: 'shipped' });
    expect(await sql.get('SELECT state FROM complaints')).toEqual({ state: 'done' });
    expect(await question(w)).toBe(null); // too soon
    vi.setSystemTime(at(11, 12));
    expect(await question(p)).toBe(null); // never complained
    expect(await question(w, 'todo')).toBe(null);
    expect(await question(w)).toEqual({ id: i.id, question: 'Does the list stay put now?' });
    await req('POST', `/api/improvements/${i.id}/answer`, w, { better: null });
    expect(await question(w)).toBe(null);
    vi.setSystemTime(at(14, 12));
    expect(await question(w)).toMatchObject({ id: i.id });
    await req('POST', `/api/improvements/${i.id}/answer`, w, { better: false });
    vi.setSystemTime(at(20, 12));
    expect(await question(w)).toBe(null);
    await say(w, `&about=${i.id}`);
    const all = await req('GET', '/api/improvements', improver);
    expect(all.improvements[0].answers).toMatchObject([{ person: ids.wife, better: false }]);
    expect(all.complaints[0]).toMatchObject({ notBetterAfter: i.id, state: 'new' });
    // Undone: the complaint stands again.
    await req('PATCH', `/api/improve/improvements/${i.id}`, improver, { state: 'undone', result: 'Worse' });
    expect(await sql.all('SELECT state FROM complaints')).toEqual([{ state: 'new' }, { state: 'new' }]);
  });

  it('leaves deciding to people', async () => {
    const { complaint } = await req('POST', '/api/complaints', p, { text: 'Too many taps', app: 'todo' });
    const i = await ship({ kind: 'friction', state: 'proposed', complaints: [complaint.id] });
    for (const state of ['approved', 'rejected', 'nonsense']) expect((await req('PATCH', `/api/improve/improvements/${i.id}`, improver, { state })).status).toBe(400);
    expect((await req('POST', `/api/improvements/${i.id}/decide`, improver, { approve: true })).status).toBe(401);
    expect((await req('POST', `/api/improvements/${i.id}/decide`, p, { approve: false, note: 'I like it so' })).improvement).toMatchObject({ state: 'rejected', result: 'I like it so', decidedBy: ids.peter });
    expect(await sql.get('SELECT state, note FROM complaints')).toEqual({ state: 'declined', note: 'I like it so' });
    await req('PATCH', `/api/improve/improvements/${i.id}`, improver, { state: 'shipped' });
    expect((await req('POST', `/api/improvements/${i.id}/decide`, p, { approve: true })).status).toBe(409);
  });

  it('gives the improver usage and its own routes, and nothing else', async () => {
    expect((await req('PUT', '/api/improve/nights/2027-01-10', improver, { summary: 'Quiet', decided: true })).status).toBe(200);
    await req('PUT', '/api/improve/nights/2027-01-10', improver, { summary: 'Quiet again' });
    expect((await req('GET', '/api/improvements', p)).nights).toMatchObject([{ night: '2027-01-10', summary: 'Quiet again', decided: true }]);
    for (const url of ['/api/usage?by=app', '/api/usage/events', '/api/usage/devices', '/api/usage/requests']) expect((await req('GET', url, improver)).status, url).toBe(200);
    for (const url of ['/api/me', '/api/recipes', '/api/conversations', '/api/sleep/sleeps', '/api/complaints/voice', '/api/location']) expect((await req('GET', url, improver)).status, url).not.toBe(200);
    expect((await req('POST', '/api/complaints', improver, { text: 'x' })).status).toBe(401);
    for (const headers of [p, {}, { authorization: 'Bearer pmn_wrong' }]) expect((await req('POST', '/api/improve/start', headers)).status).toBe(401);
    // A new key replaces the old.
    await req('POST', '/api/admin/improver-token', admin);
    expect((await req('POST', '/api/improve/start', improver)).status).toBe(401);
  });

  it('works through assistants', async () => {
    await sql.run(`INSERT OR IGNORE INTO oauth_clients (id, name, redirect_uris, created_at) VALUES ('c1', 'Claude', '[]', 0)`);
    const grant = Number((await sql.run(`INSERT INTO oauth_grants (client_id, user_id, created_at, last_used_at) VALUES ('c1', ?, 0, 0)`, ids.peter)).lastInsertRowid);
    const ai = (await srv.issueOAuthTokens(grant)).access;
    const call = async (name: string, args: object = {}) => {
      const r = await req('POST', '/mcp', { authorization: `Bearer ${ai}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' }, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
      return JSON.parse(r.result.content[0].text);
    };
    expect(await call('improvement_report')).toMatchObject({ last_night: 'It never ran yet' });
    const { reported } = await call('report_problem', { text: 'The map is slow', app: 'family' });
    const i = await ship({ kind: 'judgement', state: 'proposed', title: 'Faster map', complaints: [reported.id] });
    await req('PUT', '/api/improve/nights/2027-01-10', improver, { summary: 'Quiet' });
    const r = await call('improvement_report', { state: 'proposed' });
    expect(r).toMatchObject({ last_night: '2027-01-10', improvements: [{ id: i.id, title: 'Faster map' }], complaints: [{ person: 'Peter', text: 'The map is slow', via: 'assistant', state: 'planned' }] });
    expect(await call('decide_improvement', { id: i.id, approve: true })).toEqual({ id: i.id, title: 'Faster map', state: 'approved' });
    expect((await req('DELETE', `/api/complaints/${reported.id}`, { authorization: `Bearer ${ai}` })).status).toBe(403);
  });
});
