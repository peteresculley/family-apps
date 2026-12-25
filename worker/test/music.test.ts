import { describe, expect, it } from 'vitest';
import { app, connect, ids, login, openSocket, srv } from './harness.js';

// The Family app's Music: players with their songs, and commands to them.

const id = (n: number) => String(n).padStart(16, '0');
const songs = [
  { id: id(1), title: 'Angel', artist: 'Massive Attack', folder: 'm', duration: 380 },
  { id: id(2), title: 'Layla', artist: '', folder: '', duration: 0 },
];
const idle = { song: null, playing: false, position: 0, volume: 70, autoplay: true, repeat: false, error: null };

/** A stand-in for laptop-music/agent.mjs. */
async function fakePlayer(token: string) {
  const { ws, events: got, closed } = await openSocket('/api/music/agent');
  const send = (m: object) => ws.send(JSON.stringify(m));
  send({ type: 'hello', token, version: 1 });
  return { got, closed, send, ws, welcomed: () => expect.poll(() => got.some((m) => m.type === 'welcome')).toBe(true) };
}

async function setup(name = 'Laptop') {
  const p = await login('peter');
  const made = await app.inject({ method: 'POST', url: '/api/music/players', headers: p, payload: { name } });
  expect(made.statusCode).toBe(201);
  const { player, token } = made.json();
  const get = async () => (await app.inject({ url: '/api/music/players', headers: p })).json().players.find((x: any) => x.id === player.id);
  const act = (payload: object, h: object = p) => app.inject({ method: 'POST', url: `/api/music/players/${player.id}/do`, headers: h, payload });
  return { p, player, token, get, act };
}

describe('music', () => {
  it('shows a player with its songs, and passes on commands to it', async () => {
    const { p, player, token, get, act } = await setup();
    expect(token).toMatch(/^pmm_/);
    expect(player).toMatchObject({ name: 'Laptop', online: false, lastSeenAt: null, songs: 0, song: null, playing: false });
    expect((await act({ action: 'pause' })).statusCode).toBe(409);

    const w = await connect('wife');
    const laptop = await fakePlayer(token);
    await laptop.welcomed();
    laptop.send({ type: 'songs', songs: [...songs, { id: '../evil', title: 'x' }] });
    laptop.send({ type: 'state', state: idle });
    await expect.poll(async () => (await get()).volume).toBe(70);
    expect(await get()).toMatchObject({ online: true, songs: 2, song: null });
    expect((await app.inject({ url: `/api/music/players/${player.id}/songs`, headers: { cookie: w.cookie } })).json().songs).toEqual(songs);
    await expect.poll(() => w.events.some((e) => e.type === 'music.changed')).toBe(true);

    // The other person plays a song; the answer comes once the player did it.
    const playing = act({ action: 'play', song: id(1), queue: [id(1), id(2)], extra: 'no' }, { cookie: w.cookie });
    await expect.poll(() => laptop.got.find((m) => m.type === 'do')).toEqual({ type: 'do', cmdId: expect.any(Number), action: 'play', song: id(1), queue: [id(1), id(2)] });
    laptop.send({ type: 'done', cmdId: laptop.got.find((m) => m.type === 'do').cmdId, state: { ...idle, song: songs[0], playing: true, position: 5 } });
    const res = await playing;
    expect(res.statusCode).toBe(200);
    expect(res.json().player).toMatchObject({ playing: true, song: songs[0] });
    // The seconds count on without the player saying so.
    const { position } = await get();
    expect(position).toBeGreaterThanOrEqual(5);
    await expect.poll(async () => (await get()).position).toBeGreaterThan(position);

    // What the player refuses, and what isn't a command.
    const refused = act({ action: 'volume', volume: 30 });
    await expect.poll(() => laptop.got.at(-1)).toMatchObject({ action: 'volume', volume: 30 });
    laptop.send({ type: 'done', cmdId: laptop.got.at(-1).cmdId, error: 'No speakers', state: idle });
    expect((await refused).statusCode).toBe(502);
    for (const bad of [{ action: 'run' }, { action: 'play', song: '/etc/passwd' }, { action: 'play', song: id(1), queue: ['x'] }, { action: 'volume', volume: 101 }, { action: 'repeat', on: 'yes' }, { action: 'next' }, { action: 'seek', position: -1 }])
      expect((await act(bad)).statusCode).toBe(400);

    // Gone in the middle of a command.
    const left = act({ action: 'refresh' });
    await expect.poll(() => laptop.got.at(-1)).toMatchObject({ action: 'refresh' });
    laptop.ws.close();
    expect((await left).statusCode).toBe(502);
    expect(await get()).toMatchObject({ online: false, playing: false, songs: 2 });
    w.ws.close();
    expect((await app.inject({ method: 'DELETE', url: `/api/music/players/${player.id}`, headers: p })).statusCode).toBe(200);
    expect(await get()).toBeUndefined();
  });

  it('plays on several at once, each by its own token', async () => {
    const a = await setup('Laptop');
    const b = await setup('Kitchen');
    const one = await fakePlayer(a.token);
    const two = await fakePlayer(b.token);
    await one.welcomed();
    await two.welcomed();
    one.send({ type: 'state', state: { ...idle, song: songs[0], playing: true } });
    two.send({ type: 'state', state: { ...idle, song: songs[1], playing: true } });
    await expect.poll(async () => [(await a.get()).song?.title, (await b.get()).song?.title]).toEqual(['Angel', 'Layla']);
    expect([(await a.get()).playing, (await b.get()).playing]).toEqual([true, true]);

    // A new token cuts the old one off.
    expect((await app.inject({ method: 'POST', url: `/api/music/players/${a.player.id}/token`, headers: a.p })).statusCode).toBe(201);
    expect(await one.closed).toBe(4401);
    expect(await (await fakePlayer(a.token)).closed).toBe(4401);
    expect(await b.get()).toMatchObject({ online: true, playing: true });
    two.ws.close();
  });

  it('is for people only', async () => {
    const bot = { authorization: `Bearer ${await srv.createApiToken(ids.bot, null)}` };
    expect((await app.inject({ url: '/api/music/players', headers: bot })).statusCode).toBe(403);
    expect((await app.inject({ url: '/api/music/players' })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/music/agent' })).statusCode).toBe(426);
  });
});
