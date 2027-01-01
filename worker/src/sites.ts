// The web apps share one hostname and are told apart by path:
//   /     the page linking to the apps (web/home)
//   /c/   messages, with chats at /c/<id>
//   /t/   to-do, with lists at /t/<id> (and their repeating items at /t/<id>/repeating)
//   /s/   sleep, with /s/history (was /s/trends)
//   /r/   recipes (EatWell), with /r/<id>, /r/<id>/cook, /r/<id>/edit and /r/new
//   /b/   buttons that run scripts on a person's computer, with /b/computers
//   /f/   family: music at /f/, the people at /f/people, home devices at /f/devices (a light's history at /f/devices/<id>), the Map at
//         /f/map (this phone's sharing at /f/map/phone), what we ate at /f/meals, /f/meals/history, /f/meals/stats and /f/meals/catalog (/<id>)
//   /d/   today: the daily list (vitamins, exercise) at /d/, the calendar of things to do on one day at /d/calendar, its history and statistics at /d/history
//         (it was called Health, at /h/, which now leads here)
// Each app is built with its prefix as Vite's base, so its assets, manifest and service worker
// live under that prefix too; that's what lets each one install as its own PWA.
//
// Files that exist (scripts/assets.mjs copies the builds into public/) are served by Cloudflare without running the
// Worker. Only the apps' own addresses come here, and get that app's index.html.

const APPS = [
  { prefix: '/', clientRoutes: /^\/$/ },
  { prefix: '/c/', clientRoutes: /^\/c\/(\d+)?$/ },
  { prefix: '/t/', clientRoutes: /^\/t\/(\d+(\/repeating)?|lists)?$/ },
  { prefix: '/s/', clientRoutes: /^\/s\/(history|trends)?$/ },
  { prefix: '/r/', clientRoutes: /^\/r\/(new|\d+(\/(cook|edit))?)?$/ },
  { prefix: '/b/', clientRoutes: /^\/b\/(computers)?$/ },
  { prefix: '/f/', clientRoutes: /^\/f\/(people|meals(\/(history|stats|catalog(\/\d+)?))?|devices(\/\d+)?|map(\/phone)?)?$/ },
  { prefix: '/d/', clientRoutes: /^\/d\/(calendar|history)?$/ },
];

/** The answer for a page of one of the apps; null when the address isn't one. */
export async function serveSite(req: Request, assets: Fetcher): Promise<Response | null> {
  if (req.method !== 'GET' && req.method !== 'HEAD') return null;
  const url = new URL(req.url);
  if (url.pathname === '/sw.js' || url.pathname === '/h/sw.js') return new Response(RETIRED_SW, { headers: { 'content-type': 'text/javascript', 'cache-control': 'no-cache' } });
  const old = /^\/h(?:\/(history)?)?$/.exec(url.pathname);
  if (old) return new Response(null, { status: 302, headers: { location: `/d/${old[1] ?? ''}` } });
  // An app's own address without the trailing slash.
  if (/^\/[ctsrbfd]$/.test(url.pathname)) return new Response(null, { status: 302, headers: { location: `${url.pathname}/` } });
  const app = APPS.find((a) => a.clientRoutes.test(url.pathname));
  if (!app) return null;
  const res = await assets.fetch(new Request(new URL(`${app.prefix}index.html`, url), { method: req.method, headers: req.headers }));
  const page = new Response(res.body, res);
  page.headers.set('cache-control', 'no-cache');
  return page;
}

// Before the split, Messages was a PWA at / with a service worker at /sw.js (scope /) that answered every
// page on the site with its cached app, including pages like /oauth/authorize. Phones that installed it
// still check /sw.js for updates; this replacement removes itself and its cache, then reloads open pages
// from the server. The apps' own workers (/c/sw.js, ...) and their caches are untouched.
// The same goes for /h/sw.js: Today was Health at /h/, and its worker would keep showing the old app there.
const RETIRED_SW = `// Retired: see worker/src/sites.ts.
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
