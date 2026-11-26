import { nativePlugin } from '../../shared/native';

/**
 * The baby camera. Browsers can't play RTSP, so this only exists in the Android app (mobile/), which plays
 * the stream itself, straight from the camera on the home network. The address (with the camera's password)
 * is kept on this phone only.
 */
const player = nativePlugin('RtspPlayer');
const KEY = 'sleep.cameraUrl';

export const cameraAvailable = !!player;
export const cameraUrl = () => localStorage.getItem(KEY) ?? '';

export function setCameraUrl(url: string) {
  if (url) localStorage.setItem(KEY, url);
  else localStorage.removeItem(KEY);
}

export async function playCamera(url = cameraUrl()) {
  await player!.play({ url });
}
