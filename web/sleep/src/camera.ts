import { nativePlugin } from '../../shared/native';
import type { Camera } from './api';

/**
 * The two baby cameras. Browsers can't play RTSP, so watching only exists in the Android app (mobile/), which
 * plays the streams itself, straight from the cameras on the home network. The addresses (with the cameras'
 * passwords) are shared by everyone and kept on the server (loaded in store.ts); each phone keeps a copy so the
 * button works at once, and refreshes it from the server in the background.
 */
const player = nativePlugin('RtspPlayer');
const KEY = 'sleep.cameras';
/** Before the addresses moved to the server, each phone had one address of its own. */
export const OLD_URL_KEY = 'sleep.cameraUrl';

export const cameraAvailable = !!player;

export function cachedCameras(): Camera[] {
  try {
    const c = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    if (Array.isArray(c) && c.length === 2) return c;
  } catch {
    // fall through
  }
  return [
    { slot: 1, name: 'Camera 1', url: '' },
    { slot: 2, name: 'Camera 2', url: '' },
  ];
}

export const cacheCameras = (cameras: Camera[]) => localStorage.setItem(KEY, JSON.stringify(cameras));

/** Opens one camera full screen, or both, one above the other. Rejects if any of them has no address. */
export async function playCameras(cams: Camera[]) {
  if (!cams.length || cams.some((c) => !c.url)) throw new Error('Camera not set up');
  // `url` is all that APKs from before the second camera understand; `slot` and `criesUrl` are for the crying
  // sign, which the player polls for itself (older APKs ignore them).
  await player!.play({
    url: cams[0].url,
    cameras: cams.map((c) => ({ url: c.url, name: c.name, slot: c.slot })),
    criesUrl: new URL('/api/sleep/cries', location.origin).href,
  });
}
