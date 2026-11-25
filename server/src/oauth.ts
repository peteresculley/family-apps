import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { requirePerson, resolveUser } from './auth.js';
import type { DB } from './db.js';
import { issueOAuthTokens, listOAuthGrants, now, OAUTH_REFRESH_MS, randomToken, revokeOAuthGrants, sha256 } from './store.js';

// OAuth 2.1 authorization server for AI assistants (Claude, ChatGPT) connecting to /mcp
// (see mcp.ts) as one of the people here. The flow, as the MCP spec has it:
//   1. The assistant finds us via /.well-known/oauth-protected-resource and
//      /.well-known/oauth-authorization-server, then registers itself (POST /oauth/register).
//   2. It sends the person to /oauth/authorize. They sign in on the normal sign-in page if needed,
//      then click Allow on a consent page. We redirect back with a one-time code.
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

const baseUrl = (req: FastifyRequest) => `${req.protocol}://${req.host}`;
export const resourceMetadataUrl = (req: FastifyRequest) => `${baseUrl(req)}/.well-known/oauth-protected-resource/mcp`;

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const pkceS256 = (verifier: string) => crypto.createHash('sha256').update(verifier).digest('base64url');

interface ClientRow {
  id: string;
  name: string;
  redirect_uris: string;
}

type AuthorizeParams = Record<string, string | undefined>;

export function registerOAuthRoutes(app: FastifyInstance, db: DB) {
  // Token and consent requests are form-encoded.
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 16 * 1024 }, (_req, body, done) =>
    done(null, Object.fromEntries(new URLSearchParams(body as string))),
  );

  // ---------- discovery ----------

  const protectedResource = (req: FastifyRequest) => ({
    resource: `${baseUrl(req)}/mcp`,
    authorization_servers: [baseUrl(req)],
    bearer_methods_supported: ['header'],
    resource_name: 'Family apps (Messages, To-do, Sleep)',
  });
  app.get('/.well-known/oauth-protected-resource', async (req) => protectedResource(req));
  app.get('/.well-known/oauth-protected-resource/mcp', async (req) => protectedResource(req));

  app.get('/.well-known/oauth-authorization-server', async (req) => {
    const base = baseUrl(req);
    return {
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      authorization_response_iss_parameter_supported: true,
    };
  });

  // ---------- dynamic client registration (RFC 7591) ----------

  app.post<{ Body: { redirect_uris?: unknown; client_name?: unknown } }>(
    '/oauth/register',
    { config: { rateLimit: { max: 20, timeWindow: '1 hour' } } },
    async (req, reply) => {
      const uris = req.body?.redirect_uris;
      if (!Array.isArray(uris) || !uris.length || uris.length > 10 || !uris.every((u) => typeof u === 'string' && u.length <= 500))
        return reply.code(400).send({ error: 'invalid_redirect_uri', error_description: 'redirect_uris required' });
      const names = uris.map(redirectName);
      if (names.some((n) => n === null))
        return reply.code(400).send({
          error: 'invalid_redirect_uri',
          error_description: 'Only Claude and ChatGPT (or apps on this computer) can connect',
        });
      const id = randomToken();
      const t = now();
      db.prepare('INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)').run(
        id,
        names[0],
        JSON.stringify(uris),
        t,
      );
      return reply.code(201).header('cache-control', 'no-store').send({
        client_id: id,
        client_id_issued_at: Math.floor(t / 1000),
        client_name: typeof req.body?.client_name === 'string' ? req.body.client_name.slice(0, 100) : names[0],
        redirect_uris: uris,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      });
    },
  );

  // ---------- authorize (sign-in + consent) ----------

  const getClient = (id: string | undefined) =>
    id ? (db.prepare('SELECT * FROM oauth_clients WHERE id = ?').get(id) as ClientRow | undefined) : undefined;

  /**
   * Checks an authorization request. Problems with the client or redirect URI are shown on a page
   * (we mustn't redirect to an unverified URI); anything else is sent back to the client.
   */
  function checkAuthorize(req: FastifyRequest, p: AuthorizeParams) {
    const client = getClient(p.client_id);
    if (!client) return { page: 'This app isn’t registered. Try connecting again from Claude or ChatGPT.' } as const;
    const uris = JSON.parse(client.redirect_uris) as string[];
    const redirectUri = p.redirect_uri ?? (uris.length === 1 ? uris[0] : undefined);
    if (!redirectUri || !uris.includes(redirectUri)) return { page: 'The return address doesn’t match this app.' } as const;
    const back = (error: string, description: string) => ({ redirect: withParams(redirectUri, { error, error_description: description, state: p.state, iss: baseUrl(req) }) }) as const;
    if (p.response_type !== 'code') return back('unsupported_response_type', 'response_type must be code');
    if (!p.code_challenge || p.code_challenge_method !== 'S256') return back('invalid_request', 'PKCE with S256 is required');
    if (p.resource && !isOurResource(req, p.resource)) return back('invalid_target', 'Unknown resource');
    return { client, redirectUri } as const;
  }

  function isOurResource(req: FastifyRequest, resource: string) {
    const r = resource.replace(/\/+$/, '');
    return r === baseUrl(req) || r === `${baseUrl(req)}/mcp`;
  }

  /**
   * The signed-in person (browser session only), or null, with the anti-forgery token for their consent form.
   * The token is derived from the session, which another site can't read. (We can't rely on the Origin header:
   * with Caddy's Referrer-Policy: no-referrer, browsers send "Origin: null" on form posts.)
   */
  function sessionPerson(req: FastifyRequest) {
    const r = resolveUser(db, req);
    if (!r || r.method !== 'cookie' || r.user.is_bot) return null;
    return { user: r.user, csrf: sha256(`oauth-consent:${r.credentialHash}`) };
  }

  app.get<{ Querystring: AuthorizeParams }>('/oauth/authorize', async (req, reply) => {
    const check = checkAuthorize(req, req.query);
    if ('page' in check) return page(reply, 400, 'Can’t connect', `<p>${esc(check.page!)}</p>`);
    if ('redirect' in check) return reply.redirect(check.redirect!);
    const session = sessionPerson(req);
    // Not signed in: the normal sign-in page brings them back here afterwards.
    if (!session) return reply.redirect(`/?next=${encodeURIComponent(req.url)}`);
    const user = session.user;

    const hidden = Object.entries(req.query)
      .filter(([k, v]) => typeof v === 'string' && AUTHORIZE_FIELDS.has(k))
      .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v!)}">`)
      .join('');
    const name = esc(check.client.name);
    return page(
      reply,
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

  app.post<{ Body: AuthorizeParams & { decision?: string; csrf?: string } }>('/oauth/authorize', async (req, reply) => {
    const again = (status: number, title: string) => page(reply, status, title, '<p>Please start again from Claude or ChatGPT.</p>');
    // Only our own consent page may post here. A real cross-site Origin is refused outright; "null" is what
    // browsers send under our no-referrer policy, so the csrf token is what proves the form is ours.
    const origin = req.headers.origin;
    if (origin && origin !== 'null' && origin !== baseUrl(req)) return again(403, 'Can’t connect');
    const p = req.body ?? {};
    const session = sessionPerson(req);
    if (!session) return again(401, 'Signed out');
    const csrf = typeof p.csrf === 'string' ? p.csrf : '';
    if (csrf.length !== session.csrf.length || !crypto.timingSafeEqual(Buffer.from(csrf), Buffer.from(session.csrf)))
      return again(403, 'Can’t connect');
    const user = session.user;
    const check = checkAuthorize(req, p);
    if ('page' in check) return page(reply, 400, 'Can’t connect', `<p>${esc(check.page!)}</p>`);
    if ('redirect' in check) return reply.redirect(check.redirect!);
    const iss = baseUrl(req);
    if (p.decision !== 'allow')
      return reply.redirect(withParams(check.redirectUri, { error: 'access_denied', state: p.state, iss }));

    const code = randomToken();
    db.prepare(
      'INSERT INTO oauth_codes (code_hash, client_id, user_id, redirect_uri, challenge, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(sha256(code), check.client.id, user.id, check.redirectUri, p.code_challenge, now() + CODE_TTL_MS);
    return reply.redirect(withParams(check.redirectUri, { code, state: p.state, iss }));
  });

  // ---------- token ----------

  app.post<{ Body: Record<string, string | undefined> }>(
    '/oauth/token',
    { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
    async (req, reply) => {
      reply.header('cache-control', 'no-store');
      const b = req.body ?? {};
      const fail = (error: string, description: string, status = 400) =>
        reply.code(status).send({ error, error_description: description });
      const client = getClient(b.client_id);
      if (!client) return fail('invalid_client', 'Unknown client', 401);

      if (b.grant_type === 'authorization_code') {
        if (!b.code || !b.code_verifier) return fail('invalid_request', 'code and code_verifier required');
        if (b.resource && !isOurResource(req, b.resource)) return fail('invalid_target', 'Unknown resource');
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
        return {
          access_token: t.access,
          token_type: 'Bearer',
          expires_in: t.expiresIn,
          refresh_token: t.refresh,
          refresh_token_expires_in: OAUTH_REFRESH_MS / 1000,
        };
      }
    },
  );

  // ---------- connected apps, for the home page ----------

  const person = { preHandler: requirePerson(db) };
  app.get('/api/oauth/connections', person, async (req) => ({
    connections: listOAuthGrants(db, req.user!.id).map((g) => ({
      id: g.id,
      name: g.client_name,
      connectedAt: g.created_at,
      lastUsedAt: g.last_used_at,
    })),
  }));
  app.delete<{ Params: { id: string } }>('/api/oauth/connections/:id', person, async (req, reply) => {
    if (!revokeOAuthGrants(db, req.user!.id, Number(req.params.id))) return reply.code(404).send({ error: 'Not found' });
    return { ok: true };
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

function page(reply: FastifyReply, status: number, title: string, body: string) {
  return reply
    .code(status)
    .header('content-type', 'text/html; charset=utf-8')
    .header('cache-control', 'no-store')
    .header('x-frame-options', 'DENY')
    .header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'")
    .send(`<!doctype html><html lang="en"><head><meta charset="utf-8">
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
</style></head><body><main><h1>${esc(title)}</h1>${body}</main></body></html>`);
}
