import { createStore } from '../../shared/store';

/**
 * Watching the cameras in a computer's browser. Browsers can't play the cameras' Tapo protocol, so this needs the
 * camera relay running on the same computer (`npm run cameras`, laptop-cameras/relay.mjs): it turns each camera's
 * stream into WebRTC, which the page plays itself in a full-window view (pages/CameraView.tsx).
 *
 * `play()` takes the same options as the Android app's CameraPlayer plugin, so camera.ts can use either.
 */
const RELAY = 'http://127.0.0.1:47801';
/** Set once this browser has found the relay: only then does it look for it on loading (asking for a local
 * address can make the browser ask for permission, which nobody without the relay should see). */
const KEY = 'sleep.laptopCameras';

export interface PlayCamera {
  host: string;
  name: string;
  slot: number;
}

export interface PlayOptions {
  cameras: PlayCamera[];
  /** Every camera, to go through: each alone, then both. */
  all?: PlayCamera[];
  /** The Tapo account's password as the cameras check it (SHA-256). */
  tapoHash: string;
  criesUrl?: string;
  /** Whose sleeping time to show over the pictures. */
  childId?: number;
}

/** What the camera view shows; null when closed. */
export const viewer = createStore<{ open: PlayOptions | null }>({ open: null });

export const laptopPlayer = {
  async play(options: PlayOptions) {
    viewer.set({ open: options });
  },
};

export const relayRemembered = () => localStorage.getItem(KEY) === '1';
export const forgetRelay = () => localStorage.removeItem(KEY);

/** Whether the relay answers on this computer. Remembers a success for the next visits. */
export async function findRelay(timeoutMs = 2000): Promise<boolean> {
  try {
    const res = await fetch(`${RELAY}/`, { signal: AbortSignal.timeout(timeoutMs) });
    const ok = res.ok && (await res.json()).app === 'family-cameras';
    if (ok) localStorage.setItem(KEY, '1');
    return ok;
  } catch {
    return false;
  }
}

/**
 * Opens one camera over WebRTC: video and sound, from the relay on 127.0.0.1. The connection has no STUN/TURN
 * servers, since both ends are on this computer.
 */
export async function connect(host: string, tapoHash: string, video: HTMLVideoElement): Promise<RTCPeerConnection> {
  const pc = new RTCPeerConnection();
  try {
    pc.addTransceiver('video', { direction: 'recvonly' });
    pc.addTransceiver('audio', { direction: 'recvonly' });
    const stream = new MediaStream();
    pc.ontrack = (e) => stream.addTrack(e.track);
    video.srcObject = stream;
    await pc.setLocalDescription(await pc.createOffer());
    // The relay doesn't trickle: send the offer with its candidates (quick, with nothing to ask outside).
    await gathered(pc, 1500);
    const res = await fetch(`${RELAY}/play`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ host, hash: tapoHash, sdp: pc.localDescription!.sdp }),
    });
    const body = await res.json().catch(() => ({}));
    // A relay from before the Tapo protocol only knows rtsp:// addresses.
    if (res.status === 400 && /rtsp/.test(body.error ?? '')) throw new Error('The camera relay on this computer is out of date: git pull, then restart it.');
    if (!res.ok) throw new Error(body.error ?? `Camera relay: HTTP ${res.status}`);
    await pc.setRemoteDescription({ type: 'answer', sdp: body.sdp });
    return pc;
  } catch (e) {
    pc.close();
    throw e;
  }
}

function gathered(pc: RTCPeerConnection, timeoutMs: number) {
  return new Promise<void>((resolve) => {
    if (pc.iceGatheringState === 'complete') return resolve();
    const done = () => {
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', check);
      resolve();
    };
    const check = () => pc.iceGatheringState === 'complete' && done();
    const timer = setTimeout(done, timeoutMs);
    pc.addEventListener('icegatheringstatechange', check);
  });
}

/** Video frames decoded so far on this connection, to tell a live picture from a frozen one. */
export async function framesDecoded(pc: RTCPeerConnection): Promise<number> {
  let frames = 0;
  (await pc.getStats()).forEach((s) => {
    if (s.type === 'inbound-rtp' && s.kind === 'video') frames = s.framesDecoded ?? 0;
  });
  return frames;
}
