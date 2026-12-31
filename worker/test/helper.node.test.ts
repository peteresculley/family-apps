import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let dir: string;
beforeEach(() => void (dir = fs.mkdtempSync(path.join(os.tmpdir(), 'family-test-'))));
afterEach(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

async function freePort() {
  const free = http.createServer();
  await new Promise<void>((r) => free.listen(0, '127.0.0.1', r));
  const { port } = free.address() as { port: number };
  await new Promise((r) => free.close(r));
  return port;
}

/** Runs the Worker on this computer (wrangler dev) with its data in `dir`, signed in as Ann. Returns how to stop it. */
async function startSite(port: number) {
  const wrangler = path.join(root, '../node_modules/wrangler/bin/wrangler.js');
  const vars = { DEV_AUTH_EMAIL: 'ann@family.test', ADMIN_TOKEN: 'test-admin' };
  const args = ['dev', '--local', '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', '0', '--persist-to', path.join(dir, 'state')];
  const child: ChildProcess = spawn(process.execPath, [wrangler, ...args, ...Object.entries(vars).flatMap(([k, v]) => ['--var', `${k}:${v}`])], {
    cwd: root,
    env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' },
    stdio: 'ignore',
  });
  const site = `http://127.0.0.1:${port}`;
  await expect.poll(() => fetch(`${site}/api/health`).then((r) => r.ok).catch(() => false), { timeout: 40_000, interval: 200 }).toBe(true);
  await fetch(`${site}/api/admin/user-add`, { method: 'POST', headers: { authorization: 'Bearer test-admin' }, body: JSON.stringify({ username: 'ann', email: 'ann@family.test' }) });
  return () =>
    new Promise<void>((r) => {
      child.once('exit', () => r());
      child.kill();
    });
}

describe('buttons', () => {
  it('works with the real helper (laptop-buttons/agent.mjs): set up from the page over localhost, then runs scripts', async () => {
    const port = await freePort();
    // The site isn't up yet when the helper starts (as after a reboot).
    const helperPort = await freePort();
    const site = `http://127.0.0.1:${port}`;
    const api = async (method: string, url: string, body?: object) =>
      (await fetch(site + url, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) })).json() as any;
    const list = () => api('GET', '/api/buttons');
    let stop = await startSite(port);
    const { machine, token } = await api('POST', '/api/buttons/machines', { name: 'Laptop' });
    await stop();
    const scripts = path.join(dir, 'scripts');
    fs.mkdirSync(scripts);
    fs.writeFileSync(path.join(scripts, 'hello.js'), "console.log('hi from', require('path').basename(process.cwd())); process.exit(2);");
    fs.writeFileSync(path.join(scripts, 'notes.txt'), 'not a script');
    fs.writeFileSync(path.join(scripts, '.hidden.sh'), 'echo no');
    const envFile = path.join(dir, 'helper.env');
    fs.writeFileSync(envFile, `SITE=${site}\nBUTTONS_TOKEN=${token}\n`);

    /** A request to the helper's local port, as a page on `origin` would make it. */
    const local = (method: string, urlPath: string, o: { origin?: string; host?: string; body?: object } = {}) =>
      new Promise<{ status: number; body: any }>((resolve, reject) => {
        const data = o.body ? JSON.stringify(o.body) : undefined;
        const req = http.request(
          {
            host: '127.0.0.1',
            port: helperPort,
            method,
            path: urlPath,
            headers: {
              host: o.host ?? `127.0.0.1:${helperPort}`,
              ...(o.origin !== undefined ? { origin: o.origin } : {}),
              ...(data ? { 'content-type': 'application/json' } : {}),
            },
          },
          (res) => {
            let text = '';
            res.on('data', (d) => (text += d));
            res.on('end', () => resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : null }));
          },
        );
        req.on('error', reject);
        req.end(data);
      });

    const env = { ...process.env, BUTTONS_ENV: envFile, BUTTONS_PORT: String(helperPort), BUTTONS_DIR: scripts };
    delete env.SITE;
    delete env.BUTTONS_TOKEN;
    const helper = spawn(process.execPath, [path.join(root, '../laptop-buttons/agent.mjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      await expect.poll(() => local('GET', '/', { origin: site }).then((r) => r.body?.state).catch(() => null)).toBe('connecting');
      stop = await startSite(port);
      await expect.poll(async () => (await list()).machines[0].scripts, { timeout: 15_000 }).toEqual(['hello.js']);
      expect((await local('GET', '/', { origin: site })).body).toMatchObject({
        app: 'family-buttons',
        site,
        state: 'connected',
        machine: { id: machine.id, name: 'Laptop' },
        scripts: 1,
      });

      // Only the site's own pages, addressed to this computer, may talk to it.
      expect((await local('GET', '/', { origin: 'https://evil.example' })).status).toBe(403);
      expect((await local('GET', '/')).status).toBe(403);
      expect((await local('GET', '/', { origin: site, host: `evil.example:${helperPort}` })).status).toBe(403);
      expect((await local('POST', '/setup', { origin: 'https://evil.example', body: { token: 'pmb_' + 'x'.repeat(40) } })).status).toBe(403);
      const pre = await local('OPTIONS', '/setup', { origin: site });
      expect(pre.status).toBe(204);

      // Revoked: the helper notices; the page then makes a new token and hands it over.
      await api('POST', `/api/buttons/machines/${machine.id}/token`);
      await expect.poll(() => local('GET', '/', { origin: site }).then((r) => r.body.state)).toBe('rejected');
      expect((await local('POST', '/setup', { origin: site, body: { token: 'nope' } })).status).toBe(400);
      const fresh = (await api('POST', `/api/buttons/machines/${machine.id}/token`)).token;
      const set = await local('POST', '/setup', { origin: site, body: { token: fresh } });
      expect(set.status).toBe(200);
      expect(set.body).toMatchObject({ state: 'connected', machine: { id: machine.id, name: 'Laptop' } });
      // Kept for the next start, in place of the old one.
      expect(fs.readFileSync(envFile, 'utf8')).toBe(`SITE=${site}\nBUTTONS_TOKEN=${fresh}\n`);

      const b = (await api('POST', '/api/buttons', { machineId: machine.id, script: 'hello.js', label: 'Hi' })).button;
      expect((await api('POST', `/api/buttons/${b.id}/run`)).run.status).toBe('running');
      await expect.poll(async () => (await list()).buttons[0].lastRun.status, { timeout: 15_000 }).toBe('failed');
      expect((await list()).buttons[0].lastRun).toMatchObject({ exitCode: 2, output: 'hi from scripts' });

      // A new script shows up by itself.
      fs.writeFileSync(path.join(scripts, 'two.mjs'), 'console.log(2)');
      await expect.poll(async () => (await list()).machines[0].scripts, { timeout: 15_000 }).toEqual(['hello.js', 'two.mjs']);
    } finally {
      helper.kill();
      await stop();
    }
  });
});

/** A request to a helper's local port, as a page on `origin` would make it. */
const localTo = (port: number) => (method: string, urlPath: string, o: { origin?: string; body?: object } = {}) =>
  new Promise<{ status: number; body: any }>((resolve, reject) => {
    const data = o.body ? JSON.stringify(o.body) : undefined;
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: urlPath,
        headers: { ...(o.origin !== undefined ? { origin: o.origin } : {}), ...(data ? { 'content-type': 'application/json' } : {}) },
      },
      (res) => {
        let text = '';
        res.on('data', (d) => (text += d));
        res.on('end', () => resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : null }));
      },
    );
    req.on('error', reject);
    req.end(data);
  });

/** A Tapo bulb on this computer: the device side of KLAP v2 (see laptop-iot/tapo.mjs), with a light's settings. */
async function fakeBulb(email: string, password: string) {
  const sha = (alg: string, ...parts: Buffer[]) => crypto.createHash(alg).update(Buffer.concat(parts)).digest();
  const auth = sha('sha256', sha('sha1', Buffer.from(email)), sha('sha1', Buffer.from(password)));
  const info: Record<string, unknown> = {
    device_id: 'bulb-1', nickname: Buffer.from('Nursery').toString('base64'), model: 'L530',
    device_on: false, brightness: 50, hue: 200, saturation: 55, color_temp: 0,
  };
  const calls: { method: string; params: unknown }[] = [];
  let session: { local: Buffer; remote: Buffer; ok: boolean } | null = null;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url!, 'http://x');
      if (url.pathname === '/app/handshake1') {
        session = { local: body, remote: crypto.randomBytes(16), ok: false };
        res.writeHead(200, { 'set-cookie': 'TP_SESSIONID=s1;TIMEOUT=86400' });
        return res.end(Buffer.concat([session.remote, sha('sha256', session.local, session.remote, auth)]));
      }
      if (url.pathname === '/app/handshake2' && session && body.equals(sha('sha256', session.remote, session.local, auth))) {
        session.ok = true;
        return res.writeHead(200).end();
      }
      if (url.pathname === '/app/request' && session?.ok) {
        const { local, remote } = session;
        const key = sha('sha256', Buffer.from('lsk'), local, remote, auth).subarray(0, 16);
        const ivSeq = sha('sha256', Buffer.from('iv'), local, remote, auth);
        const sig = sha('sha256', Buffer.from('ldk'), local, remote, auth).subarray(0, 28);
        const seqBytes = Buffer.alloc(4);
        seqBytes.writeInt32BE(Number(url.searchParams.get('seq')));
        const iv = Buffer.concat([ivSeq.subarray(0, 12), seqBytes]);
        const d = crypto.createDecipheriv('aes-128-cbc', key, iv);
        const { method, params } = JSON.parse(Buffer.concat([d.update(body.subarray(32)), d.final()]).toString());
        calls.push({ method, params });
        if (method === 'set_device_info') Object.assign(info, params);
        const out = JSON.stringify({ error_code: 0, result: method === 'get_device_info' ? info : {} });
        const c = crypto.createCipheriv('aes-128-cbc', key, iv);
        const enc = Buffer.concat([c.update(out), c.final()]);
        return res.writeHead(200).end(Buffer.concat([sha('sha256', sig, seqBytes, enc), enc]));
      }
      res.writeHead(400).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const host = `127.0.0.1:${(server.address() as { port: number }).port}`;
  return { host, info, calls, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

describe('home devices', () => {
  it('works with the real helper (laptop-iot/agent.mjs) and a Tapo bulb: watches it, keeps its history, changes it', async () => {
    const port = await freePort();
    const helperPort = await freePort();
    const site = `http://127.0.0.1:${port}`;
    const api = async (method: string, url: string, body?: object) =>
      (await fetch(site + url, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) })).json() as any;
    const stop = await startSite(port);
    const bulb = await fakeBulb('tapo@family.test', 'pa ss"word');
    const envFile = path.join(dir, 'iot.env');
    fs.writeFileSync(envFile, `SITE=${site}\n`);
    const local = localTo(helperPort);
    const env = { ...process.env, IOT_ENV: envFile, IOT_PORT: String(helperPort), IOT_POLL_MS: '300' };
    for (const k of ['SITE', 'IOT_TOKEN', 'TAPO_EMAIL', 'TAPO_PASSWORD', 'TAPO_LIGHTS']) delete env[k];
    const helper = spawn(process.execPath, [path.join(root, '../laptop-iot/agent.mjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      await expect.poll(() => local('GET', '/', { origin: site }).then((r) => r.body?.state).catch(() => null)).toBe('waiting');
      // Set up from the page: a token, then the Tapo account and the bulb (which only ever go to the helper).
      const { hub, token } = await api('POST', '/api/devices/hubs', { name: 'Laptop' });
      expect((await local('POST', '/setup', { origin: 'https://evil.example', body: { token } })).status).toBe(403);
      expect((await local('POST', '/setup', { origin: site, body: { token } })).body).toMatchObject({ app: 'family-iot', state: 'connected', hub: { id: hub.id } });
      const wrong = await local('POST', '/tapo', { origin: site, body: { email: 'tapo@family.test', password: 'nope', lights: [bulb.host] } });
      expect(wrong.body.lights).toEqual([{ host: bulb.host, name: null, answering: false, error: expect.stringMatching(/refused/) }]);
      expect((await local('POST', '/tapo', { origin: site, body: { email: 'x', password: 'y', lights: ['not a host!'] } })).status).toBe(400);
      const right = await local('POST', '/tapo', { origin: site, body: { email: 'tapo@family.test', password: 'pa ss"word', lights: [bulb.host] } });
      expect(right.body).toMatchObject({ tapoEmail: 'tapo@family.test', hasPassword: true, lights: [{ host: bulb.host, name: 'Nursery', answering: true }] });
      expect(right.body).not.toHaveProperty('password');
      expect(fs.readFileSync(envFile, 'utf8')).toBe(`SITE=${site}\nIOT_TOKEN=${token}\nTAPO_EMAIL=tapo@family.test\nTAPO_PASSWORD='pa ss"word'\nTAPO_LIGHTS=${bulb.host}\n`);

      await expect.poll(async () => (await api('GET', '/api/devices/lights')).lights, { timeout: 15_000 }).toEqual([
        expect.objectContaining({ name: 'Nursery', model: 'L530', watched: true, reachable: true, state: { on: false, brightness: 50, hue: 200, saturation: 55, colorTemp: null } }),
      ]);
      const [l] = (await api('GET', '/api/devices/lights')).lights;

      // From the app: red.
      const red = await api('POST', `/api/devices/lights/${l.id}`, { on: true, hue: 0, saturation: 100 });
      expect(red.light.state).toEqual({ on: true, brightness: 50, hue: 0, saturation: 100, colorTemp: null });
      expect(bulb.calls.find((c) => c.method === 'set_device_info')!.params).toEqual({ device_on: true, hue: 0, saturation: 100, color_temp: 0 });
      // From outside (the Tapo app): warm white.
      Object.assign(bulb.info, { color_temp: 2700, brightness: 30 });
      const events = async () => (await api('GET', `/api/devices/lights/${l.id}/events`)).events;
      await expect.poll(async () => (await events()).length, { timeout: 10_000 }).toBe(3);
      expect((await events()).map((e: any) => [e.state.colorTemp, e.cause, e.byName])).toEqual([
        [null, '', null],
        [null, 'app', 'ann'],
        [2700, '', null],
      ]);

      // Unplugged: after two missed readings it isn't answering.
      await bulb.close();
      await expect.poll(async () => (await events()).at(-1).kind, { timeout: 10_000 }).toBe('unreachable');
      expect((await api('GET', '/api/devices/lights')).lights[0]).toMatchObject({ watched: true, reachable: false });
      // The helper stops: unwatched.
      helper.kill();
      await expect.poll(async () => (await events()).at(-1).kind, { timeout: 10_000 }).toBe('unwatched');
    } finally {
      helper.kill();
      await bulb.close();
      await stop();
    }
  });
});

// The helper is for Linux. Its programs (pactl, ffprobe, ffmpeg, pacat) are played by scripts, so no sound is needed or made.
describe.skipIf(process.platform !== 'linux')('music', () => {
  it('works with the real helper (laptop-music/agent.mjs): plays its songs, only on the speakers', async () => {
    const port = await freePort();
    const helperPort = await freePort();
    const site = `http://127.0.0.1:${port}`;
    const api = async (method: string, url: string, body?: object) =>
      (await fetch(site + url, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) })).json() as any;
    const stop = await startSite(port);

    const music = path.join(dir, 'music');
    fs.mkdirSync(path.join(music, 'Rock'), { recursive: true });
    for (const f of ['Rock/one.mp3', 'Rock/two.flac', 'three.ogg', 'cover.jpg', '.hidden.mp3']) fs.writeFileSync(path.join(music, f), 'x');
    // Speakers with headphones plugged in, and a USB headset that everything else goes to.
    const sound = path.join(dir, 'sound.json');
    const port_ = (name: string, type: string) => ({ name, type });
    const usual = {
      sinks: [
        { index: 3, name: 'usb-headset', mute: false, volume: { l: { value_percent: '30%' } }, properties: { 'device.bus': 'usb' }, ports: [port_('analog-output-speaker', 'Speaker')], active_port: 'analog-output-speaker' },
        { index: 2, name: 'built-in', mute: true, volume: { l: { value_percent: '70%' } }, properties: { 'device.bus': 'pci' }, ports: [port_('analog-output-speaker', 'Speaker'), port_('analog-output-headphones', 'Headphones')], active_port: 'analog-output-headphones' },
      ],
      inputs: [] as any[],
    };
    const save = (s: object) => { fs.writeFileSync(`${sound}.new`, JSON.stringify(s)); fs.renameSync(`${sound}.new`, sound); };
    const load = () => JSON.parse(fs.readFileSync(sound, 'utf8'));
    save(usual);
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    const program = (name: string, code: string) =>
      fs.writeFileSync(path.join(bin, name), `#!${process.execPath}\nconst fs = require('fs'), file = ${JSON.stringify(sound)}, a = process.argv.slice(2);\nconst s = JSON.parse(fs.readFileSync(file));\nconst save = () => { fs.writeFileSync(file + process.pid, JSON.stringify(s)); fs.renameSync(file + process.pid, file); };\n${code}`, { mode: 0o755 });
    program('pactl', `
      if (a[0] === '-f') return console.log(JSON.stringify(a[3] === 'sinks' ? s.sinks : s.inputs));
      const sink = s.sinks.find((x) => x.name === (a[0] === 'move-sink-input' ? a[2] : a[1]));
      if (a[0] === 'set-sink-port') sink.active_port = a[2];
      if (a[0] === 'set-sink-mute') sink.mute = a[2] === '1';
      if (a[0] === 'set-sink-volume') sink.volume.l.value_percent = a[2];
      if (a[0] === 'move-sink-input') s.inputs.find((i) => i.index === Number(a[1])).sink = sink.index;
      save();`);
    program('ffprobe', `console.log(JSON.stringify({ format: { duration: '100.0', tags: a.at(-1).includes('one') ? { title: 'First', artist: 'Ann' } : {} } }));`);
    program('ffmpeg', `console.log(JSON.stringify({ song: a[a.indexOf('-i') + 1], from: Number(a[a.indexOf('-ss') + 1]) }));`);
    // Plays until killed, or a moment when the song is nearly over.
    program('pacat', `
      process.stdin.once('data', (d) => {
        const sound = JSON.parse(d);
        const device = a.find((x) => x.startsWith('--device=')).slice(9);
        s.inputs = [{ index: process.pid, sink: s.sinks.find((x) => x.name === device).index, ...sound, properties: { 'application.process.id': String(process.pid) } }];
        save();
        setTimeout(() => process.exit(0), sound.from > 90 ? 300 : 60000);
      });`);

    const envFile = path.join(dir, 'music.env');
    fs.writeFileSync(envFile, `SITE=${site}\n`);
    const env: NodeJS.ProcessEnv = { ...process.env, MUSIC_ENV: envFile, MUSIC_PORT: String(helperPort), MUSIC_POLL_MS: '500', MUSIC_DIR: music, PATH: `${bin}:${process.env.PATH}` };
    for (const k of ['SITE', 'MUSIC_TOKEN', 'MUSIC_SINK']) delete env[k];
    const helper = spawn(process.execPath, [path.join(root, '../laptop-music/agent.mjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const local = localTo(helperPort);
    try {
      await expect.poll(() => local('GET', '/', { origin: site }).then((r) => r.body?.state).catch(() => null)).toBe('waiting');
      const { player, token } = await api('POST', '/api/music/players', { name: 'Laptop' });
      expect((await local('POST', '/setup', { origin: 'https://evil.example', body: { token } })).status).toBe(403);
      expect((await local('GET', '/')).status).toBe(403);
      expect((await local('POST', '/setup', { origin: site, body: { token } })).body).toMatchObject({ app: 'family-music', state: 'connected', player: { id: player.id } });
      expect(fs.readFileSync(envFile, 'utf8')).toBe(`SITE=${site}\nMUSIC_TOKEN=${token}\n`);

      const now = async () => (await api('GET', '/api/music/players')).players[0];
      const act = async (body: object) => api('POST', `/api/music/players/${player.id}/do`, body);
      await expect.poll(async () => (await now()).songs, { timeout: 15_000 }).toBe(3);
      const { songs } = await api('GET', `/api/music/players/${player.id}/songs`);
      expect(songs.map((s: any) => [s.folder, s.title, s.artist, s.duration])).toEqual([['', 'three', '', 100], ['Rock', 'First', 'Ann', 100], ['Rock', 'two', '', 100]]);
      const [three, one, two] = songs;

      // On the speakers, though headphones are plugged in and the sound was off.
      expect((await act({ action: 'play', song: one.id, queue: [one.id, two.id] })).player).toMatchObject({ playing: true, song: { title: 'First' }, volume: 70 });
      await expect.poll(() => load().inputs[0]).toMatchObject({ song: path.join(music, 'Rock/one.mp3'), sink: 2, from: 0 });
      expect(load().sinks[1]).toMatchObject({ mute: false, active_port: 'analog-output-speaker' });
      // Moved to the headset by the computer: it goes back.
      const s = load();
      s.inputs[0].sink = 3;
      save(s);
      await expect.poll(() => load().inputs[0].sink, { timeout: 5000 }).toBe(2);

      expect((await act({ action: 'volume', volume: 40 })).player.volume).toBe(40);
      expect(load().sinks.map((x: any) => x.volume.l.value_percent)).toEqual(['30%', '40%']);
      expect((await act({ action: 'pause' })).player).toMatchObject({ playing: false, song: { title: 'First' } });
      expect((await act({ action: 'seek', position: 50 })).player).toMatchObject({ playing: false, position: 50 });
      expect((await act({ action: 'resume' })).player.playing).toBe(true);
      await expect.poll(() => load().inputs[0].from).toBe(50);

      // Near its end: the next one of the queue follows by itself, and then nothing.
      await act({ action: 'seek', position: 95 });
      await expect.poll(async () => (await now()).song?.title, { timeout: 5000 }).toBe('two');
      await act({ action: 'seek', position: 95 });
      await expect.poll(now, { timeout: 5000 }).toMatchObject({ song: { title: 'two' }, playing: false, position: 0 });

      // Repeat: the same song again, though another one is next. Without autoplay: it stops at its start.
      expect((await act({ action: 'repeat', on: true })).player).toMatchObject({ autoplay: true, repeat: true });
      await act({ action: 'play', song: one.id, queue: [one.id, two.id] });
      await act({ action: 'seek', position: 95 });
      await expect.poll(() => load().inputs[0], { timeout: 5000 }).toMatchObject({ song: path.join(music, 'Rock/one.mp3'), from: 0 });
      await act({ action: 'repeat', on: false });
      expect((await act({ action: 'autoplay', on: false })).player).toMatchObject({ autoplay: false, repeat: false, playing: true });
      await act({ action: 'seek', position: 95 });
      await expect.poll(now, { timeout: 5000 }).toMatchObject({ song: { title: 'First' }, playing: false, position: 0, error: null });
      expect(fs.readFileSync(envFile, 'utf8')).toMatch(/MUSIC_REPEAT=off\nMUSIC_AUTOPLAY=off\n$/);

      // A new song is there as soon as the refresh is answered (by itself it takes 15 s here).
      fs.writeFileSync(path.join(music, 'four.mp3'), 'x');
      expect((await act({ action: 'refresh' })).player.songs).toBe(4);
      expect((await act({ action: 'play', song: 'f'.repeat(16) })).error).toMatch(/not on this computer/);

      // No speakers: it stops, rather than play somewhere else.
      await act({ action: 'play', song: three.id });
      await expect.poll(() => load().inputs[0].song).toBe(path.join(music, 'three.ogg'));
      save({ ...load(), sinks: usual.sinks.slice(0, 1) });
      await expect.poll(now, { timeout: 5000 }).toMatchObject({ playing: false, error: expect.stringMatching(/speakers/) });
      expect((await act({ action: 'resume' })).error).toMatch(/speakers/);
    } finally {
      helper.kill();
      await stop();
    }
  });
});
