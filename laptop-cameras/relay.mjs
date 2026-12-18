// Lets the Sleep web app play the baby cameras in a laptop's browser (`npm run cameras` from the repo root).
//
// Browsers can't play RTSP, so this runs go2rtc (https://github.com/AlexxIT/go2rtc, one open-source program,
// downloaded on the first run into laptop-cameras/.go2rtc/ and checked against a pinned SHA-256), which turns a
// camera's RTSP stream into WebRTC: video and the camera's own sound, about half a second behind. The video goes
// from the camera to this laptop only; it never touches the server.
//
// go2rtc's own API is powerful (it can add any stream, change its config), so it only listens on an internal port
// and the page never talks to it. The page talks to this script on http://127.0.0.1:47801, which answers only the
// family site (and local dev servers), and only does one thing: play an rtsp:// address over WebRTC.
//
//   POST /play  {url: "rtsp://…", sdp: "<the browser's WebRTC offer>"}  → {sdp: "<answer>"}
//   GET  /      → {app: "family-cameras", version}: how the page finds out it's running
//
// The site comes from the environment or laptop-cameras/.env (SITE=https://chat.example.com), else mobile/.env's
// SERVER_URL. Works on Linux, Windows and macOS with Node 22; nothing else to install.
//
// With TAPO_PASSWORD (the Tapo account's cloud password) in laptop-cameras/.env, the same cameras are played over
// the Tapo app's own protocol (port 8800, go2rtc's tapo:// source) instead of RTSP: the camera's address is taken
// from its rtsp:// address, stream2 becomes the low-resolution stream. That password stays on this computer.
// Experimental: for cameras whose RTSP goes to sleep while the Tapo app still plays.
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
/** Must match RELAY in web/sleep/src/laptopPlayer.ts. */
const PORT = 47801;
/** go2rtc's API (on 127.0.0.1 only) and WebRTC ports. */
const GO2RTC_API = 47802;
const GO2RTC_WEBRTC = 47803;
const VERSION = '1.10.0';
/** Release files for each platform, with their SHA-256. A .zip or .tar.gz holds the one program. */
const RELEASES = {
  'linux-x64': ['go2rtc_linux_amd64', '4446615151954aa0dd107f69f93cbc643058d891c685c02ac93c385c67c5b922'],
  'linux-arm64': ['go2rtc_linux_arm64', '60cf1bd3fa7fe6fbcbcba94fc61fc628a7576b14e4b485609b68160c86900b58'],
  'darwin-x64': ['go2rtc_darwin_amd64.tar.gz', 'a3beaa83b66c66f53e8558e345928486bc44c211723be4933db7606d36480d59'],
  'darwin-arm64': ['go2rtc_darwin_arm64.tar.gz', '637090072bef360f373de716e5db8764f609282b871e2efaf942d2e5504fac2b'],
  'win32-x64': ['go2rtc_win64.zip', '59a5db8a77f6c364ec0ff604d42d3bc39455d7bdde344569753d62750bd20a8b'],
  'win32-arm64': ['go2rtc_win_arm64.zip', '0e5daf970a17f146e8a5a31466e06e47f7d3f63a09bb5b1caf2a8427b0c2f911'],
};
const cacheDir = path.join(here, '.go2rtc');

for (const env of [path.join(here, '.env'), path.join(repo, 'mobile', '.env')]) {
  if (fs.existsSync(env)) process.loadEnvFile(env);
}
const site = (process.env.SITE || process.env.SERVER_URL || '').replace(/\/+$/, '');
if (!/^https?:\/\/[^/]+$/.test(site)) {
  fail('Say which site may use the cameras: put SITE=https://your-family-site in laptop-cameras/.env.');
}
/** The family site, plus `npm start` and the Sleep dev server. */
const ORIGINS = new Set([site, 'http://localhost:8787', 'http://localhost:5175']);
const tapoPassword = process.env.TAPO_PASSWORD || '';

/** The running go2rtc, once started. */
let go2rtc;
go2rtc = startGo2rtc(await ensureGo2rtc());
http.createServer(handle).listen(PORT, '127.0.0.1', () => {
  console.log(`Cameras ready for ${site}/s/ in this computer's browser (relay on http://127.0.0.1:${PORT}).`);
  if (tapoPassword) console.log("Playing the cameras over the Tapo app's protocol (TAPO_PASSWORD is set), not RTSP.");
  console.log('Leave this running while you watch; Ctrl+C stops it.');
});

// ---------- go2rtc ----------

async function ensureGo2rtc() {
  const release = RELEASES[`${process.platform}-${process.arch}`];
  if (!release) fail(`No go2rtc download set up for ${process.platform}-${process.arch}.`);
  const [file, sha256] = release;
  const exe = path.join(cacheDir, VERSION, process.platform === 'win32' ? 'go2rtc.exe' : 'go2rtc');
  if (fs.existsSync(exe)) return exe;

  console.log(`Downloading go2rtc ${VERSION} (once)…`);
  const res = await fetch(`https://github.com/AlexxIT/go2rtc/releases/download/v${VERSION}/${file}`);
  if (!res.ok) fail(`Could not download go2rtc: HTTP ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const got = crypto.createHash('sha256').update(bytes).digest('hex');
  if (got !== sha256) fail(`The go2rtc download is not the expected file (SHA-256 ${got}); not using it.`);

  const dir = path.dirname(exe);
  fs.mkdirSync(dir, { recursive: true });
  if (file.endsWith('.zip') || file.endsWith('.tar.gz')) {
    const archive = path.join(dir, file);
    fs.writeFileSync(archive, bytes);
    // tar reads .zip too on Windows 10+ and macOS (bsdtar).
    execFileSync('tar', ['-xf', file], { cwd: dir });
    fs.rmSync(archive);
    const inner = fs.readdirSync(dir).find((f) => f.startsWith('go2rtc_'));
    if (!inner) fail('The go2rtc download held no program.');
    fs.renameSync(path.join(dir, inner), exe);
  } else {
    fs.writeFileSync(exe, bytes);
  }
  fs.chmodSync(exe, 0o755);
  return exe;
}

function startGo2rtc(exe) {
  // Only what's needed: the API on 127.0.0.1 (for this script) and WebRTC (for the browser on this computer). The
  // WebRTC port can't be on 127.0.0.1 only, since browsers connect from this computer's network address; a
  // connection there needs the one-off keys from an offer made through this script. No RTSP/SRTP servers, no STUN
  // (nothing outside this computer), and no config file to write streams into.
  const config = {
    log: { level: 'warn' },
    api: { listen: `127.0.0.1:${GO2RTC_API}`, allow_paths: ['/api/streams', '/api/webrtc'] },
    rtsp: { listen: '' },
    srtp: { listen: '' },
    webrtc: { listen: `:${GO2RTC_WEBRTC}`, ice_servers: [] },
  };
  const configFile = path.join(cacheDir, 'go2rtc.json');
  fs.writeFileSync(configFile, JSON.stringify(config, null, 2));
  const child = spawn(exe, ['-config', configFile], { stdio: ['ignore', 'inherit', 'inherit'] });
  child.on('exit', (code) => fail(`go2rtc stopped (exit code ${code}).`));
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      child.removeAllListeners('exit');
      child.kill();
      process.exit(0);
    });
  }
  return child;
}

// ---------- the page's API ----------

async function handle(req, res) {
  const origin = req.headers.origin;
  // Browsers always send Origin on these requests; anything else (another website, a local program) is refused.
  if (!origin || !ORIGINS.has(origin)) return send(res, 403, { error: 'Not allowed' });
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');

  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    // Chrome asks before a public site may reach this computer (Private Network Access).
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    res.setHeader('Access-Control-Max-Age', '600');
    return send(res, 204);
  }
  const url = new URL(req.url ?? '/', 'http://x');
  try {
    if (req.method === 'GET' && url.pathname === '/') return send(res, 200, { app: 'family-cameras', version: 1 });
    if (req.method === 'POST' && url.pathname === '/play') return send(res, 200, await play(await readJson(req)));
    send(res, 404, { error: 'Not found' });
  } catch (err) {
    send(res, err.status ?? 500, { error: err.message });
  }
}

/** Gives the camera a go2rtc stream (one per address, shared by every viewer) and answers the browser's offer. */
async function play(body) {
  const camera = typeof body?.url === 'string' ? body.url.trim() : '';
  if (!/^rtsp:\/\/\S+$/i.test(camera)) throw httpError(400, 'The camera address must start with rtsp://');
  if (typeof body.sdp !== 'string' || !body.sdp.startsWith('v=0')) throw httpError(400, 'No WebRTC offer');
  const src = tapoPassword ? tapoSource(camera) : camera;
  const name = 'cam-' + crypto.createHash('sha256').update(src).digest('hex').slice(0, 16);
  // PATCH keeps the stream in memory only (PUT would write the camera's password into go2rtc's config).
  await go2rtcApi('PATCH', `/api/streams?name=${name}&src=${encodeURIComponent(src)}`);
  const answer = await go2rtcApi('POST', `/api/webrtc?src=${name}`, { type: 'offer', sdp: body.sdp });
  return { sdp: answer.sdp };
}

/** The Tapo protocol address of the camera behind an rtsp:// address (same host, HD or the stream2 substream). */
function tapoSource(rtspUrl) {
  let u;
  try {
    u = new URL(rtspUrl);
  } catch {
    throw httpError(400, 'Not a camera address');
  }
  const subtype = /stream2/i.test(u.pathname) ? 1 : 0;
  // No user name: go2rtc then hashes the cloud password the way the camera asks (MD5 or SHA-256).
  return `tapo://${encodeURIComponent(tapoPassword)}@${u.hostname}?subtype=${subtype}`;
}

async function go2rtcApi(method, pathAndQuery, json) {
  const res = await fetch(`http://127.0.0.1:${GO2RTC_API}${pathAndQuery}`, {
    method,
    headers: json ? { 'Content-Type': 'application/json' } : {},
    body: json ? JSON.stringify(json) : undefined,
  });
  const text = await res.text();
  // go2rtc's error text can quote the address, password included; keep that out of the page.
  if (!res.ok) throw httpError(502, `Could not reach the camera (${res.status})`);
  return text ? JSON.parse(text) : null;
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 100_000) req.destroy(httpError(413, 'Too large'));
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(data));
      } catch {
        reject(httpError(400, 'Bad JSON'));
      }
    });
    req.on('error', reject);
  });
}

function send(res, status, json) {
  if (json === undefined) return res.writeHead(status).end();
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(json));
}

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function fail(message) {
  console.error(message);
  go2rtc?.kill();
  process.exit(1);
}
