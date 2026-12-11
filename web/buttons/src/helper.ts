// The helper (laptop-buttons/agent.mjs) on the computer this page is open on, if any. It answers on
// http://127.0.0.1:47811, only to this site's pages, and is how a computer gets its token: the page makes one and
// hands it over. Browsers may ask before a site reaches this computer, so it is only looked for after a tap on
// "Set up this computer", and then on loading only in a browser where it was found before.

/** Must match PORT in laptop-buttons/agent.mjs. */
const HELPER = 'http://127.0.0.1:47811';
const KEY = 'buttons.helperFound';

export interface HelperStatus {
  app: 'family-buttons';
  version: number;
  /** The site it is set up for. */
  site: string;
  hostname: string;
  /** waiting: no token yet; rejected: the site refused its token. */
  state: 'waiting' | 'connecting' | 'connected' | 'rejected';
  machine: { id: number | null; name: string } | null;
  scripts: number;
}

export const helperRemembered = () => localStorage.getItem(KEY) === '1';

export async function findHelper(timeoutMs = 2500): Promise<HelperStatus | null> {
  try {
    const res = await fetch(`${HELPER}/`, { signal: AbortSignal.timeout(timeoutMs) });
    const s = (await res.json()) as HelperStatus;
    if (!res.ok || s.app !== 'family-buttons') return null;
    localStorage.setItem(KEY, '1');
    return s;
  } catch {
    return null;
  }
}

/** Gives the helper its token; answers once the site accepted (state connected) or refused it. */
export async function sendToken(token: string): Promise<HelperStatus> {
  const res = await fetch(`${HELPER}/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
    signal: AbortSignal.timeout(15_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `The helper answered ${res.status}`);
  return data as HelperStatus;
}
