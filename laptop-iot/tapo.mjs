// Talks to Tapo devices (colour bulbs L530, L535, L630, …; dimmable L510, …) over the home network, with their own
// local protocol: KLAP v2, a two-step login with the Tapo account's hashed email and password, then AES-encrypted
// requests. No internet, nothing to install.
import crypto from 'node:crypto';
import http from 'node:http';

const sha = (alg, ...parts) => crypto.createHash(alg).update(Buffer.concat(parts)).digest();
const sha256 = (...parts) => sha('sha256', ...parts);
const sha1 = (...parts) => sha('sha1', ...parts);

/** Logs in to the device and returns a function that sends it one request: send(method, params) → result. */
export async function connect({ host, email, password, timeoutMs = 10_000 }) {
  const base = `http://${host}/app`;
  // Plain http, not fetch: the bulb answers 400 to the extra headers fetch sends.
  const post = (url, body, cookie) =>
    new Promise((resolve, reject) => {
      const headers = { 'Content-Type': 'application/octet-stream', 'Content-Length': body.length };
      if (cookie) headers.Cookie = cookie;
      const req = http.request(url, { method: 'POST', headers, timeout: timeoutMs }, (res) => {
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
  if (!sha256(local, remote, auth).equals(h1.data.subarray(16, 48))) throw new Error('The device refused the Tapo email or password.');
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

/**
 * A light's state from get_device_info, as the site keeps it: {on, brightness, hue, saturation, colorTemp}. In white
 * mode (color_temp set) hue and saturation are null; in colour mode colorTemp is null; a white-only bulb has neither.
 */
export function lightState(info) {
  const white = Number.isInteger(info.color_temp) && info.color_temp > 0;
  const colour = !white && Number.isInteger(info.hue) && Number.isInteger(info.saturation);
  return {
    on: !!info.device_on,
    brightness: Number.isInteger(info.brightness) ? info.brightness : info.device_on ? 100 : 0,
    hue: colour ? info.hue : null,
    saturation: colour ? info.saturation : null,
    colorTemp: white ? info.color_temp : null,
  };
}

/** The name the device was given in the Tapo app. */
export const nickname = (info) => (info.nickname ? Buffer.from(info.nickname, 'base64').toString() : info.model || 'Tapo device');
