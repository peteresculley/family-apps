import type { FastifyInstance, FastifyReply } from 'fastify';
import { requirePerson } from './auth.js';
import type { DB } from './db.js';
import { HttpError, now } from './store.js';

// Gigatron (gigatron.rs, an electronics shop in Serbia): lets a person's AI assistant search the shop, fill their
// cart and hand them a link to it. The shop runs on VTEX behind its own site (gigatron.rs); this talks to the same
// web APIs its pages use: VTEX ID and the Checkout API on secure.gigatron.rs, and the site's own /api/* on
// gigatron.rs. It is not an official API for customers, so it can change under us.
//
// - Login is by "access key": the shop emails a code, the person gives it to their assistant. No password is
//   stored; the shop's login cookies are (in gigatron_accounts), and when they expire they log in again. After the
//   code, the same hand-off a browser does (secure.gigatron.rs/headless-login/complete) logs in to gigatron.rs too.
// - The person's cart is the one gigatron.rs keeps for their account (/api/cart/saved), so it is the cart they see
//   on the site and in the app. A VTEX cart made here would be a separate one nobody sees.
// - Paying is never done here: every cart result carries `link`, the cart page on gigatron.rs, where the person
//   checks out and pays (card with 3-D Secure in their bank app). Nothing here can place an order. Delivery address,
//   delivery method and payment are left to the shop, which fills them in from the person's Gigatron profile. (Not
//   VTEX's own checkout pages: those are an untranslated leftover the site doesn't use.)

const BASE = 'https://secure.gigatron.rs';
const SHOP = 'https://gigatron.rs';
const HANDOFF = `${BASE}/headless-login/complete?env=production&path=%2F`;
const ACCOUNT = 'gigatron';
const AUTH_COOKIE = `VtexIdclientAutCookie_${ACCOUNT}`;
const USER_AGENT = 'Mozilla/5.0 (compatible; family-apps)';

export type Fetch = typeof fetch;

interface AccountRow {
  user_id: number;
  email: string | null;
  cookies: string;
  order_form_id: string | null;
  pending_email: string | null;
  pending_token: string | null;
  pending_cookies: string | null;
}

type Jar = Record<string, string>;

const NOT_LOGGED_IN = 'Not logged in to Gigatron, or the login expired. Log in again (an emailed code).';

// ---------- talking to the shop ----------

function cookieHeader(jar: Jar) {
  return Object.entries(jar)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

/** Takes in the cookies a response sets (an empty value, or an expiry in the past, removes one). */
function absorb(jar: Jar, res: Response) {
  for (const line of res.headers.getSetCookie?.() ?? []) {
    const [pair, ...attrs] = line.split(';');
    const eq = pair.indexOf('=');
    if (eq < 1) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    const expired = attrs.some((a) => {
      const [k, v] = a.split('=').map((s) => s.trim().toLowerCase());
      return (k === 'max-age' && Number(v) <= 0) || (k === 'expires' && Date.parse(v) < Date.now());
    });
    if (!value || expired) delete jar[name];
    else jar[name] = value;
  }
}

function shopClient(f: Fetch) {
  return async function call<T = any>(jar: Jar, method: 'GET' | 'POST', path: string, body?: { json?: object; form?: Record<string, string> }): Promise<T> {
    const headers: Record<string, string> = { 'user-agent': USER_AGENT, accept: 'application/json' };
    const cookies = cookieHeader(jar);
    if (cookies) headers.cookie = cookies;
    let payload: string | FormData | undefined;
    if (body?.json) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body.json);
    } else if (body?.form) {
      payload = new FormData();
      for (const [k, v] of Object.entries(body.form)) payload.append(k, v);
    }
    let res: Response;
    try {
      res = await f(path.startsWith('https://') ? path : BASE + path, { method, headers, body: payload, redirect: 'manual', signal: AbortSignal.timeout(20_000) });
    } catch {
      throw new HttpError(502, "Couldn't reach Gigatron. Try again in a moment.");
    }
    absorb(jar, res);
    const text = await res.text();
    let data: any = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      throw new HttpError(502, `Gigatron gave an unexpected answer (HTTP ${res.status})`);
    }
    if (res.status === 401 || res.status === 403) throw new HttpError(401, NOT_LOGGED_IN);
    if (!res.ok) {
      const why = data?.error?.message ?? data?.message ?? data?.Message ?? `HTTP ${res.status}`;
      throw new HttpError(502, `Gigatron refused: ${why}`);
    }
    return data as T;
  };
}

/**
 * Follows a page's redirects within *.gigatron.rs, keeping the cookies each step sets, like a browser does after
 * login (secure.gigatron.rs hands the login over to gigatron.rs this way).
 */
async function follow(f: Fetch, jar: Jar, url: string) {
  for (let i = 0; i < 8; i++) {
    let res: Response;
    try {
      const cookies = cookieHeader(jar);
      res = await f(url, { headers: { 'user-agent': USER_AGENT, ...(cookies && { cookie: cookies }) }, redirect: 'manual', signal: AbortSignal.timeout(20_000) });
    } catch {
      throw new HttpError(502, "Couldn't reach Gigatron. Try again in a moment.");
    }
    absorb(jar, res);
    await res.arrayBuffer().catch(() => undefined);
    const location = res.headers.get('location');
    if (res.status < 300 || res.status >= 400 || !location) return;
    const next = new URL(location, url);
    if (next.protocol !== 'https:' || !/(^|\.)gigatron\.rs$/.test(next.hostname)) return;
    url = next.href;
  }
}

/** When the shop's login cookie (a JWT) expires, in epoch ms; null when there is none or it can't be read. */
export function loginExpiry(jar: Jar): number | null {
  const token = jar[AUTH_COOKIE];
  if (!token) return null;
  try {
    const exp = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).exp;
    return typeof exp === 'number' ? exp * 1000 : null;
  } catch {
    return null;
  }
}

// ---------- results ----------

/** Prices from the shop are in para (1/100 dinar). */
const rsd = (para: number | null | undefined) =>
  para === null || para === undefined ? null : `${(para / 100).toLocaleString('sr-Latn-RS', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} RSD`;

/** The product's page on gigatron.rs, from VTEX's "/<slug>/p" (or a bare slug). */
const productPage = (detail: unknown) => {
  const slug = String(detail ?? '').replace(/^\//, '').replace(/\/p$/, '');
  return slug ? `${SHOP}/proizvod/${slug}` : null;
};

function cartOut(of: any) {
  const totals = Object.fromEntries((of.totalizers ?? []).map((t: any) => [t.id, t.value]));
  return {
    items: (of.items ?? []).map((i: any) => ({
      sku: String(i.id),
      name: i.name,
      productPage: productPage(i.detailUrl),
      quantity: i.quantity,
      price: rsd(i.sellingPrice ?? i.price),
      total: rsd((i.sellingPrice ?? i.price) * i.quantity),
      ...(i.availability && i.availability !== 'available' && { availability: i.availability }),
    })),
    itemsTotal: rsd(totals.Items ?? 0),
    shipping: rsd(totals.Shipping ?? 0),
    total: rsd(of.value ?? 0),
    ...((of.items ?? []).length > 0 && { link: `${SHOP}/korpa` }),
    ...(of.messages?.length && { shopMessages: of.messages.map((m: any) => m.text) }),
  };
}

// ---------- routes ----------

export function registerGigatronRoutes(app: FastifyInstance, db: DB, opts: { fetch?: Fetch } = {}) {
  const auth = { preHandler: requirePerson(db) };
  const f = opts.fetch ?? fetch;
  const shop = shopClient(f);

  /** Whether gigatron.rs (the site, not only the shop's API) sees this login. */
  async function siteLoggedIn(jar: Jar) {
    await shop(jar, 'POST', `${SHOP}/api/auth/bootstrap`);
    const session = await shop(jar, 'GET', `${SHOP}/api/session`);
    return session?.user?.status === 'ok' && session.user.data?.authenticated === true;
  }
  /** Logs in to gigatron.rs with the shop login, by the browser's hand-off when it isn't already. */
  async function siteLogin(jar: Jar) {
    if (await siteLoggedIn(jar)) return;
    await follow(f, jar, HANDOFF);
    if (!(await siteLoggedIn(jar))) {
      throw new HttpError(409, "gigatron.rs didn't accept the login, so the cart there can't be reached. Log in again (an emailed code); if this keeps happening, the shop has changed how login works.");
    }
  }
  const fail = (reply: FastifyReply, err: unknown) => {
    if (err instanceof HttpError) return reply.code(err.statusCode).send({ error: err.message });
    throw err;
  };

  const row = (userId: number) => db.prepare('SELECT * FROM gigatron_accounts WHERE user_id = ?').get(userId) as AccountRow | undefined;
  function ensureRow(userId: number) {
    db.prepare('INSERT OR IGNORE INTO gigatron_accounts (user_id, updated_at) VALUES (?, ?)').run(userId, now());
    return row(userId)!;
  }
  const save = (userId: number, fields: Partial<Omit<AccountRow, 'user_id'>>) => {
    const keys = Object.keys(fields);
    db.prepare(`UPDATE gigatron_accounts SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE user_id = ?`).run(
      ...keys.map((k) => (fields as any)[k]),
      now(),
      userId,
    );
  };

  function status(r: AccountRow | undefined) {
    const jar: Jar = r ? JSON.parse(r.cookies) : {};
    const expires = loginExpiry(jar);
    const loggedIn = !!expires && expires > Date.now();
    return {
      loggedIn,
      email: loggedIn ? r!.email : null,
      loginExpiresAt: loggedIn ? expires : null,
      waitingForCode: !!r?.pending_token,
    };
  }

  /** A logged-in session: its cookie jar, saved back after each use (the shop refreshes cookies). */
  function session(userId: number) {
    const r = row(userId);
    if (!r || !status(r).loggedIn) throw new HttpError(401, NOT_LOGGED_IN);
    const jar: Jar = JSON.parse(r.cookies);
    return { r, jar, persist: (fields: Partial<AccountRow> = {}) => save(userId, { cookies: JSON.stringify(jar), ...fields }) };
  }

  /**
   * The person's cart (VTEX "orderForm"): the one gigatron.rs keeps for their account, so it is the cart they see
   * on the site. When the account has none yet, a new one becomes it.
   */
  async function cart(s: ReturnType<typeof session>) {
    await siteLogin(s.jar);
    const saved: string | null = (await shop(s.jar, 'GET', `${SHOP}/api/cart/saved`))?.orderFormId ?? null;
    // No account cart yet: the one made here before (if any) becomes it, else a new one.
    const id = saved ?? s.r.order_form_id;
    const path = id ? `/api/checkout/pub/orderForm/${encodeURIComponent(id)}` : '/api/checkout/pub/orderForm?forceNewCart=true';
    const of = await shop(s.jar, 'GET', path);
    if (!saved && of.orderFormId) await shop(s.jar, 'POST', `${SHOP}/api/cart/saved`, { json: { orderFormId: of.orderFormId } });
    if (!of.loggedIn) {
      // The login cookie is still valid but the shop doesn't tie this cart to the account: start a fresh cart next time.
      s.persist({ order_form_id: null });
      throw new HttpError(409, "Gigatron didn't link the cart to your account. Try again; if it keeps happening, log in again.");
    }
    s.persist({ order_form_id: of.orderFormId });
    s.r.order_form_id = of.orderFormId;
    return of;
  }


  // ----- account -----

  app.get('/api/gigatron', auth, async (req) => status(row(req.user!.id)));

  // Step 1: the shop emails a code to `email`.
  app.post<{ Body: { email?: unknown } }>('/api/gigatron/login', { ...auth, config: { rateLimit: { max: 10, timeWindow: '1 hour' } } }, async (req, reply) => {
    try {
      const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new HttpError(400, 'Give the email address of your Gigatron account');
      const jar: Jar = {};
      const q = `scope=${ACCOUNT}&accountName=${ACCOUNT}&returnUrl=%2F&callbackUrl=%2F`;
      const start = await shop(jar, 'GET', `/api/vtexid/pub/authentication/start?${q}`);
      if (!start.authenticationToken) throw new HttpError(502, 'Gigatron did not start a login');
      await shop(jar, 'POST', `/api/vtexid/pub/authentication/accesskey/send?scope=${ACCOUNT}`, {
        form: { authenticationToken: start.authenticationToken, email },
      });
      ensureRow(req.user!.id);
      save(req.user!.id, { pending_email: email, pending_token: start.authenticationToken, pending_cookies: JSON.stringify(jar) });
      return { sent: true, email };
    } catch (err) {
      return fail(reply, err);
    }
  });

  // Step 2: the code from that email.
  app.post<{ Body: { code?: unknown } }>('/api/gigatron/login/code', { ...auth, config: { rateLimit: { max: 10, timeWindow: '10 minutes' } } }, async (req, reply) => {
    try {
      const code = typeof req.body?.code === 'string' ? req.body.code.replace(/\s/g, '') : '';
      const r = row(req.user!.id);
      if (!r?.pending_token || !r.pending_email) throw new HttpError(400, 'Start the login first (with your email address)');
      if (!code) throw new HttpError(400, 'Give the code from the email');
      const jar: Jar = JSON.parse(r.pending_cookies ?? '{}');
      const res = await shop(jar, 'POST', `/api/vtexid/pub/authentication/accesskey/validate?scope=${ACCOUNT}`, {
        form: { authenticationToken: r.pending_token, login: r.pending_email, accessKey: code },
      });
      if (res.authStatus !== 'Success') {
        throw new HttpError(400, res.authStatus === 'WrongCredentials' ? 'That code is wrong or expired' : `Gigatron didn't accept the login (${res.authStatus})`);
      }
      for (const c of [res.authCookie, res.accountAuthCookie]) if (c?.Name && c?.Value) jar[c.Name] = c.Value;
      if (!loginExpiry(jar)) throw new HttpError(502, 'Gigatron accepted the code but gave no login');
      await siteLogin(jar);
      save(req.user!.id, {
        email: r.pending_email,
        cookies: JSON.stringify(jar),
        // Another account's cart is not this one's.
        ...(r.email !== r.pending_email && { order_form_id: null }),
        pending_email: null,
        pending_token: null,
        pending_cookies: null,
      });
      return status(row(req.user!.id));
    } catch (err) {
      return fail(reply, err);
    }
  });

  // Forget the login here (the cart stays in the shop account).
  app.delete('/api/gigatron/login', auth, async (req) => {
    if (row(req.user!.id)) save(req.user!.id, { cookies: '{}', pending_email: null, pending_token: null, pending_cookies: null });
    return status(row(req.user!.id));
  });

  // ----- shopping -----

  app.get<{ Querystring: { q?: string } }>('/api/gigatron/search', auth, async (req, reply) => {
    try {
      const q = (req.query.q ?? '').trim();
      if (!q || q.length > 200) throw new HttpError(400, 'Give something to search for');
      const res = await shop({}, 'GET', `/api/io/_v/api/intelligent-search/product_search/?query=${encodeURIComponent(q)}&count=10&locale=sr-Latn-RS`);
      return {
        found: res.recordsFiltered ?? 0,
        products: (res.products ?? []).flatMap((p: any) =>
          (p.items ?? []).map((i: any) => {
            const offer = i.sellers?.find((s: any) => s.sellerDefault)?.commertialOffer ?? i.sellers?.[0]?.commertialOffer ?? {};
            return {
              sku: String(i.itemId),
              name: p.items.length > 1 ? `${p.productName} – ${i.name}` : p.productName,
              productPage: productPage(p.linkText),
              brand: p.brand,
              price: offer.Price ? rsd(Math.round(offer.Price * 100)) : null,
              ...(offer.ListPrice > offer.Price && { listPrice: rsd(Math.round(offer.ListPrice * 100)) }),
              available: (offer.AvailableQuantity ?? 0) > 0,
            };
          }),
        ),
      };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get('/api/gigatron/cart', auth, async (req, reply) => {
    try {
      const s = session(req.user!.id);
      return { ...status(s.r), cart: cartOut(await cart(s)) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  // Add `quantity` of a product (by its sku) to the cart.
  app.post<{ Body: { sku?: unknown; quantity?: unknown } }>('/api/gigatron/cart/items', auth, async (req, reply) => {
    try {
      const sku = String(req.body?.sku ?? '').trim();
      const quantity = req.body?.quantity === undefined ? 1 : Number(req.body.quantity);
      if (!/^\d+$/.test(sku)) throw new HttpError(400, 'Give the product sku (from a search)');
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) throw new HttpError(400, 'quantity must be 1–99');
      const s = session(req.user!.id);
      let of = await cart(s);
      const id = encodeURIComponent(of.orderFormId);
      const index = (of.items ?? []).findIndex((i: any) => String(i.id) === sku);
      if (index >= 0) {
        of = await shop(s.jar, 'POST', `/api/checkout/pub/orderForm/${id}/items/update`, {
          json: { orderItems: [{ index, quantity: of.items[index].quantity + quantity }] },
        });
      } else {
        const [product] = await shop(s.jar, 'GET', `/api/catalog_system/pub/products/search?fq=skuId:${sku}`);
        const item = product?.items?.find((i: any) => String(i.itemId) === sku);
        if (!item) throw new HttpError(404, `No product with sku ${sku} at Gigatron`);
        const seller = item.sellers?.find((x: any) => x.sellerDefault) ?? item.sellers?.[0];
        of = await shop(s.jar, 'POST', `/api/checkout/pub/orderForm/${id}/items`, {
          json: { orderItems: [{ id: sku, quantity, seller: String(seller?.sellerId ?? '1') }] },
        });
        if (!(of.items ?? []).some((i: any) => String(i.id) === sku)) {
          const why = (of.messages ?? []).map((m: any) => m.text).join(' ');
          throw new HttpError(409, `Gigatron didn't add it to the cart${why ? `: ${why}` : ''}`);
        }
      }
      s.persist();
      return { cart: cartOut(of) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  // Remove products from the cart: those given by sku, or everything with `all`.
  app.post<{ Body: { skus?: unknown; all?: unknown } }>('/api/gigatron/cart/remove', auth, async (req, reply) => {
    try {
      const all = req.body?.all === true;
      const skus = Array.isArray(req.body?.skus) ? [...new Set(req.body.skus.map((x) => String(x).trim()))] : [];
      if (!all && (!skus.length || skus.length > 100 || skus.some((x) => !/^\d+$/.test(x)))) {
        throw new HttpError(400, 'Give the skus to remove (from the cart), or all to empty it');
      }
      const s = session(req.user!.id);
      let of = await cart(s);
      const items: any[] = of.items ?? [];
      const doomed = items.flatMap((i, index) => (all || skus.includes(String(i.id)) ? [{ index, quantity: 0, sku: String(i.id), name: i.name }] : []));
      const notInCart = all ? [] : skus.filter((x) => !items.some((i) => String(i.id) === x));
      if (doomed.length) {
        of = await shop(s.jar, 'POST', `/api/checkout/pub/orderForm/${encodeURIComponent(of.orderFormId)}/items/update`, {
          json: { orderItems: doomed.map(({ index, quantity }) => ({ index, quantity })) },
        });
        s.persist();
      }
      return { removed: doomed.map(({ sku, name }) => ({ sku, name })), ...(notInCart.length && { notInCart }), cart: cartOut(of) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  // Set how many of a product are in the cart; 0 removes it.
  app.post<{ Params: { sku: string }; Body: { quantity?: unknown } }>('/api/gigatron/cart/items/:sku', auth, async (req, reply) => {
    try {
      const quantity = Number(req.body?.quantity);
      if (!Number.isInteger(quantity) || quantity < 0 || quantity > 99) throw new HttpError(400, 'quantity must be 0–99');
      const s = session(req.user!.id);
      let of = await cart(s);
      const index = (of.items ?? []).findIndex((i: any) => String(i.id) === req.params.sku);
      if (index < 0) throw new HttpError(404, 'That product is not in the cart');
      of = await shop(s.jar, 'POST', `/api/checkout/pub/orderForm/${encodeURIComponent(of.orderFormId)}/items/update`, {
        json: { orderItems: [{ index, quantity }] },
      });
      s.persist();
      return { cart: cartOut(of) };
    } catch (err) {
      return fail(reply, err);
    }
  });
}
