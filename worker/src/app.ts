import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { registerAdminRoutes } from './admin.js';
import { registerApkRoutes } from './apks.js';
import { originAllowed, resolveUser } from './auth.js';
import { registerButtonRoutes } from './buttons.js';
import { registerCryRoutes } from './cries.js';
import { registerDailyRoutes } from './daily.js';
import { registerDeviceRoutes } from './devices.js';
import { registerFamilyRoutes } from './family.js';
import type { AppEnv, Services } from './http.js';
import { Hub } from './hub.js';
import { registerLocationRoutes } from './location.js';
import { registerDishRoutes } from './dishes.js';
import { registerImproveRoutes } from './improve.js';
import { registerMealRoutes } from './meals.js';
import { registerMcp } from './mcp.js';
import { registerMusicRoutes } from './music.js';
import { registerOAuthRoutes } from './oauth.js';
import { registerPushRoutes } from './push.js';
import { registerRecipeRoutes } from './recipes.js';
import { registerRoutes } from './routes.js';
import { registerShoppingRoutes } from './shopping.js';
import { registerSignInRoutes } from './signIn.js';
import { registerSleepRoutes } from './sleep.js';
import { HttpError } from './store.js';
import { registerTodoRoutes } from './todo.js';
import { registerTodoRepeatRoutes } from './todoRepeats.js';
import { recordUnknownRoute } from './unknownRoutes.js';
import { countRequests, registerUsageRoutes } from './usage.js';
import { registerUploadRoutes } from './uploads.js';
import { registerWakeLightRoutes } from './wakeLight.js';

/** Every route that isn't a static file, plus what server.ts drives: timed jobs and the helpers' sockets (Buttons, home devices, music). */
export function buildApp(s: Services) {
  const app = new Hono<AppEnv>();

  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ error: err.message }, err.statusCode as ContentfulStatusCode);
    console.error(`${c.req.method} ${c.req.path}`, err);
    return c.json({ error: 'Something went wrong' }, 500);
  });
  app.notFound((c) => {
    try {
      recordUnknownRoute(s.db, c.req.method, c.req.path, s.tz);
    } catch (err) {
      console.error('failed to record unknown route', err);
    }
    return c.json({ error: 'Not found' }, 404);
  });

  app.use('*', countRequests(s));
  app.get('/api/health', (c) => c.json({ ok: true }));
  registerSignInRoutes(app, s);
  registerRoutes(app, s);
  registerPushRoutes(app, s);
  registerTodoRoutes(app, s);
  const repeats = registerTodoRepeatRoutes(app, s);
  registerShoppingRoutes(app, s);
  registerFamilyRoutes(app, s);
  const devices = registerDeviceRoutes(app, s);
  registerSleepRoutes(app, s);
  registerCryRoutes(app, s);
  registerRecipeRoutes(app, s);
  registerDailyRoutes(app, s);
  registerMealRoutes(app, s);
  registerDishRoutes(app, s);
  registerLocationRoutes(app, s);
  const music = registerMusicRoutes(app, s);
  const buttons = registerButtonRoutes(app, s);
  const wakeLight = registerWakeLightRoutes(app, s, devices);
  registerUploadRoutes(app, s);
  registerUsageRoutes(app, s);
  registerImproveRoutes(app, s);
  registerApkRoutes(app, s);
  registerAdminRoutes(app, s, buttons);
  // AI assistants (Claude, ChatGPT): OAuth sign-in, then tools at /mcp.
  registerOAuthRoutes(app, s);
  registerMcp(app, s);

  // Live events. Browsers authenticate with the session cookie; bots with Authorization: Bearer.
  app.get('/ws', async (c) => {
    if (c.req.header('upgrade')?.toLowerCase() !== 'websocket') return c.json({ error: 'Expected a WebSocket' }, 426);
    const r = await resolveUser(s, c);
    if (!r || (r.method === 'cookie' && !originAllowed(s, c))) return Hub.refuse(4401, 'unauthorized');
    return s.hub.accept({ userId: r.user.id, method: r.method, credentialHash: r.credentialHash });
  });

  return { app, buttons, devices, music, repeats, wakeLight };
}
