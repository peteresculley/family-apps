// Plays this computer's music for the Family app (Music, the first tab at /f/ on the family site).
// Everyone in the family can then pick a song and control it from their phone; the sound comes out of this computer's
// own speakers, always: not headphones, a headset or Bluetooth, whatever the computer uses for its other sound.
//
// Install it once as a service that starts at login, from the repo root:  npm run music -- --install
// (or run it in a terminal: npm run music). Then open the Family app on this computer, Music → "Connect this
// computer": the page makes a token and hands it to the helper over http://127.0.0.1:47813, which only answers the
// family site's own pages.
//
// It connects out to the site with the token and tells it the songs in the music folder (names, not the files) and
// what is playing. The site can only ask it to play songs of that folder, by the ids made up here, to pause, seek, set
// the speakers' volume, go on to the next song or repeat (or not), and to look for new songs. The queue is kept here, so the music goes on if the connection drops.
//
// Settings, in laptop-music/.env (only this user can read it):
//   SITE=https://your-family-site   asked for on the first run (else mobile/.env's SERVER_URL). Only this site's pages
//                                    may set the token, so a web page can't point the helper elsewhere.
//   MUSIC_TOKEN=pmm_…                this computer's token, written by "Connect this computer"
//   MUSIC_DIR=/path                  the music folder (~/music or ~/Music by default)
//   MUSIC_AUTOPLAY=on, MUSIC_REPEAT=off   what happens when a song ends, as last chosen in the app
//   MUSIC_SINK=alsa_output.…         the speakers, if they aren't found by themselves (`pactl list short sinks`)
// Works on Linux with PulseAudio or PipeWire, and Node 22. Needs ffmpeg (with ffprobe) and
// pulseaudio-utils (pactl, pacat).
import { execFile, execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
/** MUSIC_ENV, MUSIC_PORT and MUSIC_POLL_MS are for the server's tests. */
const envFile = process.env.MUSIC_ENV || path.join(here, '.env');
/** Must match HELPER in web/family/src/musicHelper.ts. */
const PORT = Number(process.env.MUSIC_PORT) || 47813;
/** How often the speakers are checked while playing. */
const POLL_MS = Number(process.env.MUSIC_POLL_MS) || 2000;
const IDLE_POLL_MS = POLL_MS * 8;
const RESCAN_MS = POLL_MS * 30;
/** Must match MAX_SONGS in worker/src/music.ts. */
const MAX_SONGS = 5000;
const SONG_FILE = /\.(mp3|m4a|aac|flac|ogg|oga|opus|wav|wma|aiff?)$/i;
const TOKEN = /^pmm_[\w-]{20,200}$/;
const SITE = /^https?:\/\/[^/]+$/;

if (process.platform !== 'linux') fail('The music helper works on Linux only (it needs PulseAudio or PipeWire).');

for (const env of [envFile, path.join(repo, 'mobile', '.env')]) {
  if (fs.existsSync(env)) process.loadEnvFile(env);
}

let site = (process.env.SITE || process.env.SERVER_URL || '').replace(/\/+$/, '');
if (!SITE.test(site)) await askSite();
if (process.argv.includes('--install')) {
  saveSettings({ SITE: site });
  install();
  process.exit(0);
}
let token = TOKEN.test(process.env.MUSIC_TOKEN || '') ? process.env.MUSIC_TOKEN : '';
const musicDir = process.env.MUSIC_DIR || ['music', 'Music'].map((d) => path.join(os.homedir(), d)).find((d) => fs.existsSync(d)) || path.join(os.homedir(), 'Music');
/** The family site, plus `npm run dev:server` and the Family dev server. */
const ORIGINS = new Set([site, 'http://localhost:8787', 'http://localhost:5178']);
const setupHint = `Open ${site}/f/ on this computer and choose “Connect this computer”.`;

/** The songs by id, in the order shown: {id, title, artist, folder, duration} and their file. */
let songs = new Map();
/** What ffprobe said about each file, by path, so only new and changed files are read again. */
const probed = new Map();
/** The reading of the folder going on, and the one to follow it (see rescan). */
let scanning = null;
let scanNext = null;

/** The song playing or paused, the ids to go through, and where it was (seconds) when it last started or stopped. */
let current = null;
let queue = [];
let position = 0;
/** pacat playing `current`, and when it started (performance.now()); null while paused or stopped. */
let player = null;
let startedAt = 0;
/** Songs in a row that couldn't be played. */
let failures = 0;
let volume = null;
/** When a song ends: play it again (repeat), or else go on to the next one of the queue (autoplay). */
let autoplay = process.env.MUSIC_AUTOPLAY !== 'off';
let repeat = process.env.MUSIC_REPEAT === 'on';
let problem = null;
/** Commands and song changes, one at a time. */
let work = Promise.resolve();

let socket = null;
let retry = 0;
let retryTimer;
/** What the site was last told, so only changes are sent. */
let reportedState = '';
let reportedSongs = '';
/** waiting (no token), connecting, connected, rejected (the site refused the token). */
let state = 'waiting';
/** This computer as the site knows it, once connected. */
let known = null;
let waiters = [];

const local = http.createServer((req, res) => void handle(req, res));
local.on('error', (e) =>
  fail(e.code === 'EADDRINUSE' ? `Port ${PORT} is taken: the helper is probably already running (as a service?).` : e.message),
);
local.listen(PORT, '127.0.0.1', () => {
  if (token) connectSite();
  else log(`Waiting to be set up. ${setupHint}`);
});
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
process.on('exit', () => player?.kill('SIGKILL'));
void scanLoop();
void watchLoop();

function setState(s, h = known) {
  state = s;
  known = h;
  if (s === 'connected' || s === 'rejected') {
    for (const w of waiters) w();
    waiters = [];
  }
}

// ---------- the site ----------

function connectSite() {
  const ws = new WebSocket(`${site.replace(/^http/, 'ws')}/api/music/agent`);
  socket = ws;
  if (state !== 'connected') setState('connecting');
  let heard = Date.now();
  // The server answers each ping; silence means the connection died quietly (sleep, a network change).
  const heartbeat = setInterval(() => {
    if (socket !== ws) return clearInterval(heartbeat);
    if (Date.now() - heard > 75_000) return lost(4000, 'no answer');
    send({ type: 'ping' });
  }, 30_000);
  ws.onopen = () => ws.send(JSON.stringify({ type: 'hello', token, version: 1 }));
  ws.onmessage = (e) => {
    heard = Date.now();
    let msg;
    try {
      msg = JSON.parse(String(e.data));
    } catch {
      return;
    }
    if (msg.type === 'welcome') {
      retry = 0;
      setState('connected', { id: msg.id ?? null, name: msg.name });
      log(`Connected to ${site} as “${msg.name}”.`);
      reportedState = reportedSongs = '';
      reportSongs();
      report();
    } else if (msg.type === 'do' && Number.isInteger(msg.cmdId)) {
      void command(msg);
    }
  };
  // Node's WebSocket reports a failed connection with an error and no close, so either one leads here, once.
  ws.onclose = (e) => lost(e.code, e.reason);
  ws.onerror = () => lost(1006, '');

  function lost(code, reason) {
    if (socket !== ws) return;
    socket = null;
    clearInterval(heartbeat);
    try {
      ws.close();
    } catch {}
    let wait = Math.min(60_000, 1000 * 2 ** retry++);
    if (code === 4401) {
      setState('rejected', null);
      log(`The site did not accept this computer’s token (revoked, or the computer removed in the app). ${setupHint}`);
      wait = 5 * 60_000;
    } else if (code === 4409) {
      log('Another computer connected with this token; trying again in 10 minutes.');
      wait = 10 * 60_000;
    } else if (state === 'connected') {
      setState('connecting');
    }
    if (code !== 4401 && retry === 1) log(`Not connected (${code}${reason ? ` ${reason}` : ''}); retrying…`);
    retryTimer = setTimeout(connectSite, wait);
  }
}

function send(msg) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(msg));
}

/** The songs, if they changed since last time. */
function reportSongs() {
  if (state !== 'connected') return;
  const list = [...songs.values()].map(({ file, ...song }) => song);
  const json = JSON.stringify(list);
  if (json === reportedSongs) return;
  reportedSongs = json;
  send({ type: 'songs', songs: list });
}

/** What is playing. The site counts the seconds itself. */
function described() {
  const { file, ...song } = current ?? {};
  return { song: current ? song : null, playing: !!player, position: Math.round(at() * 10) / 10, volume, autoplay, repeat, error: problem };
}

/** Tells the site what is playing, if that changed (or always, after a jump in the song). */
function report(jumped = false) {
  if (state !== 'connected') return;
  const s = described();
  const json = JSON.stringify({ ...s, position: s.playing ? 0 : s.position });
  if (json === reportedState && !jumped) return;
  reportedState = json;
  send({ type: 'state', state: s });
}

// ---------- the songs ----------

async function* files(dir) {
  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return; // gone, or not ours to read
  }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) yield* files(full);
    else if (e.isFile() && SONG_FILE.test(e.name)) yield full;
  }
}

/** Title, artist and length from the file's tags; the file's name when it has none. */
async function probe(file) {
  const song = { title: path.basename(file).replace(SONG_FILE, ''), artist: '', duration: 0 };
  try {
    const args = ['-v', 'error', '-show_entries', 'format=duration:format_tags=title,artist:stream_tags=title,artist', '-of', 'json', file];
    const { format, streams } = JSON.parse((await exec('ffprobe', args, { timeout: 20_000 })).stdout);
    // Ogg files have their tags on the stream; the names are upper case in some formats.
    const tags = {};
    for (const t of [...(streams ?? []).map((s) => s.tags), format?.tags]) for (const [k, v] of Object.entries(t ?? {})) tags[k.toLowerCase()] = String(v).trim();
    song.title = (tags.title || song.title).slice(0, 200);
    song.artist = (tags.artist ?? '').slice(0, 200);
    song.duration = Math.round(Number(format?.duration) * 10) / 10 || 0;
  } catch (e) {
    if (e.code === 'ENOENT') log('ffprobe is missing: install ffmpeg.');
  }
  return song;
}

async function scan() {
  const found = [];
  for await (const file of files(musicDir)) {
    if (found.length === MAX_SONGS) {
      log(`Only the first ${MAX_SONGS} songs are used.`);
      break;
    }
    found.push(file);
  }
  const there = new Set(found);
  for (const file of probed.keys()) if (!there.has(file)) probed.delete(file);
  const todo = found.slice();
  const list = [];
  const reader = async () => {
    for (let file; (file = todo.pop()); ) {
      const st = await fs.promises.stat(file).catch(() => null);
      if (!st) continue;
      const version = `${st.size} ${st.mtimeMs}`;
      let p = probed.get(file);
      if (p?.version !== version) probed.set(file, (p = { version, song: await probe(file) }));
      const rel = path.relative(musicDir, file);
      const id = crypto.createHash('sha256').update(rel).digest('hex').slice(0, 16);
      const folder = path.dirname(rel);
      list.push({ id, ...p.song, folder: folder === '.' ? '' : folder, file });
    }
  };
  await Promise.all(Array.from({ length: 6 }, reader));
  const by = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
  list.sort((a, b) => by(a.folder, b.folder) || by(a.title, b.title) || by(a.file, b.file));
  if (list.length !== songs.size) log(`${list.length} songs in ${musicDir}`);
  songs = new Map(list.map((s) => [s.id, s]));
  reportSongs();
}

/** Reads the folder again. When it is already being read, once more after that: a song may just have been missed. */
function rescan() {
  if (scanning) return (scanNext ??= scanning.then(() => ((scanNext = null), rescan())));
  return (scanning = scan()
    .catch((e) => log(`Could not read ${musicDir}: ${e.message}`))
    .finally(() => (scanning = null)));
}

async function scanLoop() {
  for (;;) {
    await rescan();
    await sleep(RESCAN_MS);
  }
}

// ---------- the speakers ----------

const pactl = async (...args) => (await exec('pactl', args, { timeout: 5000, maxBuffer: 1e7, env: { ...process.env, LC_ALL: 'C' } })).stdout;
const pactlList = async (what) => JSON.parse(await pactl('-f', 'json', 'list', what));

/**
 * This computer's own speakers: {name, index, port, active, volume, muted}. A sound card inside the computer, with a
 * speaker port; a USB or Bluetooth headset calls itself a speaker too, but isn't on the PCI bus. Throws without them,
 * as nothing may play anywhere else.
 */
async function speakers() {
  const sinks = await pactlList('sinks').catch((e) => {
    throw new Error(e.code === 'ENOENT' ? 'pactl is missing: install pulseaudio-utils' : 'The sound system is not answering');
  });
  const speakerPort = (s) => s.ports?.find((p) => /speaker/i.test(`${p.type} ${p.name}`));
  const wanted = process.env.MUSIC_SINK;
  const sink = sinks.find((s) => (wanted ? s.name === wanted : speakerPort(s) && (s.properties?.['device.bus'] === 'pci' || s.properties?.['device.form_factor'] === 'internal')));
  if (!sink) throw new Error('The computer’s speakers are not available');
  const levels = Object.values(sink.volume ?? {}).map((v) => parseInt(v.value_percent, 10));
  return {
    name: sink.name,
    index: sink.index,
    port: speakerPort(sink)?.name ?? null,
    active: sink.active_port,
    volume: Math.min(100, Math.max(0, ...levels)),
    muted: sink.mute,
  };
}

/** Finds the speakers and makes them, not a plugged in headphone, the way out of their sound card. */
async function useSpeakers() {
  const s = await speakers();
  if (s.port && s.active !== s.port) {
    await pactl('set-sink-port', s.name, s.port);
    return speakers();
  }
  return s;
}

/** While playing: keeps the sound on the speakers (the computer may move it when something is plugged in). Always: reads the volume. */
async function checkSpeakers() {
  const playing = player;
  try {
    const s = playing ? await useSpeakers() : await speakers();
    volume = s.muted ? 0 : s.volume;
    if (playing) {
      const mine = (await pactlList('sink-inputs')).filter((i) => i.properties?.['application.process.id'] === String(playing.pid));
      for (const i of mine) if (i.sink !== s.index) await pactl('move-sink-input', String(i.index), s.name);
    }
  } catch (e) {
    if (playing && player === playing) {
      halt();
      problem = e.message;
      log(`Paused: ${e.message}`);
    } else if (!playing) volume = null;
  }
  report();
}

async function watchLoop() {
  for (;;) {
    await inTurn(checkSpeakers);
    // Sooner when something starts playing meanwhile.
    for (let t = 0; t < (player ? POLL_MS : IDLE_POLL_MS); t += POLL_MS) await sleep(POLL_MS);
  }
}

// ---------- playing ----------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function inTurn(f) {
  const done = work.then(f);
  work = done.catch(() => {});
  return done;
}

/** Seconds into the current song. */
function at() {
  if (!player) return position;
  const t = position + (performance.now() - startedAt) / 1000;
  return current.duration ? Math.min(t, current.duration) : t;
}

/** Stops the sound, remembering where it was. */
function halt() {
  if (!player) return;
  position = at();
  const p = player;
  player = null;
  p.kill('SIGKILL');
}

/** Plays `song` from `from` seconds, on the speakers. */
async function start(song, from = 0) {
  halt();
  current = song;
  position = from;
  problem = null;
  const s = await useSpeakers();
  if (s.muted) await pactl('set-sink-mute', s.name, '0');
  volume = s.volume;
  // ffmpeg decodes, pacat plays. (ffmpeg could play by itself, but cuts off the last seconds.)
  const decoder = spawn('ffmpeg', ['-nostdin', '-v', 'error', '-ss', String(from), '-i', song.file, '-map', '0:a:0', '-f', 's16le', '-ar', '48000', '-ac', '2', '-'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const p = spawn('pacat', ['--playback', '--raw', '--format=s16le', '--rate=48000', '--channels=2', '--latency-msec=300', `--device=${s.name}`, '--client-name=Family music', `--stream-name=${song.title}`], {
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  let said = '';
  const failed = [];
  for (const [child, name] of [[decoder, 'ffmpeg'], [p, 'pacat']]) {
    child.stderr.on('data', (d) => (said = (said + d).slice(-500)));
    child.once('error', (e) => {
      failed.push(e.code === 'ENOENT' ? `${name} is missing on this computer` : e.message);
      p.stdin?.end();
    });
  }
  p.stdin.on('error', () => {}); // stopped before the end of the song
  decoder.stdout.on('error', () => {});
  decoder.stdout.pipe(p.stdin);
  player = p;
  startedAt = performance.now();
  p.once('close', (code) => {
    // Still decoding: the sound stopped first, so that isn't the song's fault.
    const broken = decoder.exitCode;
    decoder.kill('SIGKILL');
    void inTurn(() => ended(p, failed[0] ?? (code || broken ? said.trim() || 'It stopped' : null), failed.length > 0));
  });
}

/** The song finished by itself: again, on to the next song, or stop at its start, ready to be played again. */
async function ended(p, error, fatal = false) {
  if (player !== p) return; // we stopped it
  const title = current.title;
  player = null;
  position = 0;
  if (error) log(`${title}: ${error}`);
  failures = error ? failures + 1 : 0;
  if (fatal || failures >= 3 || (error && (repeat || !autoplay))) {
    problem = fatal ? error : `Could not play ${title}`;
    failures = 0;
  } else {
    const next = repeat ? current : autoplay ? following() : null;
    if (next) await start(next).catch((e) => (problem = e.message));
    if (error && !problem) problem = `Skipped ${title}: it could not be played`;
  }
  report(true);
}

/** The next song of the queue that still exists. */
function following() {
  const id = queue.slice(queue.indexOf(current.id) + 1).find((id) => songs.has(id));
  return id ? songs.get(id) : null;
}

const between = (v, min, max) => typeof v === 'number' && v >= min && v <= max;

async function act(msg) {
  if (msg.action === 'play') {
    const song = songs.get(msg.song);
    if (!song) throw new Error('That song is not on this computer any more');
    const ids = Array.isArray(msg.queue) ? [...new Set(msg.queue)].filter((id) => songs.has(id)).slice(0, MAX_SONGS) : [];
    queue = ids.includes(song.id) ? ids : [song.id];
    failures = 0;
    await start(song);
    return log(`Playing ${song.title}`);
  }
  if (msg.action === 'volume') {
    if (!Number.isInteger(msg.volume) || !between(msg.volume, 0, 100)) throw new Error('Not a volume');
    const s = await speakers();
    await pactl('set-sink-volume', s.name, `${msg.volume}%`);
    if (s.muted && msg.volume) await pactl('set-sink-mute', s.name, '0');
    volume = msg.volume;
    return;
  }
  if (msg.action === 'autoplay' || msg.action === 'repeat') {
    if (typeof msg.on !== 'boolean') throw new Error('Not on or off');
    if (msg.action === 'autoplay') autoplay = msg.on;
    else repeat = msg.on;
    return saveSettings({ [`MUSIC_${msg.action.toUpperCase()}`]: msg.on ? 'on' : 'off' });
  }
  if (!current) throw new Error('Nothing is playing');
  if (msg.action === 'pause') halt();
  else if (msg.action === 'resume') {
    if (!player) await start(current, position);
  } else if (msg.action === 'seek') {
    if (!between(msg.position, 0, current.duration || 1e6)) throw new Error('Not a place in this song');
    if (player) await start(current, msg.position);
    else position = msg.position;
  } else throw new Error('Not something this computer does');
}

async function command(msg) {
  // Not in turn: reading many new songs takes a while, and the music shouldn't wait for it.
  if (msg.action === 'refresh') await rescan();
  return inTurn(async () => {
    let error;
    try {
      if (msg.action !== 'refresh') await act(msg);
    } catch (e) {
      error = e.message;
      log(`${msg.action}: ${error}`);
    }
    const s = described();
    reportedState = JSON.stringify({ ...s, position: s.playing ? 0 : s.position });
    send({ type: 'done', cmdId: msg.cmdId, ...(error && { error }), state: s });
  });
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

function stop() {
  halt();
  socket?.close(1000);
  process.exit(0);
}

// ---------- setup from the page (http://127.0.0.1:PORT) ----------
//
//   GET  /        → {app: 'family-music', version, site, hostname, state, player, songs}
//   POST /setup   {token} → the same, once the site accepted or refused the token (at most 10 s)

function useToken(t) {
  token = t;
  saveSettings({ MUSIC_TOKEN: t });
  clearTimeout(retryTimer);
  const old = socket;
  socket = null;
  try {
    old?.close(1000);
  } catch {}
  retry = 0;
  setState('connecting', null);
  connectSite();
}

const status = () => ({ app: 'family-music', version: 1, site, hostname: os.hostname(), state, player: known, songs: songs.size });

async function handle(req, res) {
  // Only requests addressed to this computer (a web page can't use a DNS name that points here).
  if (!/^(127\.0\.0\.1|localhost):\d+$/.test(req.headers.host ?? '')) return reply(res, 403, { error: 'Not allowed' });
  // Browsers always send Origin on these requests; anything else (another website, a local program) is refused.
  const origin = req.headers.origin;
  if (!origin || !ORIGINS.has(origin)) return reply(res, 403, { error: 'Not allowed' });
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    // Chrome asks before a public site may reach this computer (Private Network Access).
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    res.setHeader('Access-Control-Max-Age', '600');
    return reply(res, 204);
  }
  const url = new URL(req.url ?? '/', 'http://x');
  if (req.method === 'GET' && url.pathname === '/') return reply(res, 200, status());
  if (req.method !== 'POST' || url.pathname !== '/setup') return reply(res, 404, { error: 'Not found' });
  // JSON only: a plain form post from another page can't send it (and the preflight above checks the origin).
  if (!String(req.headers['content-type']).startsWith('application/json')) return reply(res, 415, { error: 'JSON only' });
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    return reply(res, 400, { error: 'Bad JSON' });
  }
  if (typeof body?.token !== 'string' || !TOKEN.test(body.token)) return reply(res, 400, { error: 'Bad token' });
  log('Got a new token from the Family page.');
  const settled = new Promise((r) => {
    waiters.push(r);
    setTimeout(r, 10_000);
  });
  useToken(body.token);
  await settled;
  return reply(res, 200, status());
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 10_000) req.destroy(new Error('Too large'));
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function reply(res, code, json) {
  if (json === undefined) return res.writeHead(code).end();
  res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(json));
}

// ---------- settings ----------

async function askSite() {
  if (!process.stdin.isTTY) fail(`Set SITE=https://your-family-site in ${envFile} (see the top of laptop-music/agent.mjs).`);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  while (!SITE.test(site)) {
    site = (await rl.question('The family site’s address (like https://family.example.com): ')).trim().replace(/\/+$/, '');
  }
  rl.close();
  saveSettings({ SITE: site });
}

/** Sets lines of the settings file, keeping the rest; only this user can read it. Values are quoted when needed. */
function saveSettings(values) {
  let text = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : '';
  for (const key of Object.keys(values)) text = text.replace(new RegExp(`^${key}=.*(\\r?\\n|$)`, 'gm'), '');
  if (text && !text.endsWith('\n')) text += '\n';
  for (const [key, value] of Object.entries(values)) text += `${key}=${quote(value)}\n`;
  fs.writeFileSync(envFile, text, { mode: 0o600 });
  fs.chmodSync(envFile, 0o600);
}

/** A value as Node's .env reader (process.loadEnvFile) reads it back unchanged: quotes are taken literally inside other quotes. */
function quote(v) {
  if (/^[\w@.,:/+-]*$/.test(v)) return v;
  const q = ["'", '"', '`'].find((c) => !v.includes(c));
  if (!q || /[\r\n]/.test(v)) throw new Error('A setting cannot contain all three kinds of quotes or a line break');
  return `${q}${v}${q}`;
}

/** Starts the helper at login: a systemd user service. */
function install() {
  const script = fileURLToPath(import.meta.url);
  const next = `Next: open ${site}/f/ on this computer and choose “Connect this computer”.`;
  const unitDir = path.join(os.homedir(), '.config', 'systemd', 'user');
  fs.mkdirSync(unitDir, { recursive: true });
  fs.writeFileSync(
    path.join(unitDir, 'family-music.service'),
    `[Unit]
Description=Family apps: music helper
After=network-online.target

[Service]
ExecStart="${process.execPath}" "${script}"
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
`,
  );
  execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'inherit' });
  execFileSync('systemctl', ['--user', 'enable', '--now', 'family-music.service'], { stdio: 'inherit' });
  console.log('Installed: it runs now and starts at login. Log: journalctl --user -u family-music -f');
  console.log('To remove: systemctl --user disable --now family-music');
  console.log(next);
}

function log(s) {
  console.log(`${new Date().toLocaleTimeString()} ${s}`);
}
