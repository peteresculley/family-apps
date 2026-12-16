/**
 * A stand-in for gigatron.rs (VTEX): login by emailed code (123456), the hand-off that logs in to the site too,
 * product search, one cart, and the site's record of which cart is the account's. `attachments` records any change
 * to the cart's delivery or payment data, which the tools leave to the shop.
 */
export function fakeGigatron() {
  const jwt = `h.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 86_400 })).toString('base64url')}.s`;
  const products: Record<string, { name: string; price: number; slug: string }> = {
    '111': { name: 'USB kabl 2m', price: 149_900, slug: 'usb-kabl-2m' },
    '222': { name: 'Miš bežični', price: 299_900, slug: 'mis-bezicni' },
  };
  const state = {
    sentTo: [] as string[],
    /** The cart gigatron.rs shows for the account. */
    savedCart: null as string | null,
    /** The site refuses the hand-off (as if the shop changed how login works). */
    siteRefuses: false,
    items: [] as { id: string; quantity: number }[],
    attachments: [] as string[],
  };
  const orderForm = (loggedIn: boolean) => ({
    orderFormId: 'of1',
    loggedIn,
    value: state.items.reduce((n, i) => n + products[i.id].price * i.quantity, 0),
    items: state.items.map((i) => ({ id: i.id, name: products[i.id].name, quantity: i.quantity, price: products[i.id].price, sellingPrice: products[i.id].price, detailUrl: `/${products[i.id].slug}/p`, availability: 'available' })),
    totalizers: [{ id: 'Items', value: state.items.reduce((n, i) => n + products[i.id].price * i.quantity, 0) }],
    messages: [],
  });
  const json = (body: unknown, setCookie?: string) =>
    new Response(JSON.stringify(body), { headers: [['content-type', 'application/json'], ...(setCookie ? [['set-cookie', setCookie]] : [])] as [string, string][] });

  const fetch = async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const cookie = String((init.headers as any)?.cookie ?? '');
    const loggedIn = cookie.includes(`VtexIdclientAutCookie_gigatron=${jwt}`);
    const onSite = cookie.includes('site_auth=yes');
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body instanceof FormData ? Object.fromEntries(init.body) : {};
    const p = url.pathname;
    const redirect = (location: string, setCookie?: string) =>
      new Response(null, { status: 302, headers: [['location', location], ...(setCookie ? [['set-cookie', setCookie]] : [])] as [string, string][] });
    if (url.hostname === 'gigatron.rs') {
      if (p === '/api/auth/handoff') return url.searchParams.get('t') === 'ok' && !state.siteRefuses ? redirect('/', 'site_auth=yes; Path=/; Domain=.gigatron.rs') : redirect('/');
      if (p === '/') return new Response('<html></html>');
      if (p === '/api/auth/bootstrap') return json({ status: 'ok' });
      if (p === '/api/session') return json({ user: { status: 'ok', data: { authenticated: onSite } } });
      if (p === '/api/cart/saved') {
        if (!onSite) return json({ orderFormId: null });
        if (init.method === 'POST') state.savedCart = body.orderFormId;
        return json({ orderFormId: state.savedCart });
      }
      return new Response('{}', { status: 404 });
    }
    if (p === '/headless-login/complete') return redirect(`https://gigatron.rs/api/auth/handoff?t=${loggedIn ? 'ok' : 'no'}`);
    if (p === '/api/vtexid/pub/authentication/start') return json({ authenticationToken: 'tok1' }, '_vss=v1; Path=/');
    if (p === '/api/vtexid/pub/authentication/accesskey/send') {
      if (body.authenticationToken !== 'tok1' || !cookie.includes('_vss=v1')) return json({ error: 'bad' });
      state.sentTo.push(body.email);
      return json({});
    }
    if (p === '/api/vtexid/pub/authentication/accesskey/validate') {
      if (body.accessKey !== '123456' || body.authenticationToken !== 'tok1' || !cookie.includes('_vss=v1')) return json({ authStatus: 'WrongCredentials' });
      return json({ authStatus: 'Success', authCookie: { Name: 'VtexIdclientAutCookie_gigatron', Value: jwt } });
    }
    if (p.startsWith('/api/io/_v/api/intelligent-search/product_search')) {
      const q = url.searchParams.get('query')!;
      const hits = Object.entries(products).filter(([, v]) => v.name.toLowerCase().includes(q.toLowerCase()));
      return json({
        recordsFiltered: hits.length,
        products: hits.map(([id, v]) => ({
          productName: v.name,
          brand: 'X',
          linkText: v.slug,
          items: [{ itemId: id, name: v.name, sellers: [{ sellerId: '1', sellerDefault: true, commertialOffer: { Price: v.price / 100, ListPrice: v.price / 100, AvailableQuantity: 5 } }] }],
        })),
      });
    }
    if (p === '/api/catalog_system/pub/products/search') {
      const id = url.searchParams.get('fq')!.replace('skuId:', '');
      return json(products[id] ? [{ items: [{ itemId: id, sellers: [{ sellerId: '1', sellerDefault: true }] }] }] : []);
    }
    if (p === '/api/checkout/pub/orderForm' || p === '/api/checkout/pub/orderForm/of1') return json(orderForm(loggedIn));
    if (p === '/api/checkout/pub/orderForm/of1/items') {
      for (const o of body.orderItems) state.items.push({ id: o.id, quantity: o.quantity });
      return json(orderForm(loggedIn));
    }
    if (p === '/api/checkout/pub/orderForm/of1/items/update') {
      for (const o of body.orderItems) state.items[o.index].quantity = o.quantity;
      state.items = state.items.filter((i) => i.quantity > 0);
      return json(orderForm(loggedIn));
    }
    if (p.startsWith('/api/checkout/pub/orderForm/of1/attachments/')) {
      state.attachments.push(p.split('/').pop()!);
      return json(orderForm(loggedIn));
    }
    return new Response('{}', { status: 404 });
  };
  return { fetch, state };
}

