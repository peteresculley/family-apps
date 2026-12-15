// Turns a Tapo colour bulb (L530, L535, L630, …) on in a colour, over the home network. Made as a Buttons script for the
// Sleep app's wake light: copy it into the Buttons folder (~/family-app-buttons) under the name the button should
// show, e.g. "Wake light.mjs", and pick that button for the child in Sleep (Edit child → Wake light).
//
// Settings, in tapo.json next to the script (keep it private: chmod 600; it isn't a script, so no button shows it):
//   { "host": "192.168.0.50", "email": "tapo-account@example.com", "password": "…", "hue": 200, "saturation": 55 }
// host is the bulb's address (Tapo app → the bulb → ⚙ → Device info: IP address; best fixed in the router), email and
// password are the Tapo app account's. hue (0–360), saturation (0–100) and brightness (1–100) are optional: the
// default is light blue at the bulb's current brightness. The bulb is turned on if it is off.
//
// Run by hand to test: node tapo-light.mjs [on|off|status|red|blue]  (Buttons runs it with no arguments: on.)
// Talks the bulb's own local protocol (KLAP v2: two-step login with the account's hashed email and password, then
// AES-encrypted requests), so it needs no internet and nothing to install.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const settingsFile = path.join(here, 'tapo.json');
if (!fs.existsSync(settingsFile)) fail(`No ${settingsFile}: see the top of this script.`);
const cfg = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
if (!cfg.host || !cfg.email || !cfg.password) fail('tapo.json needs host, email and password.');

const COLOURS = { red: { hue: 0, saturation: 100 }, blue: { hue: 200, saturation: 55 } };

const sha = (alg, ...parts) => crypto.createHash(alg).update(Buffer.concat(parts)).digest();
const sha256 = (...parts) => sha('sha256', ...parts);
const sha1 = (...parts) => sha('sha1', ...parts);

/** Logs in to the bulb and returns a function that sends it one request. */
async function connect({ host, email, password }) {
  const base = `http://${host}/app`;
  // Plain http, not fetch: the bulb answers 400 to the extra headers fetch sends.
  const post = (url, body, cookie) =>
    new Promise((resolve, reject) => {
      const headers = { 'Content-Type': 'application/octet-stream', 'Content-Length': body.length };
      if (cookie) headers.Cookie = cookie;
      const req = http.request(url, { method: 'POST', headers, timeout: 10_000 }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          if (res.statusCode !== 200) return reject(new Error(`${url.replace(/\?.*/, '')}: HTTP ${res.statusCode}`));
          resolve({ data: Buffer.concat(chunks), cookie: [res.headers['set-cookie'] ?? []].flat()[0] ?? null });
        });
      });
      req.on('timeout', () => req.destroy(new Error('no answer')));
      req.on('error', reject);
      req.end(body);
    });

  const auth = sha256(sha1(Buffer.from(email)), sha1(Buffer.from(password)));
  const local = crypto.randomBytes(16);
  const h1 = await post(`${base}/handshake1`, local);
  const remote = h1.data.subarray(0, 16);
  const cookie = (h1.cookie ?? '').split(';')[0];
  if (!sha256(local, remote, auth).equals(h1.data.subarray(16, 48)))
    throw new Error('The bulb refused the Tapo email or password.');
  await post(`${base}/handshake2`, sha256(remote, local, auth), cookie);

  const key = sha256(Buffer.from('lsk'), local, remote, auth).subarray(0, 16);
  const ivSeq = sha256(Buffer.from('iv'), local, remote, auth);
  const sig = sha256(Buffer.from('ldk'), local, remote, auth).subarray(0, 28);
  let seq = ivSeq.readInt32BE(28);

  return async (method, params) => {
    seq = seq === 0x7fffffff ? -0x80000000 : seq + 1;
    const seqBytes = Buffer.alloc(4);
    seqBytes.writeInt32BE(seq);
    const iv = Buffer.concat([ivSeq.subarray(0, 12), seqBytes]);
    const c = crypto.createCipheriv('aes-128-cbc', key, iv);
    const msg = JSON.stringify({ method, params, request_time_milis: Date.now() });
    const enc = Buffer.concat([c.update(msg), c.final()]);
    const { data } = await post(`${base}/request?seq=${seq}`, Buffer.concat([sha256(sig, seqBytes, enc), enc]), cookie);
    const d = crypto.createDecipheriv('aes-128-cbc', key, iv);
    const res = JSON.parse(Buffer.concat([d.update(data.subarray(32)), d.final()]).toString());
    if (res.error_code !== 0) throw new Error(`${method}: error ${res.error_code}`);
    return res.result;
  };
}

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

const action = process.argv[2] ?? 'on';
try {
  const send = await connect(cfg);
  if (action === 'status') {
    const i = await send('get_device_info');
    const name = i.nickname ? Buffer.from(i.nickname, 'base64').toString() : i.model;
    console.log(`${name} (${i.model}): ${i.device_on ? 'on' : 'off'}, brightness ${i.brightness}, hue ${i.hue}, saturation ${i.saturation}, colour temp ${i.color_temp}`);
  } else if (action === 'off') {
    await send('set_device_info', { device_on: false });
    console.log('Light off.');
  } else if (action === 'on' || COLOURS[action]) {
    const colour = COLOURS[action] ?? {
      hue: cfg.hue ?? COLOURS.blue.hue,
      saturation: cfg.saturation ?? COLOURS.blue.saturation,
    };
    // color_temp 0 switches the bulb from white to colour.
    const params = { device_on: true, ...colour, color_temp: 0 };
    if (cfg.brightness) params.brightness = cfg.brightness;
    await send('set_device_info', params);
    console.log(`Light on: hue ${params.hue}, saturation ${params.saturation}.`);
  } else fail('Use: node tapo-light.mjs [on|off|status|red|blue]');
} catch (err) {
  fail(`Couldn't reach the bulb at ${cfg.host}: ${err.cause?.message ?? err.message}`);
}
