import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import type { Config } from './config.js';

// The web apps share one hostname and are told apart by path:
//   /     sign-in and a page linking to the apps (web/home)
//   /c/   messages, with chats at /c/<id>
//   /t/   to-do, with lists at /t/<id> (and their repeating items at /t/<id>/repeating)
//   /s/   sleep, with /s/trends
//   /r/   recipes (EatWell), with /r/<id>, /r/<id>/cook, /r/<id>/edit and /r/new
//   /b/   buttons that run scripts on a person's computer, with /b/computers
// Each app is built with its prefix as Vite's base, so its assets, manifest and service worker
// live under that prefix too; that's what lets each one install as its own PWA.

const APPS = [
  { dir: 'home', prefix: '/', clientRoutes: /^\/$/ },
  { dir: 'messages', prefix: '/c/', clientRoutes: /^\/c\/(\d+)?$/ },
  { dir: 'todo', prefix: '/t/', clientRoutes: /^\/t\/(\d+(\/repeating)?|lists)?$/ },
  { dir: 'sleep', prefix: '/s/', clientRoutes: /^\/s\/(trends)?$/ },
  { dir: 'recipes', prefix: '/r/', clientRoutes: /^\/r\/(new|\d+(\/(cook|edit))?)?$/ },
  { dir: 'buttons', prefix: '/b/', clientRoutes: /^\/b\/(computers)?$/ },
];

interface File {
  root: string;
  rel: string;
}

export async function registerSites(app: FastifyInstance, config: Config) {
  /** URL path → built file. Builds don't change while the server runs. */
  const files = new Map<string, File>();
  const routes: { test: RegExp; index: File }[] = [];
  for (const a of APPS) {
    const root = config.webRoot && path.join(config.webRoot, a.dir, 'dist');
    if (!root || !fs.existsSync(path.join(root, 'index.html'))) {
      if (root) app.log.warn({ app: a.dir }, 'web app not built');
      continue;
    }
    for (const rel of fs.readdirSync(root, { recursive: true }) as string[]) {
      // URL-style separators, also on Windows (where send() refuses backslashes).
      const url = rel.split(path.sep).join('/');
      if (fs.statSync(path.join(root, rel)).isFile()) files.set(a.prefix + url, { root, rel: url });
    }
    routes.push({ test: a.clientRoutes, index: { root, rel: 'index.html' } });
  }
  if (!routes.length) {
    app.log.warn({ webRoot: config.webRoot }, 'no web builds found; serving API only');
    return;
  }

  await app.register(fastifyStatic, { root: routes[0].index.root, serve: false });

  // Before the split, Messages was a PWA at / with a service worker at /sw.js (scope /) that answered every
  // page on the site with its cached app, including pages like /oauth/authorize. Phones that installed it
  // still check /sw.js for updates; this replacement removes itself and its cache, then reloads open pages
  // from the server. The apps' own workers (/c/sw.js, ...) and their caches are untouched.
  app.get('/sw.js', (_req, reply) =>
    reply.type('text/javascript').header('cache-control', 'no-cache').send(RETIRED_ROOT_SW),
  );

  // An app's own address without the trailing slash.
  for (const p of ['/c', '/t', '/s', '/r', '/b']) app.get(p, (_req, reply) => reply.redirect(`${p}/`));

  app.get('/*', (req, reply) => {
    const urlPath = req.url.split('?')[0];
    let file: File | undefined;
    try {
      file = files.get(decodeURIComponent(urlPath));
    } catch {}
    file ??= routes.find((r) => r.test.test(urlPath))?.index;
    if (!file) return reply.callNotFound();
    // Hashed assets never change; everything else (index.html, sw.js, manifest) is revalidated.
    const immutable = file.rel.startsWith('assets/');
    reply.header('cache-control', immutable ? 'public, max-age=31536000, immutable' : 'no-cache');
    return reply.sendFile(file.rel, file.root, { cacheControl: false });
  });
}

const RETIRED_ROOT_SW = `// Retired: see server/src/sites.ts.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const scope = self.registration.scope; // e.g. https://example.com/
    // Workbox names its caches after the scope; leave other apps' caches (and 'attachments') alone.
    for (const key of await caches.keys()) if (key.endsWith(scope)) await caches.delete(key);
    await self.registration.unregister();
    for (const client of await self.clients.matchAll({ type: 'window' })) client.navigate(client.url);
  })());
});
`;
