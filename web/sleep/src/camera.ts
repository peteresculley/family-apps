import { nativePlugin } from '../../shared/native';
import type { Camera } from './api';
import { laptopPlayer } from './laptopPlayer';

/**
 * The two baby cameras. Browsers can't play RTSP, so watching works in the Android app (mobile/), which plays the
 * streams itself, straight from the cameras on the home network, and in a computer's browser that runs the camera
 * relay (laptopPlayer.ts), which takes the same play() options. Both only work on the home network. The addresses
 * (with the cameras' passwords) are shared by everyone and kept on the server (loaded in store.ts); each device
 * keeps a copy so the button works at once, and refreshes it from the server in the background.
 */
const native = nativePlugin('RtspPlayer');
const KEY = 'sleep.cameras';
/** Before the addresses moved to the server, each phone had one address of its own. */
export const OLD_URL_KEY = 'sleep.cameraUrl';

/** In the Android app. Otherwise the cameras are there once the relay is found (`cameraAvailable` in store.ts). */
export const nativeCameras = !!native;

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

/**
 * Opens one camera full screen, or both, one above the other. Rejects if any of them has no address. While
 * `childId` is asleep, the player shows for how long over the pictures.
 */
export async function playCameras(cams: Camera[], childId: number | null) {
  if (!cams.length || cams.some((c) => !c.url)) throw new Error('Camera not set up');
  // `url` is all that APKs from before the second camera understand; `slot` and `criesUrl` are for the crying
  // sign, which the Android player asks for itself, and `childId` for the sleeping time in the same answer (older APKs
  // ignore them; ones from before the move to Cloudflare poll it every 3 s).
  await (native ?? laptopPlayer).play({
    url: cams[0].url,
    cameras: cams.map((c) => ({ url: c.url, name: c.name, slot: c.slot })),
    criesUrl: new URL('/api/sleep/cries', location.origin).href,
    ...(childId !== null && { childId }),
  });
}
