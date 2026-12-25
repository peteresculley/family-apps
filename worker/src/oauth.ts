import crypto from 'node:crypto';
import { accessIdentity, accessUser, requirePerson } from './auth.js';
import { notFound, rateLimit, readBody, type App, type Ctx, type Services } from './http.js';
import { HttpError, issueOAuthTokens, listOAuthGrants, now, OAUTH_REFRESH_MS, randomToken, revokeOAuthGrants, sha256 } from './store.js';

// OAuth 2.1 authorization server for AI assistants (Claude, ChatGPT) connecting to /mcp
// (see mcp.ts) as one of the people here. The flow, as the MCP spec has it:
//   1. The assistant finds us via /.well-known/oauth-protected-resource and
//      /.well-known/oauth-authorization-server, then registers itself (POST /oauth/register).
//   2. It sends the person to /oauth/authorize. Cloudflare Access signs them in there if needed, then they
//      click Allow on a consent page. We redirect back with a one-time code.
//   3. The assistant swaps the code (with its PKCE verifier) for access + refresh tokens at /oauth/token.
// The tokens act as that person, with the same access they have in the apps.

const CODE_TTL_MS = 10 * 60 * 1000;

/** Where an assistant may send people back to, and the name shown on the consent page for it. */
const KNOWN_REDIRECT_HOSTS: Record<string, string> = {
  'claude.ai': 'Claude',
  'claude.com': 'Claude',
  'chatgpt.com': 'ChatGPT',
};
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The name to show for a redirect URI, or null if we don't allow it. Loopback is for tools on your own computer. */
export function redirectName(uri: string): string | null {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return null;
  }
  if (u.hash || u.username || u.password) return null;
  if (u.protocol === 'https:' && KNOWN_REDIRECT_HOSTS[u.hostname]) return KNOWN_REDIRECT_HOSTS[u.hostname];
  if ((u.protocol === 'http:' || u.protocol === 'https:') && LOOPBACK.has(u.hostname)) return 'An app on your computer';
  return null;
}

const baseUrl = (c: Ctx) => new URL(c.req.url).origin;
export const resourceMetadataUrl = (c: Ctx) => `${baseUrl(c)}/.well-known/oauth-protected-resource/mcp`;

export const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const pkceS256 = (verifier: string) => crypto.createHash('sha256').update(verifier).digest('base64url');

interface ClientRow {
  id: string;
  name: string;
  redirect_uris: string;
}

type AuthorizeParams = Record<string, string | undefined>;

export function registerOAuthRoutes(app: App, s: Services) {
  const { db, hub } = s;

  /** Token and consent requests are form-encoded. */
  async function readFields(c: Ctx): Promise<Record<string, string | undefined>> {
    const text = await c.req.text();
    if (text.length > 16 * 1024) throw new HttpError(413, 'Too large');
    return Object.fromEntries(new URLSearchParams(text));
  }

  // ---------- discovery ----------

  const protectedResource = (c: Ctx) => ({
    resource: `${baseUrl(c)}/mcp`,
    authorization_servers: [baseUrl(c)],
    bearer_methods_supported: ['header'],
    resource_name: 'Family apps (Messages, To-do, Sleep)',
  });
  app.get('/.well-known/oauth-protected-resource', (c) => c.json(protectedResource(c)));
  app.get('/.well-known/oauth-protected-resource/mcp', (c) => c.json(protectedResource(c)));

  app.get('/.well-known/oauth-authorization-server', (c) => {
    const base = baseUrl(c);
    return c.json({
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      authorization_response_iss_parameter_supported: true,
    });
  });

  // ---------- dynamic client registration (RFC 7591) ----------

  app.post(
    '/oauth/register',
    rateLimit(20, '1 hour'),
    async (c) => {
      const body = await readBody<{ redirect_uris?: unknown; client_name?: unknown }>(c);
      const uris = body.redirect_uris;
      if (!Array.isArray(uris) || !uris.length || uris.length > 10 || !uris.every((u) => typeof u === 'string' && u.length <= 500))
        return c.json({ error: 'invalid_redirect_uri', error_description: 'redirect_uris required' }, 400);
      const names = uris.map(redirectName);
      if (names.some((n) => n === null))
        return c.json({
          error: 'invalid_redirect_uri',
          error_description: 'Only Claude and ChatGPT (or apps on this computer) can connect',
        }, 400);
      const id = randomToken();
      const t = now();
      db.prepare('INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)').run(
        id,
        names[0],
        JSON.stringify(uris),
        t,
      );
      return c.json({
        client_id: id,
        client_id_issued_at: Math.floor(t / 1000),
        client_name: typeof body.client_name === 'string' ? body.client_name.slice(0, 100) : names[0],
        redirect_uris: uris,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }, 201, { 'cache-control': 'no-store' });
    },
  );

  // ---------- authorize (sign-in + consent) ----------

  const getClient = (id: string | undefined) =>
    id ? (db.prepare('SELECT * FROM oauth_clients WHERE id = ?').get(id) as ClientRow | undefined) : undefined;

  /**
   * Checks an authorization request. Problems with the client or redirect URI are shown on a page
   * (we mustn't redirect to an unverified URI); anything else is sent back to the client.
   */
  function checkAuthorize(c: Ctx, p: AuthorizeParams) {
    const client = getClient(p.client_id);
    if (!client) return { page: 'This app isn’t registered. Try connecting again from Claude or ChatGPT.' } as const;
    const uris = JSON.parse(client.redirect_uris) as string[];
    const redirectUri = p.redirect_uri ?? (uris.length === 1 ? uris[0] : undefined);
    if (!redirectUri || !uris.includes(redirectUri)) return { page: 'The return address doesn’t match this app.' } as const;
    const back = (error: string, description: string) => ({ redirect: withParams(redirectUri, { error, error_description: description, state: p.state, iss: baseUrl(c) }) }) as const;
    if (p.response_type !== 'code') return back('unsupported_response_type', 'response_type must be code');
    if (!p.code_challenge || p.code_challenge_method !== 'S256') return back('invalid_request', 'PKCE with S256 is required');
    if (p.resource && !isOurResource(c, p.resource)) return back('invalid_target', 'Unknown resource');
    return { client, redirectUri } as const;
  }

  function isOurResource(c: Ctx, resource: string) {
    const r = resource.replace(/\/+$/, '');
    return r === baseUrl(c) || r === `${baseUrl(c)}/mcp`;
  }

  /**
   * The person Access signed in (it guards this page; our own longer session isn't enough here), or null, with the anti-forgery token for their consent form.
   * The token is derived from the Access token, which another site can't read. (We can't rely on the Origin header:
   * with our Referrer-Policy: no-referrer, browsers send "Origin: null" on form posts.)
   */
  async function sessionPerson(c: Ctx) {
    const who = await accessIdentity(s, c);
    const user = who && accessUser(s, who);
    return user ? { user, csrf: sha256(`oauth-consent:${who.credentialHash}`) } : null;
  }

  app.get('/oauth/authorize', async (c) => {
    const query: AuthorizeParams = c.req.query();
    const check = checkAuthorize(c, query);
    if ('page' in check) return page(c, 400, 'Can’t connect', `<p>${esc(check.page!)}</p>`);
    if ('redirect' in check) return c.redirect(check.redirect!);
    const session = await sessionPerson(c);
    // Access signs people in before they get here, so this is someone we don't know, or who signed out everywhere since: /login sorts it out.
    const { pathname, search } = new URL(c.req.url);
    if (!session) return c.redirect(`/login?next=${encodeURIComponent(pathname + search)}`);
    const user = session.user;

    const hidden = Object.entries(query)
      .filter(([k, v]) => typeof v === 'string' && AUTHORIZE_FIELDS.has(k))
      .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v!)}">`)
      .join('');
    const name = esc(check.client.name);
    return page(
      c,
      200,
      `Connect ${check.client.name}?`,
      `<p><strong>${name}</strong> wants to use your <strong>Messages, To-do and Sleep</strong> apps as
       <strong>${esc(user.display_name)}</strong>. It will be able to read and change them, and send messages as you.</p>
       <form method="post" action="/oauth/authorize">${hidden}<input type="hidden" name="csrf" value="${session.csrf}">
         <button name="decision" value="allow" class="primary">Allow</button>
         <button name="decision" value="deny">Cancel</button>
       </form>
       <p class="small">You can disconnect any time from the home page.</p>`,
    );
  });

  app.post('/oauth/authorize', async (c) => {
    const again = (status: 401 | 403, title: string) => page(c, status, title, '<p>Please start again from Claude or ChatGPT.</p>');
    // Only our own consent page may post here. A real cross-site Origin is refused outright; "null" is what
    // browsers send under our no-referrer policy, so the csrf token is what proves the form is ours.
    const origin = c.req.header('origin');
    if (origin && origin !== 'null' && origin !== baseUrl(c)) return again(403, 'Can’t connect');
    const p = await readFields(c);
    const session = await sessionPerson(c);
    if (!session) return again(401, 'Signed out');
    const csrf = typeof p.csrf === 'string' ? p.csrf : '';
    if (csrf.length !== session.csrf.length || !crypto.timingSafeEqual(Buffer.from(csrf), Buffer.from(session.csrf)))
      return again(403, 'Can’t connect');
    const user = session.user;
    const check = checkAuthorize(c, p);
    if ('page' in check) return page(c, 400, 'Can’t connect', `<p>${esc(check.page!)}</p>`);
    if ('redirect' in check) return c.redirect(check.redirect!);
    const iss = baseUrl(c);
    if (p.decision !== 'allow')
      return c.redirect(withParams(check.redirectUri, { error: 'access_denied', state: p.state, iss }));

    const code = randomToken();
    db.prepare(
      'INSERT INTO oauth_codes (code_hash, client_id, user_id, redirect_uri, challenge, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(sha256(code), check.client.id, user.id, check.redirectUri, p.code_challenge, now() + CODE_TTL_MS);
    return c.redirect(withParams(check.redirectUri, { code, state: p.state, iss }));
  });

  // ---------- token ----------

  app.post(
    '/oauth/token',
    rateLimit(60, '1 minute'),
    async (c) => {
      c.header('cache-control', 'no-store');
      const b = await readFields(c);
      const fail = (error: string, description: string, status: 400 | 401 = 400) => c.json({ error, error_description: description }, status);
      const client = getClient(b.client_id);
      if (!client) return fail('invalid_client', 'Unknown client', 401);

      if (b.grant_type === 'authorization_code') {
        if (!b.code || !b.code_verifier) return fail('invalid_request', 'code and code_verifier required');
        if (b.resource && !isOurResource(c, b.resource)) return fail('invalid_target', 'Unknown resource');
        const h = sha256(b.code);
        const row = db.prepare('SELECT * FROM oauth_codes WHERE code_hash = ?').get(h) as
          | { client_id: string; user_id: number; redirect_uri: string; challenge: string; expires_at: number }
          | undefined;
        // Codes are single use, whatever happens next.
        db.prepare('DELETE FROM oauth_codes WHERE code_hash = ?').run(h);
        if (!row || row.expires_at < now() || row.client_id !== client.id) return fail('invalid_grant', 'Invalid or expired code');
        if (b.redirect_uri && b.redirect_uri !== row.redirect_uri) return fail('invalid_grant', 'redirect_uri mismatch');
        if (pkceS256(b.code_verifier) !== row.challenge) return fail('invalid_grant', 'PKCE verification failed');
        const t = now();
        const grantId = Number(
          db
            .prepare('INSERT INTO oauth_grants (client_id, user_id, created_at, last_used_at) VALUES (?, ?, ?, ?)')
            .run(client.id, row.user_id, t, t).lastInsertRowid,
        );
        return tokenResponse(grantId);
      }

      if (b.grant_type === 'refresh_token') {
        if (!b.refresh_token) return fail('invalid_request', 'refresh_token required');
        const h = sha256(b.refresh_token);
        const row = db
          .prepare(
            `SELECT t.grant_id, t.expires_at, g.client_id FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id
              JOIN users u ON u.id = g.user_id
             WHERE t.token_hash = ? AND t.kind = 'refresh' AND u.disabled_at IS NULL`,
          )
          .get(h) as { grant_id: number; expires_at: number; client_id: string } | undefined;
        if (!row || row.expires_at < now() || row.client_id !== client.id) return fail('invalid_grant', 'Invalid or expired refresh token');
        // Rotate: the old refresh token is spent.
        db.prepare('DELETE FROM oauth_tokens WHERE token_hash = ?').run(h);
        db.prepare('UPDATE oauth_grants SET last_used_at = ? WHERE id = ?').run(now(), row.grant_id);
        return tokenResponse(row.grant_id);
      }

      return fail('unsupported_grant_type', 'Use authorization_code or refresh_token');

      function tokenResponse(grantId: number) {
        const t = issueOAuthTokens(db, grantId);
        return c.json({
          access_token: t.access,
          token_type: 'Bearer',
          expires_in: t.expiresIn,
          refresh_token: t.refresh,
          refresh_token_expires_in: OAUTH_REFRESH_MS / 1000,
        });
      }
    },
  );

  // ---------- connected apps, for the home page ----------

  const person = requirePerson(s);
  app.get('/api/oauth/connections', person, (c) => c.json({
    connections: listOAuthGrants(db, c.var.user.id).map((g) => ({
      id: g.id,
      name: g.client_name,
      connectedAt: g.created_at,
      lastUsedAt: g.last_used_at,
    })),
  }));
  app.delete('/api/oauth/connections/:id', person, (c) => {
    if (!revokeOAuthGrants(db, c.var.user.id, Number(c.req.param('id')))) return notFound(c);
    hub.disconnect(c.var.user.id, 'oauth');
    return c.json({ ok: true });
  });
}

const AUTHORIZE_FIELDS = new Set([
  'response_type',
  'client_id',
  'redirect_uri',
  'code_challenge',
  'code_challenge_method',
  'state',
  'scope',
  'resource',
]);

function withParams(uri: string, params: Record<string, string | undefined>) {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, v);
  return u.toString();
}

/** A plain page of our own (consent, sign-in problems). `body` is HTML. */
export function page(c: Ctx, status: 200 | 400 | 401 | 403, title: string, body: string) {
  c.header('cache-control', 'no-store');
  c.header('x-frame-options', 'DENY');
  c.header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'");
  return c.html(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: Canvas; }
  main { max-width: 380px; padding: 24px; line-height: 1.45; }
  h1 { font-size: 1.4rem; margin: 0 0 12px; }
  form { display: flex; gap: 10px; margin: 20px 0 8px; }
  button { flex: 1; font: inherit; font-weight: 600; padding: 12px; border-radius: 999px; border: 1px solid #8884; background: none; color: inherit; cursor: pointer; }
  button.primary { background: #2563eb; border-color: #2563eb; color: #fff; }
  .small { font-size: 0.85rem; opacity: 0.7; }
</style></head><body><main><h1>${esc(title)}</h1>${body}</main></body></html>`, status);
}
