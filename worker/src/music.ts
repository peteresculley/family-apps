import { requireHuman } from './auth.js';
import { notFound, rateLimit, readBody, type App, type Ctx, type Services } from './http.js';
import { PONG } from './hub.js';
import { HttpError, now, personIds, randomToken, sha256 } from './store.js';

// Music, in the Family app: devices that play their own songs, controlled from any phone. Several can play at once.
//
// A player is a computer running laptop-music/agent.mjs (`npm run music`). Like the other helpers it connects out, to
// /api/music/agent with its token (made here, handed over by the page on that computer). It reports the songs in its
// music folder and what it is doing, whenever that changes; the music itself never comes here. We only ever send it one
// of ACTIONS, with ids of songs it reported, a position, a volume or on/off; it checks them again. The queue is kept by the
// helper, so the music goes on without us. Everyone in the family uses every player; not bots or AI assistants.

export const PLAYER_TOKEN_PREFIX = 'pmm_';
const HELLO_TIMEOUT_MS = 10_000;
const ANSWER_MS = 10_000;
const MAX_NAME = 60;
/** Must match MAX_SONGS in laptop-music/agent.mjs. */
const MAX_SONGS = 5000;

export interface SongDTO {
  id: string;
  title: string;
  artist: string;
  /** Where it is in the music folder, '' at the top. */
  folder: string;
  /** Seconds; 0 when unknown. */
  duration: number;
}

export interface PlayerDTO {
  id: number;
  name: string;
  online: boolean;
  lastSeenAt: number | null;
  /** How many songs it has, and when they last changed (a new songsAt: fetch them again). */
  songs: number;
  songsAt: number | null;
  /** The song that is playing or paused. */
  song: SongDTO | null;
  playing: boolean;
  /** Seconds into the song, at the moment of this answer. */
  position: number;
  /** 0–100; null when not known. */
  volume: number | null;
  /** When a song ends: on to the next one of the list. */
  autoplay: boolean;
  /** When a song ends: play it again (goes before autoplay). */
  repeat: boolean;
  /** Why it stopped, if something went wrong. */
  error: string | null;
}

interface PlayerState {
  song: SongDTO | null;
  playing: boolean;
  position: number;
  volume: number | null;
  autoplay: boolean;
  repeat: boolean;
  error: string | null;
}

export type Command =
  | { action: 'play'; song: string; queue: string[] }
  | { action: 'pause' | 'resume' }
  /** Look for new songs now; its answer comes after the songs. */
  | { action: 'refresh' }
  | { action: 'autoplay' | 'repeat'; on: boolean }
  | { action: 'seek'; position: number }
  | { action: 'volume'; volume: number };

const songId = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{16}$/.test(v);
const text = (v: unknown, max = 200) => (typeof v === 'string' ? v.slice(0, max) : '');
const seconds = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(v, 1e6) : 0);
const isVolume = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 100;

function cleanSong(v: any): SongDTO | null {
  if (!songId(v?.id)) return null;
  return { id: v.id, title: text(v.title) || 'Untitled', artist: text(v.artist), folder: text(v.folder, 300), duration: seconds(v.duration) };
}

function cleanState(v: any): PlayerState {
  const song = cleanSong(v?.song);
  return {
    song,
    playing: !!song && v.playing === true,
    position: song ? seconds(v.position) : 0,
    volume: isVolume(v?.volume) ? v.volume : null,
    autoplay: v?.autoplay !== false,
    repeat: v?.repeat === true,
    error: text(v?.error, 300) || null,
  };
}

/** A command asked for through the API; throws when it is not one. */
export function parseCommand(b: any): Command {
  switch (b?.action) {
    case 'play': {
      const queue = b.queue ?? [b.song];
      if (!songId(b.song) || !Array.isArray(queue) || queue.length > MAX_SONGS || !queue.every(songId)) throw new HttpError(400, 'Not a song');
      return { action: 'play', song: b.song, queue };
    }
    case 'pause':
    case 'resume':
    case 'refresh':
      return { action: b.action };
    case 'autoplay':
    case 'repeat':
      if (typeof b.on !== 'boolean') throw new HttpError(400, 'on must be true or false');
      return { action: b.action, on: b.on };
    case 'seek':
      if (typeof b.position !== 'number' || !(b.position >= 0 && b.position <= 1e6)) throw new HttpError(400, 'position must be in seconds');
      return { action: 'seek', position: b.position };
    case 'volume':
      if (!isVolume(b.volume)) throw new HttpError(400, 'Volume must be 0–100');
      return { action: 'volume', volume: b.volume };
    default:
      throw new HttpError(400, 'Unknown action');
  }
}

function parseName(v: unknown): string {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s) throw new HttpError(400, 'The name is empty');
  if (s.length > MAX_NAME) throw new HttpError(400, 'The name is too long');
  return s;
}

/** What is attached to a player's WebSocket (it outlives our memory, see hub.ts). */
interface PlayerSocket {
  /** null until its hello is accepted, and again once it is replaced or cut off. */
  playerId: number | null;
  connectedAt: number;
}

export function registerMusicRoutes(app: App, s: Services) {
  const { db, hub, ctx } = s;
  const human = requireHuman(s);

  const attached = (ws: WebSocket) => ws.deserializeAttachment() as PlayerSocket;
  const sockets = () => ctx.getWebSockets('music').filter((ws) => ws.readyState === WebSocket.OPEN);
  const socketOf = (id: number) => sockets().find((ws) => attached(ws).playerId === id);
  const changed = () => hub.publish(personIds(db), { type: 'music.changed' });
  /** Requests waiting for a player's answer, by command id. Only lives as long as those requests. */
  const waiting = new Map<number, { playerId: number; resolve: (error: string | null) => void }>();
  let lastCmd = 0;

  const SELECT = `SELECT id, name, last_seen_at, songs_at, state, state_at, json_array_length(songs) AS n FROM music_players`;
  const getRow = (id: number) => db.prepare(`${SELECT} WHERE id = ?`).get(id) as any;
  function toPlayer(r: any): PlayerDTO {
    const ws = socketOf(r.id);
    // Its pings are answered while we sleep, so a connected one was last seen at its latest ping.
    const ping = ws && ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime();
    const st = cleanState(r.state ? JSON.parse(r.state) : null);
    const playing = !!ws && st.playing;
    const position = st.position + (playing ? Math.max(0, now() - r.state_at) / 1000 : 0);
    return {
      id: r.id,
      name: r.name,
      online: !!ws,
      lastSeenAt: ping ? Math.max(ping, r.last_seen_at ?? 0) : r.last_seen_at,
      songs: r.n,
      songsAt: r.songs_at,
      ...st,
      playing,
      position: st.song?.duration ? Math.min(position, st.song.duration) : position,
    };
  }

  app.get('/api/music/players', human, (c) => c.json({ players: (db.prepare(`${SELECT} ORDER BY id`).all() as any[]).map(toPlayer) }));

  app.get('/api/music/players/:id/songs', human, (c) => {
    const r = db.prepare('SELECT songs, songs_at FROM music_players WHERE id = ?').get(Number(c.req.param('id'))) as any;
    return r ? c.json({ songs: JSON.parse(r.songs) as SongDTO[], songsAt: r.songs_at }) : notFound(c);
  });

  /** Does something on a player; answers once it has done it (with what it is doing now), or with why not. */
  app.post('/api/music/players/:id/do', human, rateLimit(120, '1 minute'), async (c) => {
    const command = parseCommand(await readBody(c));
    const r = getRow(Number(c.req.param('id')));
    if (!r) return notFound(c);
    const ws = socketOf(r.id);
    if (!ws) throw new HttpError(409, `${r.name} is offline`);
    const cmdId = (lastCmd = Math.max(lastCmd + 1, now()));
    const error = await new Promise<string | null>((resolve) => {
      waiting.set(cmdId, { playerId: r.id, resolve });
      setTimeout(() => resolve(`No answer from ${r.name}`), ANSWER_MS);
      ws.send(JSON.stringify({ type: 'do', cmdId, ...command }));
    });
    waiting.delete(cmdId);
    if (error) throw new HttpError(502, error);
    const after = getRow(r.id);
    return after ? c.json({ player: toPlayer(after) }) : notFound(c);
  });

  // ---------- setting players up ----------

  /** Closes a player's connection: what it still sends is ignored. */
  function cut(ws: WebSocket, code: number, reason: string) {
    const { playerId } = attached(ws);
    ws.serializeAttachment({ ...attached(ws), playerId: null });
    ws.close(code, reason);
    lost(playerId);
  }
  /** Its commands won't be answered any more. */
  function lost(playerId: number | null) {
    for (const w of waiting.values()) if (w.playerId === playerId) w.resolve('The device disconnected');
  }
  function disconnect(id: number) {
    const ws = socketOf(id);
    if (ws) cut(ws, 4401, 'unauthorized');
  }

  /** A new player. Its token is only shown now (the page hands it to the helper). */
  app.post('/api/music/players', human, async (c) => {
    const name = parseName((await readBody(c)).name);
    const token = PLAYER_TOKEN_PREFIX + randomToken();
    const id = Number(
      db.prepare('INSERT INTO music_players (name, token_hash, added_by, created_at) VALUES (?, ?, ?, ?)').run(name, sha256(token), c.var.user.id, now())
        .lastInsertRowid,
    );
    changed();
    return c.json({ player: toPlayer(getRow(id)), token }, 201);
  });

  app.patch('/api/music/players/:id', human, async (c) => {
    const name = parseName((await readBody(c)).name);
    const id = Number(c.req.param('id'));
    if (!getRow(id)) return notFound(c);
    db.prepare('UPDATE music_players SET name = ? WHERE id = ?').run(name, id);
    changed();
    return c.json({ player: toPlayer(getRow(id)) });
  });

  /** A new token, for setting it up again (or a leaked one): the old one stops working. */
  app.post('/api/music/players/:id/token', human, (c) => {
    const id = Number(c.req.param('id'));
    if (!getRow(id)) return notFound(c);
    const token = PLAYER_TOKEN_PREFIX + randomToken();
    db.prepare('UPDATE music_players SET token_hash = ? WHERE id = ?').run(sha256(token), id);
    disconnect(id);
    changed();
    return c.json({ player: toPlayer(getRow(id)), token }, 201);
  });

  app.delete('/api/music/players/:id', human, (c) => {
    const id = Number(c.req.param('id'));
    if (!getRow(id)) return notFound(c);
    disconnect(id);
    db.prepare('DELETE FROM music_players WHERE id = ?').run(id);
    changed();
    return c.json({ ok: true });
  });

  // ---------- the player's helper ----------
  //
  //   helper → {type: 'hello', token, version}    first, within 10 s
  //   server → {type: 'welcome', id, name}        or a close with 4401
  //   helper → {type: 'songs', songs: [Song, …]}  after the welcome, then whenever they changed
  //   helper → {type: 'state', state}             the same; {song: Song | null, playing, position, volume, autoplay, repeat, error}
  //   server → {type: 'do', cmdId, ...Command}
  //   helper → {type: 'done', cmdId, error?, state}
  //   helper → {type: 'ping'}                     every 30 s; answered with {type: 'pong'} (by the runtime, hub.ts)

  app.get('/api/music/agent', (c: Ctx) => {
    if (c.req.header('upgrade')?.toLowerCase() !== 'websocket') return c.json({ error: 'Expected a WebSocket' }, 426);
    const { 0: client, 1: server } = new WebSocketPair();
    ctx.acceptWebSocket(server, ['music']);
    server.serializeAttachment({ playerId: null, connectedAt: now() } satisfies PlayerSocket);
    return new Response(null, { status: 101, webSocket: client });
  });

  const saveState = (id: number, state: unknown) =>
    db.prepare('UPDATE music_players SET state = ?, state_at = ? WHERE id = ?').run(JSON.stringify(cleanState(state)), now(), id);

  function onMessage(ws: WebSocket, data: string | ArrayBuffer) {
    if (ws.readyState !== WebSocket.OPEN) return;
    let msg: any;
    try {
      msg = JSON.parse(String(data));
    } catch {
      return ws.close(4400, 'bad message');
    }
    const { playerId, connectedAt } = attached(ws);
    if (playerId === null) {
      const p =
        msg?.type === 'hello' && typeof msg.token === 'string' && msg.token.startsWith(PLAYER_TOKEN_PREFIX)
          ? (db.prepare('SELECT id, name FROM music_players WHERE token_hash = ?').get(sha256(msg.token)) as any)
          : undefined;
      if (!p) return ws.close(4401, 'unauthorized');
      // The same player connecting again (say, after a network change) replaces its old connection.
      const old = socketOf(p.id);
      if (old) cut(old, 4409, 'replaced');
      ws.serializeAttachment({ playerId: p.id, connectedAt } satisfies PlayerSocket);
      // What it was doing before is out of date; it says so next.
      db.prepare('UPDATE music_players SET last_seen_at = ?, state = NULL WHERE id = ?').run(now(), p.id);
      ws.send(JSON.stringify({ type: 'welcome', id: p.id, name: p.name }));
      changed();
    } else if (msg?.type === 'ping') {
      ws.send(PONG);
    } else if (msg?.type === 'songs' && Array.isArray(msg.songs) && msg.songs.length <= MAX_SONGS) {
      const songs = JSON.stringify(msg.songs.map(cleanSong).filter(Boolean));
      const t = now();
      const { changes } = db.prepare('UPDATE music_players SET songs = ?, songs_at = MAX(?, COALESCE(songs_at, 0) + 1) WHERE id = ? AND songs <> ?').run(songs, t, playerId, songs);
      if (changes) changed();
    } else if (msg?.type === 'state') {
      saveState(playerId, msg.state);
      changed();
    } else if (msg?.type === 'done' && Number.isInteger(msg.cmdId)) {
      saveState(playerId, msg.state);
      const w = waiting.get(msg.cmdId);
      if (w?.playerId === playerId) w.resolve(msg.error ? text(String(msg.error), 300) : null);
      changed();
    }
  }

  function onClose(ws: WebSocket) {
    const { playerId } = attached(ws);
    if (playerId === null) return;
    ws.serializeAttachment({ ...attached(ws), playerId: null });
    db.prepare('UPDATE music_players SET last_seen_at = ? WHERE id = ?').run(now(), playerId);
    lost(playerId);
    changed();
  }

  /** Helpers that never said hello. */
  const silent = () => sockets().filter((ws) => attached(ws).playerId === null);
  function tick(t = now()) {
    for (const ws of silent()) if (attached(ws).connectedAt + HELLO_TIMEOUT_MS <= t) ws.close(4401, 'unauthorized');
  }
  const next = () => Math.min(Infinity, ...silent().map((ws) => attached(ws).connectedAt + HELLO_TIMEOUT_MS));

  return { onMessage, onClose, tick, next };
}
