import { isNativeApp, nativePlugin } from '../../shared/native';
import type { Camera } from './api';
import { laptopPlayer } from './laptopPlayer';

/**
 * The two baby cameras, played the way the Tapo app plays them (not RTSP): in the Android app (mobile/), which
 * plays them itself, straight from the cameras on the home network, and in a computer's browser that runs the
 * camera relay (laptopPlayer.ts), which takes the same play() options. Both only work on the home network. The
 * cameras' addresses and the Tapo account's password hash they need are shared by everyone and kept on the server
 * (set in the Family app, loaded in store.ts); each device keeps a copy so the button works at once, and refreshes it
 * from the server in the background.
 */
const native = nativePlugin('CameraPlayer');
const KEY = 'sleep.cameras';
const HASH_KEY = 'sleep.tapoHash';

/** In the Android app. Otherwise the cameras are there once the relay is found (`cameraAvailable` in store.ts). */
export const nativeCameras = !!native;
/** An Android app from before the Tapo protocol: it can only play RTSP, which the cameras are no longer set up for. */
export const oldApk = isNativeApp && !native && !!nativePlugin('RtspPlayer');

// What this phone kept when the Tapo password was set per phone.
localStorage.removeItem('sleep.tapoPassword');
localStorage.removeItem('sleep.cameraUrl');

export function cachedCameras(): { cameras: Camera[]; tapoHash: string | null } {
  const tapoHash = localStorage.getItem(HASH_KEY);
  try {
    const c = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    if (Array.isArray(c) && c.length === 2 && c.every((x) => typeof x.host === 'string')) return { cameras: c, tapoHash };
  } catch {
    // fall through
  }
  return {
    cameras: [
      { slot: 1, name: 'Camera 1', host: '' },
      { slot: 2, name: 'Camera 2', host: '' },
    ],
    tapoHash,
  };
}

export function cacheCameras(cameras: Camera[], tapoHash: string | null) {
  localStorage.setItem(KEY, JSON.stringify(cameras));
  if (tapoHash) localStorage.setItem(HASH_KEY, tapoHash);
  else localStorage.removeItem(HASH_KEY);
}

/**
 * Opens one camera full screen, or both, one above the other. Rejects if any of them has no address, or the Tapo
 * password isn't set. While `childId` is asleep, the player shows for how long over the pictures. Swiping there goes
 * through each of `all` and both (an Android app from before that ignores `all`).
 */
export async function playCameras(cams: Camera[], all: Camera[], tapoHash: string | null, childId: number | null) {
  if (!cams.length || cams.some((c) => !c.host) || !tapoHash) throw new Error('Camera not set up');
  // `slot` and `criesUrl` are for the crying sign, which the Android player asks for itself, and `childId` for the
  // sleeping time in the same answer.
  const forPlayer = (c: Camera) => ({ host: c.host, name: c.name, slot: c.slot });
  await (native ?? laptopPlayer).play({
    cameras: cams.map(forPlayer),
    all: all.filter((c) => c.host).map(forPlayer),
    tapoHash,
    criesUrl: new URL('/api/sleep/cries', location.origin).href,
    ...(childId !== null && { childId }),
  });
}
