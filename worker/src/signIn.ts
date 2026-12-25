import { getCookie } from 'hono/cookie';
import { accessIdentity, accessUser, requireHuman, SESSION_COOKIE, setSessionCookie } from './auth.js';
import { readBody, type App, type Ctx, type Services } from './http.js';
import { esc, page } from './oauth.js';
import { createSession, deleteSession, noteUnlinkedLogin, sha256, signOutEverywhere, userByEmail } from './store.js';

/** Where signing in may lead: one of the apps, or the page where an AI assistant asks to connect (never another site). */
export function safeNext(next: string | undefined): string {
  if (next && (/^\/[ctsrbfd]\/[\w/-]*$/.test(next) || /^\/oauth\/authorize\?[^#\\]*$/.test(next))) return next;
  return '/';
}

/** Makes Access forget the person (in all their browsers), then goes on to `path` here. */
const accessLogout = (c: Ctx, path: string) => `/cdn-cgi/access/logout?returnTo=${encodeURIComponent(new URL(path, c.req.url).href)}`;

export function registerSignInRoutes(app: App, s: Services) {
  /**
   * The apps send people here when they aren't signed in. Cloudflare Access guards this path, so whoever arrives has
   * signed in with it. They get a session of ours, which keeps them signed in for as long as they use the apps, and go on
   * to ?next=. It is outside every app's service worker, so it is never cached.
   */
  app.get('/login', async (c) => {
    c.header('cache-control', 'no-store');
    const who = await accessIdentity(s, c);
    if (!who) return page(c, 401, 'Can’t sign in', '<p>Cloudflare Access didn’t say who you are. Is it set up for this address?</p>');
    const next = safeNext(c.req.query('next'));
    const user = accessUser(s, who);
    if (user) {
      const old = getCookie(c, SESSION_COOKIE);
      if (old) deleteSession(s.db, sha256(old));
      setSessionCookie(c, createSession(s.db, user.id, c.req.header('user-agent') ?? ''));
      return c.redirect(next);
    }
    // Signed out everywhere since: Access has to forget this browser too, then ask who it is.
    if (userByEmail(s.db, who.email)) return c.redirect(accessLogout(c, `/login?next=${encodeURIComponent(next)}`));
    noteUnlinkedLogin(s.db, who.email);
    return page(
      c,
      403,
      'Not linked yet',
      `<p>You are signed in as <strong>${esc(who.email)}</strong>, but that isn’t linked to anyone here yet. Ask for it to be linked, then reload this page.</p>
       <p class="small"><a href="/cdn-cgi/access/logout">Sign in as someone else</a></p>`,
    );
  });

  /**
   * Signs out this device, or with {everywhere: true} all of this person's browsers and Android apps. The page then goes to
   * Access's own sign-out (web/shared/api.ts). Assistants, helpers and a phone's location reports have keys of their own.
   */
  app.post('/api/sign-out', requireHuman(s), async (c) => {
    const { everywhere } = await readBody(c);
    const { id } = c.var.user;
    if (everywhere === true) {
      signOutEverywhere(s.db, id);
      s.hub.disconnect(id, 'cookie');
    } else {
      const session = sha256(getCookie(c, SESSION_COOKIE) ?? '');
      deleteSession(s.db, session);
      s.hub.disconnect(id, 'cookie', session);
    }
    setSessionCookie(c, null);
    return c.json({ ok: true });
  });
}
