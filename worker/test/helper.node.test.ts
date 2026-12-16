import { spawn, type ChildProcess } from 'node:child_process';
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
  const args = ['dev', '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', '0', '--persist-to', path.join(dir, 'state')];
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
