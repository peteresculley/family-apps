import { isNativeApp } from './native';

/**
 * Records how the app is used, for POST /api/usage (worker/src/usage.ts): how long each screen and dialog is looked at, what is tapped,
 * swiped and filled in, and what goes wrong. Everything is found out here from the page itself, so new pages and buttons are recorded by
 * themselves. Nothing people write or see is recorded: a button's text only when it is wording from our own code (ownWords in
 * vite.ts), else just its class; a field only by its label; ids are left out of addresses.
 *
 * It must never get in the way: nothing here throws, shows anything or is waited for.
 */
declare const __OWN_WORDS__: string[];

interface Event {
  key: string;
  kind: string;
  name: string;
  screen: string;
  at: number;
  ms?: number;
  activeMs?: number;
  cont?: boolean;
  data?: Record<string, unknown>;
}

const SEND_MS = 15_000;
/** Going on stretches are sent again this often, so that not all is lost when the app is killed. */
const TICK_MS = 60_000;
/** The computer slept: a stretch ends where it was last known to go on. */
const GAP_MS = 5 * TICK_MS;
/** Still active this long after the last touch, key or scroll. */
const ACTIVE_MS = 30_000;
const MAX_BATCH = 100;
const MAX_KEPT = 1000;
const SWIPE_PX = 50;
const DEVICE_KEY = 'usage.device';

let app = '';
let queue: Event[] = [];
let timer: ReturnType<typeof setTimeout> | undefined;
let sending = false;

const newKey = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`);
const keptKey = () => `usage.kept.${app}`;

/** Runs `f`, whatever happens in it. */
const quietly = <A extends unknown[]>(f: (...args: A) => void) => (...args: A) => {
  try {
    f(...args);
  } catch {
    // not worth bothering anyone
  }
};

// ---------- sending ----------

function put(e: Event) {
  const i = queue.findIndex((q) => q.key === e.key);
  if (i >= 0) queue[i] = e;
  else queue.push(e);
  if (queue.length > MAX_KEPT) queue.splice(0, queue.length - MAX_KEPT);
  timer ??= setTimeout(() => void send(), SEND_MS);
}

const keep = quietly(() => (queue.length ? localStorage.setItem(keptKey(), JSON.stringify(queue)) : localStorage.removeItem(keptKey())));

async function send(leaving = false) {
  clearTimeout(timer);
  timer = undefined;
  if (!queue.length || (sending && !leaving)) return;
  if (leaving) keep(); // removed again if it gets there
  sending = true;
  const batch = queue.slice(0, MAX_BATCH);
  let done = false;
  try {
    const res = await fetch('/api/usage', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      keepalive: true, // also when the page is going away
      body: JSON.stringify({ app, device: device(), about: about(), sentAt: Date.now(), events: batch }),
    });
    done = res.status < 500; // refused (signed out): it won't be taken later either
  } catch {
    // offline: later
  }
  sending = false;
  if (done) queue = queue.filter((e) => !batch.includes(e));
  keep();
  if (queue.length) timer ??= setTimeout(() => void send(), done ? 0 : TICK_MS);
}

function device() {
  try {
    let id = localStorage.getItem(DEVICE_KEY);
    if (!id) localStorage.setItem(DEVICE_KEY, (id = newKey()));
    return id;
  } catch {
    return '';
  }
}

const mode = () => (isNativeApp ? 'Android app' : matchMedia('(display-mode: standalone)').matches ? 'installed' : 'browser');
const about = () => `${screen.width}×${screen.height} ${navigator.userAgent}`.slice(0, 300);

// ---------- stretches of time ----------

export interface Span {
  end(): void;
}
interface Going extends Span {
  e: Event;
  lastInput: number;
  active: number;
}
const going = new Set<Going>();
let lastTick = Date.now();

const now = () => Date.now();

function measure(g: Going, at: number) {
  g.e.ms = Math.max(0, at - g.e.at);
  g.e.activeMs = Math.min(g.e.ms, g.active + Math.min(ACTIVE_MS, Math.max(0, at - g.lastInput)));
  put({ ...g.e });
}

/** Something that lasts: until end(), or until the page goes away. */
export function startSpan(kind: string, name: string, data?: Record<string, unknown>, at = now(), cont = false): Span {
  const e: Event = { key: newKey(), kind, name, screen: where(), at, ...(cont && { cont }), ...(data && { data }) };
  const g: Going = {
    e,
    lastInput: at,
    active: 0,
    end: quietly(() => {
      if (going.delete(g)) measure(g, now());
    }),
  };
  going.add(g);
  return g;
}

function input() {
  const t = now();
  for (const g of going) {
    g.active += Math.min(ACTIVE_MS, t - g.lastInput);
    g.lastInput = t;
  }
}

const tick = quietly(() => {
  const t = now();
  const slept = t - lastTick > GAP_MS;
  const hour = (x: number) => Math.floor(x / 3_600_000);
  for (const g of going) {
    if (!slept && hour(g.e.at) === hour(t)) {
      measure(g, t);
      continue;
    }
    // Over the hour it goes on as a new one, so that hours and days add up.
    const from = slept ? t : hour(t) * 3_600_000;
    measure(g, slept ? lastTick : from);
    g.e = { ...g.e, key: newKey(), at: from, cont: true };
    g.active = 0;
    g.lastInput = Math.min(Math.max(g.lastInput, from - ACTIVE_MS), t);
  }
  lastTick = t;
});

// ---------- one-off things ----------

export const track = quietly((kind: string, name: string, data?: Record<string, unknown>, screen?: string) => {
  put({ key: newKey(), kind, name, screen: screen ?? where(), at: now(), ...(data && { data }) });
});

/** The API refused or failed; the server counts those that reach it, not those that don't. */
export const trackOffline = (method: string, url: string) =>
  // Leaving the page breaks off its requests too.
  document.visibilityState === 'visible' && track('error', 'no connection', { request: `${method} ${anonymous(url)}` });

// ---------- what is on screen ----------

const anonymous = (url: string) => url.split(/[?#]/)[0].replace(/\d+/g, ':id');
let openDialog: string | null = null;
export const where = () => anonymous(location.pathname) + (openDialog ? ` › ${openDialog}` : '');

const words = new Set(__OWN_WORDS__);
/** The longest first: "Delete version" before "Delete". Two letters say nothing. */
const parts = [...words].filter((w) => w.length > 3).sort((a, b) => b.length - a.length);

/** The text if it is ours, "Edit …" or "… woke up" if part of it is, else ''. */
export function own(text: string | null | undefined): string {
  const t = (text ?? '').replace(/\s+/g, ' ').trim();
  if (!t || t.length > 200) return '';
  if (words.has(t)) return t;
  for (const w of parts) {
    const start = t.startsWith(`${w} `);
    if (!start && !t.endsWith(` ${w}`)) continue;
    const rest = start ? t.slice(w.length) : t.slice(0, -w.length);
    if (/^[\d\s.,:/()+–-]*$/.test(rest)) return t; // "7 days"
    return start ? `${w} …` : `… ${w}`;
  }
  return '';
}

const PRESSABLE = 'button, a, summary, select, input, textarea, label, video, [role="button"], [role="switch"], [role="tab"]';

/** Its tag and classes, which are ours. */
function kindOf(el: Element) {
  const classes = (el.getAttribute('class') ?? '').split(/\s+/).filter(Boolean).slice(0, 3);
  return [el.tagName.toLowerCase(), ...classes].join('.');
}

/** The first piece of its text that is all ours: the title of a row that also has other things in it. */
function ownPiece(el: Element) {
  const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let n = 0; n < 20 && walk.nextNode(); n++) {
    const t = (walk.currentNode.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (words.has(t)) return t;
  }
  return '';
}

function nameOf(el: Element) {
  const field = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement;
  // The label's own text, without that of the field in it.
  const label = field ? [...(el.labels?.[0]?.childNodes ?? [])].filter((n) => n !== el && !n.contains(el)).map((n) => n.textContent).join(' ') : el.textContent;
  for (const text of [el.getAttribute('aria-label'), label, el.getAttribute('title'), el.getAttribute('placeholder')]) {
    const name = own(text);
    if (name && !name.includes('…')) return name;
    const better = name && text === el.textContent ? ownPiece(el) || name : name;
    if (better) return better;
  }
  const piece = field ? '' : ownPiece(el);
  if (piece) return piece;
  const inside = el.closest('li, section, header, nav, form');
  return inside && inside !== el ? `${kindOf(el)} in ${kindOf(inside)}` : kindOf(el);
}

// ---------- starting ----------

export function startTracking(name: string) {
  quietly(() => start(name))();
}

function start(name: string) {
  app = name;
  try {
    queue = JSON.parse(localStorage.getItem(keptKey()) ?? '[]');
  } catch {
    // nothing kept
  }
  let session: Span | null = null;
  let page: { path: string; span: Span } | null = null;
  let dialog: Span | null = null;
  let scrolled = 0;
  let deepest = 0;

  const leavePage = () => {
    if (deepest > 0) track('scroll', 'scrolled', { depth: Math.round(deepest * 100), swipes: scrolled }, page ? anonymous(page.path) : undefined);
    scrolled = 0;
    deepest = 0;
    page?.span.end();
    page = null;
  };

  /** Compares what is on screen with what we know. */
  const look = quietly(() => {
    const visible = document.visibilityState === 'visible';
    const path = location.pathname;
    const open = visible ? [...document.querySelectorAll('[role="dialog"]')].pop() : undefined;
    const title = open ? own(open.getAttribute('aria-label')) || kindOf(open) : null;
    if (title !== openDialog || !visible) {
      dialog?.end();
      dialog = null;
      openDialog = null;
    }
    if (page && (!visible || page.path !== path)) leavePage();
    if (!visible) {
      session?.end();
      session = null;
      return;
    }
    session ??= startSpan('session', name, { mode: mode() });
    page ??= { path, span: startSpan('screen', anonymous(path)) };
    if (title && !dialog) {
      const span = startSpan('dialog', title);
      openDialog = title;
      dialog = span;
    }
  });

  let looking = false;
  new MutationObserver(() => {
    if (looking) return;
    looking = true;
    setTimeout(() => {
      looking = false;
      look();
    }, 100);
  }).observe(document.documentElement, { childList: true, subtree: true });
  window.addEventListener('popstate', look);
  const leave = () => {
    look();
    if (document.visibilityState !== 'visible') void send(true);
  };
  document.addEventListener('visibilitychange', leave);
  window.addEventListener('pagehide', () => {
    tick();
    void send(true);
  });
  setInterval(() => {
    tick();
    look();
  }, TICK_MS);
  look();

  // Before anything on the page can stop them.
  const on = (type: string, f: (e: any) => void) => window.addEventListener(type, quietly(f), { capture: true, passive: true });
  for (const type of ['pointerdown', 'keydown', 'wheel', 'touchmove']) on(type, input);

  let swipedAt = 0;
  on('click', (e: MouseEvent) => {
    const target = e.target as Element;
    if (!(target instanceof Element) || now() - swipedAt < 400) return;
    const el = target.closest(PRESSABLE);
    if (el?.matches('select, textarea, input:not([type="button"], [type="submit"], [type="checkbox"], [type="radio"])')) return; // filled in: below
    if (el instanceof HTMLLabelElement && el.control) return; // clicks its field too
    const data = {
      x: Math.round((e.clientX / innerWidth) * 100),
      y: Math.round((e.clientY / innerHeight) * 100),
      ...(e.detail === 0 && { keyboard: true }),
      ...(e.detail > 1 && { quick: e.detail }),
    };
    const pressed = el ?? target;
    const dead = !el && getComputedStyle(target).cursor !== 'pointer';
    track('tap', nameOf(pressed), { ...data, el: kindOf(pressed), ...(dead && { dead }), ...(el?.matches('[aria-disabled="true"]') && { disabled: true }) });
  });
  // A button that is off gets no click, but someone wanted something.
  on('pointerdown', (e: PointerEvent) => {
    const el = e.target instanceof Element && e.target.closest(':disabled');
    if (el) track('tap', nameOf(el), { disabled: true, el: kindOf(el) });
  });
  on('contextmenu', (e: MouseEvent) => e.target instanceof Element && track('longpress', nameOf(e.target.closest(PRESSABLE) ?? e.target)));
  on('change', (e: globalThis.Event) => {
    const el = e.target;
    if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) return; // a tap
    if (el instanceof Element) track('field', nameOf(el), { type: el.getAttribute('type') ?? el.tagName.toLowerCase(), ...((el as HTMLInputElement).value === '' && { emptied: true }) });
  });
  on('submit', (e: globalThis.Event) => track('submit', e.target instanceof Element ? kindOf(e.target) : 'form'));
  on('keydown', (e: KeyboardEvent) => {
    // Never what is typed: only keys that write nothing.
    if (!e.repeat && /^(Escape|Arrow\w+|Page\w+|F\d+)$/.test(e.key) && !(e.target instanceof HTMLElement && e.target.matches('input, textarea, select'))) track('key', e.key);
  });

  // Swipes. Up and down is scrolling, which is only counted per screen.
  let from: { x: number; y: number; at: number; el: Element } | null = null;
  on('touchstart', (e: TouchEvent) => {
    if (e.touches.length === 2) track('pinch', 'two fingers');
    const t = e.touches[0];
    from = e.touches.length === 1 && e.target instanceof Element ? { x: t.clientX, y: t.clientY, at: now(), el: e.target } : null;
  });
  on('touchend', (e: TouchEvent) => {
    const t = e.changedTouches[0];
    if (!from || !t) return;
    const dx = t.clientX - from.x;
    const dy = t.clientY - from.y;
    const start = from;
    from = null;
    if (Math.max(Math.abs(dx), Math.abs(dy)) < SWIPE_PX) return;
    if (Math.abs(dy) >= Math.abs(dx)) return void scrolled++;
    swipedAt = now();
    track('swipe', dx < 0 ? 'left' : 'right', { width: Math.round((Math.abs(dx) / innerWidth) * 100), ms: now() - start.at, on: nameOf(start.el.closest(PRESSABLE) ?? start.el) });
  });
  on('scroll', (e: globalThis.Event) => {
    const el = e.target === document ? document.documentElement : (e.target as Element);
    if (el instanceof Element && el.scrollHeight > el.clientHeight + 20 && el.scrollTop > 0) deepest = Math.max(deepest, Math.min(1, (el.scrollTop + el.clientHeight) / el.scrollHeight));
  });

  on('error', (e: ErrorEvent) => {
    if (e.message) track('error', e.message.slice(0, 120), { at: `${anonymous(e.filename ?? '')}:${e.lineno}`.slice(-100) });
  });
  on('unhandledrejection', (e: PromiseRejectionEvent) => {
    const r = e.reason;
    // Our API's refusals may name things; the server has recorded them already.
    if (!(r && typeof r === 'object' && 'status' in r)) track('error', String(r?.message ?? r).slice(0, 120), { promise: true });
  });
  window.addEventListener('load', () =>
    setTimeout(
      quietly(() => {
        const n = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
        track('open', mode(), {
          ...(n && { loadMs: Math.round(n.loadEventEnd), how: n.type }),
          window: `${innerWidth}×${innerHeight}`,
          dark: matchMedia('(prefers-color-scheme: dark)').matches,
          version: document.querySelector<HTMLScriptElement>('script[type="module"][src]')?.src.split('/').pop() ?? '',
        });
      }),
      0,
    ),
  );
}
