// The home devices helper (laptop-iot/agent.mjs) on the computer this page is open on, if any. It answers on
// http://127.0.0.1:47812, only to this site's pages. That is how it gets its token (the page makes one and hands it
// over), and the Tapo account and bulb addresses, which only it keeps. Browsers may ask before a site reaches this
// computer, so it is only looked for after a tap, and then on loading only in a browser where it was found before.

/** Must match PORT in laptop-iot/agent.mjs. */
const HELPER = 'http://127.0.0.1:47812';
const KEY = 'family.iotHelperFound';

export interface HelperStatus {
  app: 'family-iot';
  version: number;
  site: string;
  hostname: string;
  /** waiting: no token yet; rejected: the site refused its token. */
  state: 'waiting' | 'connecting' | 'connected' | 'rejected';
  hub: { id: number | null; name: string } | null;
  tapoEmail: string;
  hasPassword: boolean;
  lights: { host: string; name: string | null; answering: boolean; error: string | null }[];
}

export const helperRemembered = () => localStorage.getItem(KEY) === '1';

export async function findHelper(timeoutMs = 2500): Promise<HelperStatus | null> {
  try {
    const res = await fetch(`${HELPER}/`, { signal: AbortSignal.timeout(timeoutMs) });
    const s = (await res.json()) as HelperStatus;
    if (!res.ok || s.app !== 'family-iot') return null;
    localStorage.setItem(KEY, '1');
    return s;
  } catch {
    return null;
  }
}

async function post(path: string, body: object, timeoutMs: number): Promise<HelperStatus> {
  const res = await fetch(`${HELPER}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `The helper answered ${res.status}`);
  return data as HelperStatus;
}

/** Gives the helper its token; answers once the site accepted (state connected) or refused it. */
export const sendToken = (token: string) => post('/setup', { token }, 15_000);

/** The Tapo account and the bulbs' addresses; answers after the helper tried each bulb once. password '' keeps the old one. */
export const sendTapo = (email: string, password: string, lights: string[]) => post('/tapo', { email, password, lights }, 40_000);
