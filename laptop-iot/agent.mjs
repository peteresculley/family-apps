// Watches and controls the home's smart devices (today Tapo bulbs) for the Family app (/f/devices on the family site).
// The site can't reach the home network; this helper, on a computer at home, can. Every person can then use the devices.
//
// Install it once as a service that starts at login, from the repo root:  npm run iot -- --install
// (or run it in a terminal: npm run iot). Then open the Family app on this computer, Devices → "Connect this
// computer": the page makes a token and hands it to the helper over http://127.0.0.1:47812, which only answers the
// family site's own pages, and you enter the Tapo account and the bulbs' addresses there. They stay on this computer.
//
// It connects out to the site with the token and reads each bulb every 30 s, and tells the site whenever something
// changed (on/off, brightness, colour, or that it stopped answering): that is the light's history. The site can only
// ask it to set one of these bulbs on/off, its brightness or colour; it checks both again. Nothing else.
//
// Settings, in laptop-iot/.env (only this user can read it):
//   SITE=https://your-family-site       asked for on the first run (else mobile/.env's SERVER_URL). Only this site's
//                                        pages may set the token, so a web page can't point the helper elsewhere.
//   IOT_TOKEN=pmi_…                      this computer's token, written by "Connect this computer"
//   TAPO_EMAIL=… TAPO_PASSWORD=…         the Tapo app's account
//   TAPO_LIGHTS=192.168.0.50,192.168.0.51   the bulbs' addresses (Tapo app → the bulb → ⚙ → Device info; best fixed in
//                                        the router)
// The page writes the last three. On the first run, a Buttons tapo.json (~/family-app-buttons) is taken over.
// Works on Linux, Windows and macOS with Node 22; nothing else to install.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { connect as tapoConnect, lightState, nickname } from './tapo.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
/** IOT_ENV, IOT_PORT and IOT_POLL_MS are for the server's tests. */
const envFile = process.env.IOT_ENV || path.join(here, '.env');
/** Must match HELPER in web/family/src/helper.ts. */
const PORT = Number(process.env.IOT_PORT) || 47812;
const POLL_MS = Number(process.env.IOT_POLL_MS) || 30_000;
/** A bulb counts as not answering after this many missed readings in a row (one can be a Wi-Fi hiccup). */
const MISSES = 2;
const MAX_LIGHTS = 20;
const TOKEN = /^pmi_[\w-]{20,200}$/;
const SITE = /^https?:\/\/[^/]+$/;
/** A bulb's address: an IPv4 address or a host name, with an optional port. */
const HOST = /^[a-z0-9]([a-z0-9.-]{0,250}[a-z0-9])?(:\d{1,5})?$/i;
const win = process.platform === 'win32';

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
let token = TOKEN.test(process.env.IOT_TOKEN || '') ? process.env.IOT_TOKEN : '';
let tapo = { email: process.env.TAPO_EMAIL || '', password: process.env.TAPO_PASSWORD || '' };
let hosts = parseHosts(process.env.TAPO_LIGHTS || '') ?? [];
if (!tapo.email && !hosts.length) takeOverButtonsSettings();
/** The family site, plus `npm run dev:server` and the Family dev server. */
const ORIGINS = new Set([site, 'http://localhost:8787', 'http://localhost:5178']);
const setupHint = `Open ${site}/f/devices on this computer and tap “Connect this computer”.`;

/**
 * The bulbs, by address: their login (send), what they are (key, name, model, once read), their latest state, and how
 * many readings in a row they missed.
 */
const lights = new Map();
let socket = null;
let retry = 0;
let retryTimer;
/** What the site was last told, so only changes are sent. */
let reported = '';
/** waiting (no token), connecting, connected, rejected (the site refused the token). */
let state = 'waiting';
/** This computer as the site knows it, once connected. */
let hub = null;
let waiters = [];
/** A round of readings is under way. */
let polling = false;

const local = http.createServer((req, res) => void handle(req, res));
local.on('error', (e) =>
  fail(e.code === 'EADDRINUSE' ? `Port ${PORT} is taken: the helper is probably already running (as a service?).` : e.message),
);
local.listen(PORT, '127.0.0.1', () => {
  if (token) connectSite();
  else log(`Waiting to be set up. ${setupHint}`);
});
useHosts(hosts);
const poller = setInterval(() => void pollAll(), POLL_MS);
void pollAll();
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

function setState(s, h = hub) {
  state = s;
  hub = h;
  if (s === 'connected' || s === 'rejected') {
    for (const w of waiters) w();
    waiters = [];
  }
}

// ---------- the site ----------

function connectSite() {
  const ws = new WebSocket(`${site.replace(/^http/, 'ws')}/api/devices/agent`);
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
      log(`Connected to ${site} as “${msg.name}”. Bulbs: ${hosts.join(', ') || 'none yet'}`);
      reported = '';
      report();
    } else if (msg.type === 'set' && Number.isInteger(msg.cmdId)) {
      void set(msg.cmdId, msg.key, msg.state);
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

/** A bulb as the site wants it, or null before it was ever read (its key isn't known yet). */
function described(l) {
  if (!l.key) return null;
  return { key: l.key, kind: 'light', name: l.name, model: l.model, reachable: l.misses < MISSES && !!l.state, state: l.state };
}

/** Tells the site about the bulbs, if anything changed since last time. */
function report() {
  if (state !== 'connected') return;
  const devices = [...lights.values()].map(described).filter(Boolean);
  const now = JSON.stringify(devices);
  if (now === reported) return;
  reported = now;
  send({ type: 'devices', devices });
}

// ---------- the bulbs ----------

function parseHosts(v) {
  const list = (Array.isArray(v) ? v : String(v).split(/[\s,]+/)).map((h) => String(h).trim()).filter(Boolean);
  if (list.length > MAX_LIGHTS || !list.every((h) => HOST.test(h))) return null;
  return [...new Set(list)];
}

/** Watches these bulbs from now on (keeping what is known about ones already watched). */
function useHosts(list) {
  hosts = list;
  for (const h of lights.keys()) if (!list.includes(h)) lights.delete(h);
  for (const h of list) if (!lights.has(h)) lights.set(h, { host: h, send: null, key: null, name: '', model: '', state: null, misses: 0, error: null });
}

/** Sends one request to a bulb, logging in first (again) when needed. */
async function ask(l, method, params) {
  if (!tapo.email || !tapo.password) throw new Error('No Tapo account set up');
  if (!l.send) l.send = await tapoConnect({ host: l.host, ...tapo });
  try {
    return await l.send(method, params);
  } catch (e) {
    // The login runs out after a while: once more with a new one.
    l.send = await tapoConnect({ host: l.host, ...tapo });
    return await l.send(method, params);
  }
}

/** Reads a bulb; true when it answered. */
async function read(l) {
  try {
    const info = await ask(l, 'get_device_info');
    if (l.misses >= MISSES) log(`${l.host} answers again.`);
    Object.assign(l, { key: info.device_id || l.host, name: nickname(info), model: info.model || '', state: lightState(info), misses: 0, error: null });
    return true;
  } catch (e) {
    l.send = null;
    l.misses++;
    if (l.misses === MISSES) log(`${l.host} is not answering: ${e.cause?.message ?? e.message}`);
    l.error = e.cause?.message ?? e.message;
    return false;
  }
}

async function pollAll() {
  if (polling) return;
  polling = true;
  try {
    await Promise.all([...lights.values()].map(read));
  } finally {
    polling = false;
  }
  report();
}

const int = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;

/** The bulb's own settings for a change from the site; null if it isn't one we accept. */
function toTapo(change) {
  if (!change || typeof change !== 'object') return null;
  const allowed = ['on', 'brightness', 'hue', 'saturation', 'colorTemp'];
  if (Object.keys(change).some((k) => !allowed.includes(k)) || !Object.keys(change).length) return null;
  const p = {};
  if (change.on !== undefined) {
    if (typeof change.on !== 'boolean') return null;
    p.device_on = change.on;
  }
  if (change.brightness !== undefined) {
    if (!int(change.brightness, 1, 100)) return null;
    p.brightness = change.brightness;
  }
  if (change.hue !== undefined || change.saturation !== undefined) {
    if (!int(change.hue, 0, 360) || !int(change.saturation, 0, 100) || change.colorTemp !== undefined) return null;
    // color_temp 0 switches the bulb from white to colour.
    Object.assign(p, { hue: change.hue, saturation: change.saturation, color_temp: 0 });
  }
  if (change.colorTemp !== undefined) {
    if (!int(change.colorTemp, 2500, 6500)) return null;
    p.color_temp = change.colorTemp;
  }
  return p;
}

async function set(cmdId, key, change) {
  const l = [...lights.values()].find((x) => x.key && x.key === key);
  const params = toTapo(change);
  if (!l) return send({ type: 'done', cmdId, error: 'This computer does not watch that light' });
  if (!params) return send({ type: 'done', cmdId, error: 'Not a change this computer makes' });
  try {
    await ask(l, 'set_device_info', params);
    log(`${l.name || l.host}: set ${JSON.stringify(change)}`);
  } catch (e) {
    l.send = null;
    return send({ type: 'done', cmdId, error: `${l.name || l.host} did not answer` });
  }
  await read(l);
  const device = described(l);
  // Answered with its new state, so the site knows who changed it; the next report then has nothing new.
  send({ type: 'done', cmdId, ...(device && { device }) });
  report();
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

function stop() {
  clearInterval(poller);
  socket?.close(1000);
  process.exit(0);
}

// ---------- setup from the page (http://127.0.0.1:PORT) ----------
//
//   GET  /        → {app: 'family-iot', version, site, hostname, state, hub, tapoEmail, lights: [{host, name, answering, error}]}
//   POST /setup   {token} → the same, once the site accepted or refused the token (at most 10 s)
//   POST /tapo    {email, password?, lights: [host, …]} → the same, after reading the bulbs once (password: kept if left out)

function useToken(t) {
  token = t;
  saveSettings({ IOT_TOKEN: t });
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

const status = () => ({
  app: 'family-iot',
  version: 1,
  site,
  hostname: os.hostname(),
  state,
  hub,
  tapoEmail: tapo.email,
  hasPassword: !!tapo.password,
  lights: [...lights.values()].map((l) => ({ host: l.host, name: l.name || null, answering: !!l.state && l.misses === 0, error: l.error })),
});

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
  if (req.method !== 'POST' || !['/setup', '/tapo'].includes(url.pathname)) return reply(res, 404, { error: 'Not found' });
  // JSON only: a plain form post from another page can't send it (and the preflight above checks the origin).
  if (!String(req.headers['content-type']).startsWith('application/json')) return reply(res, 415, { error: 'JSON only' });
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    return reply(res, 400, { error: 'Bad JSON' });
  }
  if (url.pathname === '/setup') {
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
  // /tapo
  const email = typeof body?.email === 'string' ? body.email.trim() : '';
  const password = typeof body?.password === 'string' && body.password ? body.password : tapo.password;
  const list = parseHosts(body?.lights ?? []);
  if (!email || email.length > 200 || !password || password.length > 200) return reply(res, 400, { error: 'The Tapo email and password are needed' });
  if (!list) return reply(res, 400, { error: `Bulb addresses look like 192.168.0.50 (at most ${MAX_LIGHTS})` });
  tapo = { email, password };
  for (const l of lights.values()) l.send = null;
  useHosts(list);
  saveSettings({ TAPO_EMAIL: email, TAPO_PASSWORD: password, TAPO_LIGHTS: list.join(',') });
  log(`Tapo settings changed. Bulbs: ${list.join(', ') || 'none'}`);
  await pollAll();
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
  if (!process.stdin.isTTY) fail(`Set SITE=https://your-family-site in ${envFile} (see the top of laptop-iot/agent.mjs).`);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  while (!SITE.test(site)) {
    site = (await rl.question('The family site’s address (like https://family.example.com): ')).trim().replace(/\/+$/, '');
  }
  rl.close();
  saveSettings({ SITE: site });
}

/** The Tapo settings of the Buttons app's old tapo-light.mjs script, if there are some. */
function takeOverButtonsSettings() {
  const file = path.join(process.env.BUTTONS_DIR || path.join(os.homedir(), 'family-app-buttons'), 'tapo.json');
  if (process.env.IOT_ENV || !fs.existsSync(file)) return;
  try {
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    const list = parseHosts(cfg.host ? [cfg.host] : []);
    if (!cfg.email || !cfg.password || !list) return;
    tapo = { email: cfg.email, password: cfg.password };
    hosts = list;
    saveSettings({ TAPO_EMAIL: cfg.email, TAPO_PASSWORD: cfg.password, TAPO_LIGHTS: list.join(',') });
    log(`Took over the Tapo settings from ${file}.`);
  } catch {}
}

/** Sets lines of the settings file, keeping the rest; only this user can read it. Values are quoted when needed. */
function saveSettings(values) {
  let text = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : '';
  for (const key of Object.keys(values)) text = text.replace(new RegExp(`^${key}=.*(\\r?\\n|$)`, 'gm'), '');
  if (text && !text.endsWith('\n')) text += '\n';
  for (const [key, value] of Object.entries(values)) text += `${key}=${quote(value)}\n`;
  fs.writeFileSync(envFile, text, { mode: 0o600 });
  if (!win) fs.chmodSync(envFile, 0o600);
}

/** A value as Node's .env reader (process.loadEnvFile) reads it back unchanged: quotes are taken literally inside other quotes. */
function quote(v) {
  if (/^[\w@.,:/+-]*$/.test(v)) return v;
  const q = ["'", '"', '`'].find((c) => !v.includes(c));
  if (!q || /[\r\n]/.test(v)) throw new Error('A setting cannot contain all three kinds of quotes or a line break');
  return `${q}${v}${q}`;
}

/** Starts the helper at login: a systemd user service on Linux, a hidden Startup item on Windows. */
function install() {
  const script = fileURLToPath(import.meta.url);
  const next = `Next: open ${site}/f/devices on this computer and tap “Connect this computer”.`;
  if (process.platform === 'linux') {
    const unitDir = path.join(os.homedir(), '.config', 'systemd', 'user');
    fs.mkdirSync(unitDir, { recursive: true });
    fs.writeFileSync(
      path.join(unitDir, 'family-iot.service'),
      `[Unit]
Description=Family apps: home devices helper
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
    execFileSync('systemctl', ['--user', 'enable', '--now', 'family-iot.service'], { stdio: 'inherit' });
    console.log('Installed: it runs now and starts at login. Log: journalctl --user -u family-iot -f');
    console.log('To remove: systemctl --user disable --now family-iot');
    console.log(next);
  } else if (win) {
    const startup = path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
    const vbs = path.join(startup, 'family-iot.vbs');
    const q = (s) => `""${s}""`;
    fs.writeFileSync(vbs, `CreateObject("WScript.Shell").Run "${q(process.execPath)} ${q(script)}", 0, False\r\n`);
    execFileSync('wscript.exe', [vbs]);
    console.log(`Installed: it now starts (hidden) at login, and is running. To remove, delete ${vbs}`);
    console.log(next);
  } else {
    console.log('Starting at login is set up for Linux and Windows only; on a Mac, add `npm run iot` as a login item.');
  }
}

function log(s) {
  console.log(`${new Date().toLocaleTimeString()} ${s}`);
}
