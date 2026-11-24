import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import type { Config } from './config.js';

// The web apps share one hostname and are told apart by path:
//   /     sign-in and a page linking to the apps (web/home)
//   /c/   messages, with chats at /c/<id>
//   /t/   to-do, with lists at /t/<id>
//   /s/   sleep, with /s/trends
// Each app is built with its prefix as Vite's base, so its assets, manifest and service worker
// live under that prefix too; that's what lets each one install as its own PWA.

const APPS = [
  { dir: 'home', prefix: '/', clientRoutes: /^\/$/ },
  { dir: 'messages', prefix: '/c/', clientRoutes: /^\/c\/(\d+)?$/ },
  { dir: 'todo', prefix: '/t/', clientRoutes: /^\/t\/(\d+)?$/ },
  { dir: 'sleep', prefix: '/s/', clientRoutes: /^\/s\/(trends)?$/ },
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
      if (fs.statSync(path.join(root, rel)).isFile()) files.set(a.prefix + rel.split(path.sep).join('/'), { root, rel });
    }
    routes.push({ test: a.clientRoutes, index: { root, rel: 'index.html' } });
  }
  if (!routes.length) {
    app.log.warn({ webRoot: config.webRoot }, 'no web builds found; serving API only');
    return;
  }

  await app.register(fastifyStatic, { root: routes[0].index.root, serve: false });

  // An app's own address without the trailing slash.
  for (const p of ['/c', '/t', '/s']) app.get(p, (_req, reply) => reply.redirect(`${p}/`));

  app.get('/*', (req, reply) => {
    const urlPath = req.url.split('?')[0];
    let file: File | undefined;
    try {
      file = files.get(decodeURIComponent(urlPath));
    } catch {}
    file ??= routes.find((r) => r.test.test(urlPath))?.index;
    if (!file) return reply.callNotFound();
    // Hashed assets never change; everything else (index.html, sw.js, manifest) is revalidated.
    const immutable = file.rel.startsWith(`assets${path.sep}`);
    reply.header('cache-control', immutable ? 'public, max-age=31536000, immutable' : 'no-cache');
    return reply.sendFile(file.rel, file.root, { cacheControl: false });
  });
}
