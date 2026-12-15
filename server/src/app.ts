import path from 'node:path';
import Fastify, { LogController, type FastifyReply, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import websocket from '@fastify/websocket';
import { registerApkRoutes } from './apks.js';
import { registerButtonRoutes } from './buttons.js';
import { registerCryRoutes } from './cries.js';
import { registerGigatronRoutes, type Fetch } from './gigatron.js';
import { credentialValid, originAllowed, resolveUser } from './auth.js';
import type { Config } from './config.js';
import type { DB } from './db.js';
import { Hub } from './hub.js';
import { registerMcp } from './mcp.js';
import { registerOAuthRoutes } from './oauth.js';
import { registerRecipeRoutes } from './recipes.js';
import { registerRoutes } from './routes.js';
import { registerSleepRoutes } from './sleep.js';
import { registerWakeLightRoutes } from './wakeLight.js';
import { registerSites } from './sites.js';
import { registerShoppingRoutes } from './shopping.js';
import { registerTodoRoutes } from './todo.js';
import { registerTodoRepeatRoutes } from './todoRepeats.js';
import { registerUploadRoutes } from './uploads.js';
import { pruneExpiredSessions } from './store.js';
import { pruneUnknownRoutes, recordUnknownRoute } from './unknownRoutes.js';

// Requests that match no route are counted in unknown_routes instead of logged.
class QuietNotFoundLogs extends LogController {
  isLogDisabled(req: any) {
    return req.is404 === true;
  }
}

export async function buildApp(db: DB, config: Config, opts: { logger?: boolean; recipes?: Parameters<typeof registerRecipeRoutes>[4]; gigatronFetch?: Fetch } = {}) {
  const app = Fastify({
    logger: opts.logger ?? true,
    trustProxy: process.env.TRUST_PROXY === 'true',
    logController: new QuietNotFoundLogs(),
  });
  const hub = new Hub();

  app.decorateRequest('user', null);
  app.decorateRequest('authMethod', null);
  await app.register(cookie);
  await app.register(multipart);
  await app.register(rateLimit, { global: false });
  await app.register(websocket, { options: { maxPayload: 64 * 1024 } });

  const pruneAll = () => {
    pruneExpiredSessions(db);
    pruneUnknownRoutes(db);
  };
  pruneAll();
  const prune = setInterval(pruneAll, 24 * 60 * 60 * 1000);
  prune.unref();
  app.addHook('onClose', async () => clearInterval(prune));

  app.get('/api/health', async () => ({ ok: true }));
  registerRoutes(app, db, hub, config);
  registerTodoRoutes(app, db, hub);
  registerTodoRepeatRoutes(app, db, hub);
  registerShoppingRoutes(app, db, hub);
  registerSleepRoutes(app, db, hub);
  registerCryRoutes(app, db, hub);
  registerRecipeRoutes(app, db, hub, path.join(config.dataDir, 'recipes'), opts.recipes);
  registerGigatronRoutes(app, db, { fetch: opts.gigatronFetch });
  const buttons = registerButtonRoutes(app, db, hub);
  registerWakeLightRoutes(app, db, hub, buttons);
  registerUploadRoutes(app, db, path.join(config.dataDir, 'uploads'), config.maxUploadBytes);
  registerApkRoutes(app, db, path.join(config.dataDir, 'apks'));
  // AI assistants (Claude, ChatGPT): OAuth sign-in, then tools at /mcp.
  registerOAuthRoutes(app, db);
  registerMcp(app, db);

  // Live events. Browsers authenticate with the session cookie; bots with Authorization: Bearer.
  app.get('/ws', { websocket: true }, (socket, req) => {
    const r = resolveUser(db, req);
    if (!r || (r.method === 'cookie' && !originAllowed(req))) {
      socket.close(4401, 'unauthorized');
      return;
    }
    hub.add(r.user.id, socket);
    socket.send(JSON.stringify({ type: 'hello', userId: r.user.id }));
    let alive = true;
    socket.on('pong', () => (alive = true));
    const ping = setInterval(() => {
      if (!alive) return socket.terminate();
      // Sessions can be revoked from the admin CLI (another process), so re-check periodically.
      if (!credentialValid(db, r)) return socket.close(4401, 'unauthorized');
      alive = false;
      socket.ping();
    }, 30_000);
    socket.on('close', () => clearInterval(ping));
    socket.on('message', () => {}); // client -> server traffic is ignored; REST is used for sends
  });

  await registerSites(app, config);

  function notFound(req: FastifyRequest, reply: FastifyReply) {
    try {
      recordUnknownRoute(db, req.method, req.url);
    } catch (err) {
      req.log.error({ err }, 'failed to record unknown route');
    }
    return reply.code(404).send({ error: 'Not found' });
  }
  app.setNotFoundHandler(notFound);

  app.addHook('onClose', async () => hub.closeAll());
  return app;
}
