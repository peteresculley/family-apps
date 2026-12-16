import { accessIdentity } from './auth.js';
import type { App, Services } from './http.js';
import { esc, page } from './oauth.js';
import { noteUnlinkedLogin, userByEmail } from './store.js';

/** Where signing in may lead: one of the apps, or the page where an AI assistant asks to connect (never another site). */
export function safeNext(next: string | undefined): string {
  if (next && (/^\/[ctsrb]\/[\w/-]*$/.test(next) || /^\/oauth\/authorize\?[^#\\]*$/.test(next))) return next;
  return '/';
}

export function registerSignInRoutes(app: App, s: Services) {
  /**
   * The apps send people here when they aren't signed in. Cloudflare Access guards this path, so whoever arrives has
   * just signed in with it; they go on to ?next=. It is outside every app's service worker, so it is never cached.
   */
  app.get('/login', async (c) => {
    const who = await accessIdentity(s, c);
    if (!who) return page(c, 401, 'Can’t sign in', '<p>Cloudflare Access didn’t say who you are. Is it set up for this address?</p>');
    if (userByEmail(s.db, who.email)) return c.redirect(safeNext(c.req.query('next')));
    noteUnlinkedLogin(s.db, who.email);
    return page(
      c,
      403,
      'Not linked yet',
      `<p>You are signed in as <strong>${esc(who.email)}</strong>, but that isn’t linked to anyone here yet. Ask for it to be linked, then reload this page.</p>
       <p class="small"><a href="/cdn-cgi/access/logout">Sign in as someone else</a></p>`,
    );
  });
}
