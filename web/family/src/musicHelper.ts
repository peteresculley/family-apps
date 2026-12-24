// The music helper (laptop-music/agent.mjs) on the computer this page is open on, if any, at http://127.0.0.1:47813. It
// answers only this site's pages. The page makes its token and hands it over here; the rest goes through the site.
// Browsers may ask before a site reaches this computer, so it is only looked for after a tap.

/** Must match PORT in laptop-music/agent.mjs. */
const HELPER = 'http://127.0.0.1:47813';

export interface MusicHelperStatus {
  app: 'family-music';
  version: number;
  site: string;
  hostname: string;
  /** waiting: no token yet; rejected: the site refused its token. */
  state: 'waiting' | 'connecting' | 'connected' | 'rejected';
  player: { id: number | null; name: string } | null;
  songs: number;
}

export async function findMusicHelper(timeoutMs = 2500): Promise<MusicHelperStatus | null> {
  try {
    const res = await fetch(`${HELPER}/`, { signal: AbortSignal.timeout(timeoutMs) });
    const s = (await res.json()) as MusicHelperStatus;
    return res.ok && s.app === 'family-music' ? s : null;
  } catch {
    return null;
  }
}

/** Gives the helper its token; answers once the site accepted (state connected) or refused it. */
export async function sendMusicToken(token: string): Promise<MusicHelperStatus> {
  const res = await fetch(`${HELPER}/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
    signal: AbortSignal.timeout(15_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `The helper answered ${res.status}`);
  return data as MusicHelperStatus;
}
