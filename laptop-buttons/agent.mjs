// Runs scripts on this computer when someone presses a button in the Buttons app (/b/ on the family site).
// Start it from the repo root with `npm run buttons`; `npm run buttons -- --install` makes it start at login.
//
// It connects out to the site (nothing on this computer listens for connections) with this computer's token, made
// in the app under Computers, and tells the site which scripts are in the folder (~/buttons unless BUTTONS_DIR says
// otherwise). A press sends only a script's name. A script runs only if it is in that folder right now, with no
// arguments, its working folder set to the folder, and is stopped after 5 minutes. The last lines it printed go
// back to the app. So the site can never make this computer run anything you didn't put in the folder.
//
// Settings, in laptop-buttons/.env (asked for and written on the first run):
//   SITE=https://your-family-site       (else mobile/.env's SERVER_URL)
//   BUTTONS_TOKEN=pmb_…                  this computer's token
//   BUTTONS_DIR=/home/you/buttons        optional
//
// Scripts: .sh (bash), .py (python), .js/.mjs (node), .ps1 (PowerShell), .bat/.cmd (Windows), and on Linux and
// macOS any other file marked executable. Names may use letters, digits, spaces and . , ( ) + - _ only.
// Works on Linux, Windows and macOS with Node 22; nothing else to install.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
const envFile = path.join(here, '.env');
const TIMEOUT_MS = 5 * 60_000;
const MAX_OUTPUT = 4000;
const NAME = /^[\p{L}\p{N}_][\p{L}\p{N}_ .,()+-]{0,199}$/u;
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
let token = process.env.BUTTONS_TOKEN || '';
if (!/^https?:\/\/[^/]+$/.test(site) || !token.startsWith('pmb_')) await setup();
if (process.argv.includes('--install')) {
  install();
  process.exit(0);
}
const dir = path.resolve(process.env.BUTTONS_DIR || path.join(os.homedir(), 'buttons'));
fs.mkdirSync(dir, { recursive: true });

/** Scripts running now, by run id. */
const running = new Map();
let socket = null;
let sent = '';
let retry = 0;

connect();
watchFolder();
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

// ---------- the connection ----------

function connect() {
  const url = `${site.replace(/^http/, 'ws')}/api/buttons/agent`;
  const ws = new WebSocket(url);
  socket = ws;
  let heard = Date.now();
  // The server answers each ping; silence means the connection died quietly (sleep, a network change).
  const heartbeat = setInterval(() => {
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
      log('The site did not accept this computer’s token (new token made, or the computer removed in the app?).');
      log(`Put the new one in ${envFile} as BUTTONS_TOKEN=…, then restart. Trying again in 5 minutes.`);
      wait = 5 * 60_000;
    } else if (code === 4409) {
      log('Another copy of this helper connected with the same token; this one stops.');
      process.exit(1);
    } else if (retry === 1) {
      log(`Not connected (${code}${reason ? ` ${reason}` : ''}); retrying…`);
    }
    setTimeout(connect, wait);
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

function stop() {
  for (const child of running.values()) kill(child);
  socket?.close(1000);
  process.exit(0);
}

// ---------- setup ----------

async function setup() {
  if (!process.stdin.isTTY) {
    console.error(`Set SITE and BUTTONS_TOKEN in ${envFile} (see the top of laptop-buttons/agent.mjs).`);
    process.exit(1);
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  console.log('Setting up this computer for the Buttons app.');
  while (!/^https?:\/\/[^/]+$/.test(site)) {
    site = (await rl.question('The family site’s address (like https://family.example.com): ')).trim().replace(/\/+$/, '');
  }
  console.log(`In the app (${site}/b/computers), add this computer and copy its token.`);
  while (!token.startsWith('pmb_')) token = (await rl.question('Paste the token: ')).trim();
  rl.close();
  let text = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : '';
  text = text.replace(/^(SITE|BUTTONS_TOKEN)=.*\n?/gm, '');
  if (text && !text.endsWith('\n')) text += '\n';
  fs.writeFileSync(envFile, `${text}SITE=${site}\nBUTTONS_TOKEN=${token}\n`, { mode: 0o600 });
  console.log(`Saved in ${envFile}.`);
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
    console.log('Installed: it now starts at login. Log: journalctl --user -u family-buttons -f');
    console.log('To remove: systemctl --user disable --now family-buttons');
  } else if (win) {
    const startup = path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
    const vbs = path.join(startup, 'family-buttons.vbs');
    const q = (s) => `""${s}""`;
    fs.writeFileSync(vbs, `CreateObject("WScript.Shell").Run "${q(process.execPath)} ${q(script)}", 0, False\r\n`);
    execFileSync('wscript.exe', [vbs]);
    console.log(`Installed: it now starts (hidden) at login, and is running. To remove, delete ${vbs}`);
  } else {
    console.log('Starting at login is set up for Linux and Windows only; on a Mac, add `npm run buttons` as a login item.');
  }
}

function log(s) {
  console.log(`${new Date().toLocaleTimeString()} ${s}`);
}
