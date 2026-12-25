import { serveSite } from './sites.js';
import type { Env } from './server.js';

export { FamilyServer } from './server.js';

// The Worker in front: pages of the web apps come from the static files, everything else goes to the one Durable Object.

/** Where the Durable Object is created (once, on the first request ever): near the family. */
const LOCATION = 'weur';

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.protocol === 'http:' && !['localhost', '127.0.0.1'].includes(url.hostname)) {
      url.protocol = 'https:';
      return Response.redirect(url.href, 301);
    }
    const res = (await serveSite(req, env.ASSETS)) ?? (await env.FAMILY.get(env.FAMILY.idFromName('family'), { locationHint: LOCATION }).fetch(req));
    if (res.status === 101) return res;
    const out = new Response(res.body, res);
    // The same for static files: public/_headers (scripts/assets.mjs).
    out.headers.set('strict-transport-security', 'max-age=31536000');
    out.headers.set('x-content-type-options', 'nosniff');
    out.headers.set('referrer-policy', 'no-referrer');
    out.headers.set('x-robots-tag', 'noindex');
    return out;
  },
} satisfies ExportedHandler<Env>;
