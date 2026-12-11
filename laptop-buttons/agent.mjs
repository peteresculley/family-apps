// Runs scripts on this computer when someone presses a button in the Buttons app (/b/ on the family site).
//
// Install it once as a service that starts at login, from the repo root:  npm run buttons -- --install
// (or run it in a terminal: npm run buttons). Then open the Buttons app on this computer, Computers →
// "Set up this computer": the page makes this computer's token and hands it to the helper over
// http://127.0.0.1:47811, which only answers the family site's own pages. No token to copy around.
//
// It connects out to the site with that token and tells it which scripts are in the folder (~/family-app-buttons unless
// BUTTONS_DIR says otherwise). A press sends only a script's name. A script runs only if it is in that folder right
// now, with no arguments, its working folder set to the folder, and is stopped after 5 minutes. The last lines it
// printed go back to the app. So the site can never make this computer run anything you didn't put in the folder.
//
// Settings, in laptop-buttons/.env:
//   SITE=https://your-family-site       asked for on the first run (else mobile/.env's SERVER_URL). Only this site's
//                                        pages may set the token, so a web page can't point the helper elsewhere.
//   BUTTONS_TOKEN=pmb_…                  this computer's token, written by "Set up this computer"
//   BUTTONS_DIR=/some/other/folder       optional, instead of ~/family-app-buttons
//
// Scripts: .sh (bash), .py (python), .js/.mjs (node), .ps1 (PowerShell), .bat/.cmd (Windows), and on Linux and
// macOS any other file marked executable. Names may use letters, digits, spaces and . , ( ) + - _ only.
// Works on Linux, Windows and macOS with Node 22; nothing else to install.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
/** BUTTONS_ENV and BUTTONS_PORT are for the server's tests. */
const envFile = process.env.BUTTONS_ENV || path.join(here, '.env');
/** Must match HELPER in web/buttons/src/helper.ts. */
const PORT = Number(process.env.BUTTONS_PORT) || 47811;
const TIMEOUT_MS = 5 * 60_000;
const MAX_OUTPUT = 4000;
const NAME = /^[\p{L}\p{N}_][\p{L}\p{N}_ .,()+-]{0,199}$/u;
const TOKEN = /^pmb_[\w-]{20,200}$/;
const SITE = /^https?:\/\/[^/]+$/;
const win = process.platform === 'win32';

/** How each kind of script is run: the program and its arguments before the script's path. */
const RUNNERS = {
  '.sh': ['bash'],
  '.py': [win ? 'python' : 'python3'],
  '.js': [process.execPath],
  '.mjs': [process.execPath],
  '.cjs': [process.execPath],
  '.ps1': [win ? 'powershell.exe' : 'pwsh', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'],
  ...(win ? { '.bat': ['cmd.exe', '/d', '/c'], '.cmd': ['cmd.exe', '/d', '/c'] } : {}),
};

for (const env of [envFile, path.join(repo, 'mobile', '.env')]) {
  if (fs.existsSync(env)) process.loadEnvFile(env);
}

let site = (process.env.SITE || process.env.SERVER_URL || '').replace(/\/+$/, '');
if (!SITE.test(site)) await askSite();
if (process.argv.includes('--install')) {
  saveSetting('SITE', site);
  install();
  process.exit(0);
}
let token = TOKEN.test(process.env.BUTTONS_TOKEN || '') ? process.env.BUTTONS_TOKEN : '';
const dir = path.resolve(process.env.BUTTONS_DIR || path.join(os.homedir(), 'family-app-buttons'));
fs.mkdirSync(dir, { recursive: true });
/** The family site, plus `npm start` and the Buttons dev server. */
const ORIGINS = new Set([site, 'http://localhost:3000', 'http://localhost:5177']);
const setupHint = `Open ${site}/b/computers on this computer and tap “Set up this computer”.`;

/** Scripts running now, by run id. */
const running = new Map();
let socket = null;
let sent = '';
let retry = 0;
let retryTimer;
/** waiting (no token), connecting, connected, rejected (the site refused the token). */
let state = 'waiting';
/** This computer as the site knows it, once connected. */
let machine = null;
/** Calls waiting for the outcome of a new token. */
let waiters = [];

const local = http.createServer((req, res) => void handle(req, res));
local.on('error', (e) =>
  fail(e.code === 'EADDRINUSE' ? `Port ${PORT} is taken: the helper is probably already running (as a service?).` : e.message),
);
local.listen(PORT, '127.0.0.1', () => {
  if (token) connect();
  else log(`Waiting to be set up. ${setupHint}`);
});
watchFolder();
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

function setState(s, m = machine) {
  state = s;
  machine = m;
  if (s === 'connected' || s === 'rejected') {
    for (const w of waiters) w();
    waiters = [];
  }
}

// ---------- the connection ----------

function connect() {
  const url = `${site.replace(/^http/, 'ws')}/api/buttons/agent`;
  const ws = new WebSocket(url);
  socket = ws;
  if (state !== 'connected') setState('connecting');
  let heard = Date.now();
  // The server answers each ping; silence means the connection died quietly (sleep, a network change).
  const heartbeat = setInterval(() => {
    if (socket !== ws) return clearInterval(heartbeat); // replaced by a new token
    if (Date.now() - heard > 75_000) return lost(4000, 'no answer');
    send({ type: 'ping' });
  }, 30_000);
  ws.onopen = () => {
    sent = JSON.stringify(listScripts());
    ws.send(JSON.stringify({ type: 'hello', token, scripts: JSON.parse(sent), version: 1 }));
  };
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
      log(`Connected to ${site} as “${msg.name}”. Scripts in ${dir}: ${JSON.parse(sent).join(', ') || 'none yet'}`);
    } else if (msg.type === 'run' && Number.isInteger(msg.runId) && typeof msg.script === 'string') {
      run(msg.runId, msg.script);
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
      // As a service, exiting would only restart it and take the connection back, over and over.
      log('Another computer connected with this token; trying again in 10 minutes.');
      wait = 10 * 60_000;
    } else if (state === 'connected') {
      setState('connecting');
    }
    if (code !== 4401 && retry === 1) {
      log(`Not connected (${code}${reason ? ` ${reason}` : ''}); retrying…`);
    }
    retryTimer = setTimeout(connect, wait);
  }
}

function send(msg) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(msg));
}

// ---------- the folder ----------

function runner(name) {
  const r = RUNNERS[path.extname(name).toLowerCase()];
  if (r) return r;
  if (win) return null;
  try {
    fs.accessSync(path.join(dir, name), fs.constants.X_OK);
    return [];
  } catch {
    return null;
  }
}

/** The scripts in the folder now: regular files (or links to them) with a name and kind we run. */
function listScripts() {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {}
  return names
    .filter((n) => NAME.test(n) && runner(n) && fs.statSync(path.join(dir, n), { throwIfNoEntry: false })?.isFile())
    .sort((a, b) => a.localeCompare(b));
}

function watchFolder() {
  const check = () => {
    const now = JSON.stringify(listScripts());
    if (now !== sent && socket?.readyState === WebSocket.OPEN) {
      sent = now;
      send({ type: 'scripts', scripts: JSON.parse(now) });
      log(`Scripts now: ${JSON.parse(now).join(', ') || 'none'}`);
    }
  };
  let t;
  try {
    fs.watch(dir, () => {
      clearTimeout(t);
      t = setTimeout(check, 500);
    });
  } catch {}
  setInterval(check, 60_000); // in case watching misses something (network drives)
}

// ---------- running ----------

function run(runId, name) {
  const done = (exitCode, output, timedOut = false) => send({ type: 'done', runId, exitCode, output: output.slice(-MAX_OUTPUT), timedOut });
  // Checked against the folder as it is now, not as it was reported.
  if (!listScripts().includes(name)) return done(null, `${name} is not in ${dir}.`);
  const file = path.join(dir, name);
  const [cmd, ...args] = [...runner(name), file];
  log(`Running ${name}`);
  let output = '';
  const keep = (d) => (output = (output + d).slice(-2 * MAX_OUTPUT));
  let child;
  try {
    child = spawn(cmd, args, { cwd: dir, env: process.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], detached: !win });
  } catch (e) {
    return done(null, `Could not start ${name}: ${e.message}`);
  }
  running.set(runId, child);
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    kill(child);
  }, TIMEOUT_MS);
  child.on('error', (e) => keep(`\nCould not start ${name}: ${e.message}`));
  child.on('close', (code, signal) => {
    clearTimeout(timer);
    running.delete(runId);
    if (timedOut) keep(`\nStopped after ${TIMEOUT_MS / 60_000} minutes.`);
    else if (signal) keep(`\nStopped by ${signal}.`);
    log(`${name} finished: ${timedOut ? 'timed out' : code ?? signal}`);
    done(code, output.trim(), timedOut);
  });
}

/** Stops a script and anything it started. */
function kill(child) {
  if (win) {
    try {
      execFileSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
    } catch {}
    return;
  }
  try {
    process.kill(-child.pid, 'SIGTERM');
    setTimeout(() => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {}
    }, 5000).unref();
  } catch {}
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

function stop() {
  for (const child of running.values()) kill(child);
  socket?.close(1000);
  process.exit(0);
}

// ---------- setup from the page (http://127.0.0.1:PORT) ----------
//
//   GET  /        → {app: 'family-buttons', version, site, hostname, state, machine, scripts}
//   POST /setup   {token} → the same, once the site accepted or refused the token (at most 10 s)

/** Uses a new token from now on (and after restarts): reconnects with it. */
function useToken(t) {
  token = t;
  saveSetting('BUTTONS_TOKEN', t);
  clearTimeout(retryTimer);
  const old = socket;
  socket = null;
  try {
    old?.close(1000);
  } catch {}
  retry = 0;
  setState('connecting', null);
  connect();
}

const status = () => ({
  app: 'family-buttons',
  version: 1,
  site,
  hostname: os.hostname(),
  state,
  machine,
  scripts: listScripts().length,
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
  if (req.method === 'POST' && url.pathname === '/setup') {
    // JSON only: a plain form post from another page can't send it (and the preflight above checks the origin).
    if (!String(req.headers['content-type']).startsWith('application/json')) return reply(res, 415, { error: 'JSON only' });
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return reply(res, 400, { error: 'Bad JSON' });
    }
    if (typeof body?.token !== 'string' || !TOKEN.test(body.token)) return reply(res, 400, { error: 'Bad token' });
    log('Got a new token from the Buttons page.');
    const settled = new Promise((r) => {
      waiters.push(r);
      setTimeout(r, 10_000);
    });
    useToken(body.token);
    await settled;
    return reply(res, 200, status());
  }
  reply(res, 404, { error: 'Not found' });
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
  if (!process.stdin.isTTY) fail(`Set SITE=https://your-family-site in ${envFile} (see the top of laptop-buttons/agent.mjs).`);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  while (!SITE.test(site)) {
    site = (await rl.question('The family site’s address (like https://family.example.com): ')).trim().replace(/\/+$/, '');
  }
  rl.close();
  saveSetting('SITE', site);
}

/** Sets one line of the settings file, keeping the rest; only this user can read it. */
function saveSetting(key, value) {
  let text = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : '';
  text = text.replace(new RegExp(`^${key}=.*(\\r?\\n|$)`, 'gm'), '');
  if (text && !text.endsWith('\n')) text += '\n';
  fs.writeFileSync(envFile, `${text}${key}=${value}\n`, { mode: 0o600 });
  if (!win) fs.chmodSync(envFile, 0o600);
}

/** Starts the helper at login: a systemd user service on Linux, a hidden Startup item on Windows. */
function install() {
  const script = fileURLToPath(import.meta.url);
  if (process.platform === 'linux') {
    const unitDir = path.join(os.homedir(), '.config', 'systemd', 'user');
    fs.mkdirSync(unitDir, { recursive: true });
    fs.writeFileSync(
      path.join(unitDir, 'family-buttons.service'),
      `[Unit]
Description=Family apps: Buttons helper
After=network-online.target graphical-session.target

[Service]
ExecStart="${process.execPath}" "${script}"
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
`,
    );
    execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'inherit' });
    execFileSync('systemctl', ['--user', 'enable', '--now', 'family-buttons.service'], { stdio: 'inherit' });
    console.log('Installed: it runs now and starts at login. Log: journalctl --user -u family-buttons -f');
    console.log('To remove: systemctl --user disable --now family-buttons');
    console.log(`Next: open ${site}/b/computers on this computer and tap “Set up this computer”.`);
  } else if (win) {
    const startup = path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
    const vbs = path.join(startup, 'family-buttons.vbs');
    const q = (s) => `""${s}""`;
    fs.writeFileSync(vbs, `CreateObject("WScript.Shell").Run "${q(process.execPath)} ${q(script)}", 0, False\r\n`);
    execFileSync('wscript.exe', [vbs]);
    console.log(`Installed: it now starts (hidden) at login, and is running. To remove, delete ${vbs}`);
    console.log(`Next: open ${site}/b/computers on this computer and tap “Set up this computer”.`);
  } else {
    console.log('Starting at login is set up for Linux and Windows only; on a Mac, add `npm run buttons` as a login item.');
  }
}

function log(s) {
  console.log(`${new Date().toLocaleTimeString()} ${s}`);
}
