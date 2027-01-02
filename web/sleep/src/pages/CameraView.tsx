import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { startSpan, track } from '../../../shared/track';
import { formatDuration, formatTime, youngest } from '../analysis';
import { connect, framesDecoded, viewer, type PlayOptions } from '../laptopPlayer';
import { useStore, wokeUp } from '../store';
import { useNow } from '../useNow';

/**
 * The cameras in a computer's browser, filling the window: one, or two one above the other. It works like the
 * Android app's player (mobile/…/CameraPlayerActivity.java): it's a baby monitor, so it must never look live when it
 * isn't. Each picture has a watchdog: no new frame for STALE_MS → a red "NOT LIVE" sign, and a fresh connection
 * when frames stop, a connection shows nothing in time, or it fails. Crying comes over
 * the page's live connection and pulses a sound sign over the camera that heard it (and a note says when that
 * connection is gone). It keeps the screen on. While the youngest child is asleep (whichever child is chosen in the
 * app), how long shows once at the top, and a button at the bottom logs that they woke up. (The phone has it
 * higher up, away from swipes up from the edge; there is no such edge here.)
 *
 * Swiping or dragging left, or the → key, goes to the next view, and right (←) to the one before, round and round: each
 * camera alone, then both. A camera that is in the next view too plays on.
 *
 * Double-click zooms in there (or back out), the mouse wheel zooms, and dragging moves a zoomed picture.
 */
const STALE_MS = 2000;
const STALL_RESTART_MS = 3000;
const CONNECT_TIMEOUT_MS = 10000;
const ERROR_RETRY_MS = 2000;
const TICK_MS = 250;
const MAX_ZOOM = 8;
const DOUBLE_CLICK_ZOOM = 2.5;
const CRY_SHOW_MS = 6000;
/** A drag at least this long, and more sideways than up or down, changes the view. */
const SWIPE_PX = 60;

export function CameraView({ options }: { options: PlayOptions }) {
  const cameras = options.cameras.slice(0, 2);
  const [muted, setMuted] = useState(false);
  /** When each slot (0 = any camera) last heard crying. */
  const cries = useStore((s) => s.heard);
  const connected = useStore((s) => s.connected);
  const asleep = useStore((s) => (options.childId === undefined ? undefined : s.sleeps[options.childId]?.find((x) => x.endAt === null)));
  const now = useNow(10_000);
  const all = options.all ?? [];
  /** The next view (1) or the one before (-1). */
  const go = (step: 1 | -1, how: string) => {
    if (all.length < 2) return;
    const views = [...all.map((c) => [c]), all];
    const hosts = (v: PlayOptions['cameras']) => v.map((c) => c.host).join(' ');
    const at = views.findIndex((v) => hosts(v) === hosts(cameras));
    if (at < 0) return;
    track('camera_action', how);
    viewer.set({ open: { ...options, cameras: views[(at + step + views.length) % views.length]! } });
  };
  const close = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    viewer.set({ open: null });
  };

  // For how the apps are used: how long the cameras are watched, and how (as the Android player does).
  const slots = cameras.map((c) => c.slot).join('+');
  useEffect(() => {
    const start = () =>
      startSpan('camera', document.visibilityState !== 'visible' ? 'browser hidden' : document.fullscreenElement ? 'browser full screen' : 'browser window', { cameras: slots, muted });
    let span = start();
    const again = () => {
      span.end();
      span = start();
    };
    document.addEventListener('visibilitychange', again);
    document.addEventListener('fullscreenchange', again);
    return () => {
      document.removeEventListener('visibilitychange', again);
      document.removeEventListener('fullscreenchange', again);
      span.end();
    };
  }, [slots, muted]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.fullscreenElement) viewer.set({ open: null });
      if (e.key === 'ArrowRight') go(1, 'Arrow right');
      if (e.key === 'ArrowLeft') go(-1, 'Arrow left');
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  });

  // Keep the screen on while watching (the lock is dropped when the tab is hidden, so take it again on return).
  useEffect(() => {
    let lock: WakeLockSentinel | null = null;
    let done = false;
    const take = () =>
      document.visibilityState === 'visible' &&
      navigator.wakeLock
        ?.request('screen')
        .then((l) => (done ? void l.release() : (lock = l)))
        .catch(() => {});
    void take();
    document.addEventListener('visibilitychange', take);
    return () => {
      done = true;
      document.removeEventListener('visibilitychange', take);
      void lock?.release();
    };
  }, []);

  /** The sign goes on the camera that heard it; if that isn't known or isn't open here, on every picture. */
  const cryAt = (slot: number) => {
    const shownSlots = new Set(cameras.map((c) => c.slot).filter((s) => s));
    let latest = 0;
    for (const [s, at] of Object.entries(cries)) {
      if (Number(s) === slot || !shownSlots.has(Number(s))) latest = Math.max(latest, at);
    }
    return latest;
  };

  return (
    <div className="camera-view" role="dialog" aria-label="Cameras">
      {cameras.map((c) => (
        <Feed
          key={`${c.slot}-${c.host}`}
          slot={c.slot}
          host={c.host}
          tapoHash={options.tapoHash}
          name={cameras.length > 1 || all.length > 1 ? c.name : ''}
          onSwipe={(step) => go(step, step > 0 ? 'Swipe left' : 'Swipe right')}
          muted={muted}
          onAutoplayBlocked={() => setMuted(true)}
          cryAt={cryAt(c.slot)}
        />
      ))}
      {asleep && <div className="camera-asleep">{formatDuration(Math.max(0, now - asleep.startAt))}</div>}
      <div className="camera-buttons">
        <button className="camera-button" title={muted ? 'Sound on' : 'Sound off'} aria-label={muted ? 'Sound on' : 'Sound off'} onClick={() => setMuted((m) => !m)}>
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M11 5L6 9H2v6h4l5 4V5z" />
            {muted ? <path d="M23 9l-6 6M17 9l6 6" /> : <path d="M15.5 8.5a5 5 0 010 7M19 5a10 10 0 010 14" />}
          </svg>
        </button>
        <button
          className="camera-button"
          title="Full screen"
          aria-label="Full screen"
          onClick={() => (document.fullscreenElement ? document.exitFullscreen() : document.querySelector('.camera-view')?.requestFullscreen())}
        >
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M8 3H5a2 2 0 00-2 2v3M21 8V5a2 2 0 00-2-2h-3M3 16v3a2 2 0 002 2h3M16 21h3a2 2 0 002-2v-3" />
          </svg>
        </button>
        <button className="camera-button" title="Close" aria-label="Close" onClick={close}>
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <path d="M18 6L6 18M6 6l12 12" />
          </svg>
        </button>
      </div>
      <WokeUpButton onPress={() => setMuted(true)} />
      {!connected && <div className="camera-no-alerts">No connection to the server: crying isn’t shown</div>}
      {muted && (
        <button className="camera-sound-hint" onClick={() => setMuted(false)}>
          Sound is off. Click to turn it on.
        </button>
      )}
    </div>
  );
}

/** Logs that the youngest child woke up, for whoever is about to run to them (and `onPress`: sound off). Then says so for a few seconds. */
function WokeUpButton({ onPress }: { onPress: () => void }) {
  const baby = useStore((s) => youngest(s.children));
  const sleep = useStore((s) => (baby ? s.sleeps[baby.id]?.find((x) => x.endAt === null) : undefined));
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  useEffect(() => {
    if (!said) return;
    const t = setTimeout(() => setSaid(null), 5000);
    return () => clearTimeout(t);
  }, [said]);

  async function log() {
    onPress();
    setBusy(true);
    setSaid(null);
    try {
      const { sleep: ended } = await wokeUp(sleep!.id);
      setSaid(`Logged: ${baby!.name} woke up at ${formatTime(ended.endAt!)}`);
    } catch {
      setSaid('Not logged. Try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="camera-bottom">
      {said && <div className="camera-said" role="status">{said}</div>}
      {baby && sleep && (
        <button className="camera-woke-up" disabled={busy} onClick={log}>
          {baby.name} woke up
        </button>
      )}
    </div>
  );
}

function Feed({
  slot,
  host,
  tapoHash,
  name,
  muted,
  onAutoplayBlocked,
  cryAt,
  onSwipe,
}: {
  slot: number;
  host: string;
  tapoHash: string;
  name: string;
  muted: boolean;
  onAutoplayBlocked: () => void;
  cryAt: number;
  onSwipe: (step: 1 | -1) => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [live, setLive] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [, setTick] = useState(0);
  const wasLive = useRef(false);
  useEffect(() => {
    if (live) return void (wasLive.current = true);
    const span = startSpan('camera_problem', wasLive.current ? 'not live' : 'connecting', { camera: slot });
    return () => span.end();
  }, [live, slot]);

  useEffect(() => {
    const video = videoRef.current!;
    let pc: RTCPeerConnection | null = null;
    let stopped = false;
    let openedAt = Date.now();
    let lastFrameAt = 0;
    let frames = 0;
    let retryAt = 0;

    const start = async () => {
      pc?.close();
      pc = null;
      openedAt = Date.now();
      lastFrameAt = 0;
      frames = 0;
      retryAt = 0;
      try {
        const next = await connect(host, tapoHash, video);
        if (stopped) return next.close();
        pc = next;
        setProblem(null);
        video.play().catch((e: Error) => {
          // The browser wants a click before playing sound: play without, and offer the button.
          if (e.name === 'NotAllowedError' && !video.muted) {
            onAutoplayBlocked();
            video.muted = true;
            void video.play().catch(() => {});
          }
        });
      } catch (e) {
        if (stopped) return;
        setProblem(
          e instanceof TypeError
            ? 'The camera relay isn’t running on this computer. Start it with npm run cameras.'
            : e instanceof Error
              ? e.message
              : 'Could not connect',
        );
        retryAt = Date.now() + ERROR_RETRY_MS;
      }
    };

    const tick = async () => {
      if (stopped) return;
      const now = Date.now();
      if (!pc) {
        if (retryAt && now >= retryAt) void start();
      } else {
        const n = await framesDecoded(pc).catch(() => frames);
        if (n > frames) {
          frames = n;
          lastFrameAt = now;
        }
        const failed = pc.connectionState === 'failed' || pc.connectionState === 'closed';
        if (failed || (lastFrameAt ? now - lastFrameAt > STALL_RESTART_MS : now - openedAt > CONNECT_TIMEOUT_MS)) {
          void start();
        }
      }
      setLive(lastFrameAt > 0 && now - lastFrameAt <= STALE_MS);
      setTick((t) => t + 1);
    };

    void start();
    const timer = setInterval(tick, TICK_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
      pc?.close();
      video.srcObject = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host, tapoHash]);

  useEffect(() => {
    const video = videoRef.current!;
    video.muted = muted;
    if (!muted) void video.play().catch(() => {});
  }, [muted]);

  const zoom = useZoom(onSwipe);
  const crying = cryAt > 0 && Date.now() - cryAt < CRY_SHOW_MS;

  return (
    <div className="camera-feed" {...zoom.handlers}>
      <video ref={videoRef} autoPlay playsInline style={zoom.style} />
      {name && <span className="camera-name">{name}</span>}
      {crying && (
        <svg className="camera-cry" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-label="Crying">
          <path d="M11 5L6 9H2v6h4l5 4V5z" fill="currentColor" />
          <path d="M15.5 8.5a5 5 0 010 7M19 5a10 10 0 010 14" />
        </svg>
      )}
      {!live && (
        <div className="camera-not-live">
          <strong>NOT LIVE</strong>
          <span>{problem ?? 'Connecting…'}</span>
        </div>
      )}
    </div>
  );
}

/**
 * Zoom and pan of one picture: translate(x, y) scale(s) from the top-left corner, kept inside the frame. Dragging a
 * picture that isn't zoomed is a swipe.
 */
function useZoom(onSwipe: (step: 1 | -1) => void) {
  const [z, setZ] = useState({ s: 1, x: 0, y: 0 });
  const drag = useRef<{ px: number; py: number } | null>(null);
  const swipe = useRef<{ px: number; py: number } | null>(null);

  const clamp = (s: number, x: number, y: number, el: HTMLElement) => {
    const w = el.clientWidth;
    const h = el.clientHeight;
    return { s, x: Math.min(0, Math.max(w - w * s, x)), y: Math.min(0, Math.max(h - h * s, y)) };
  };
  /** Zooms to scale `s` keeping the point (px, py) of the frame where it is. */
  const zoomAt = (el: HTMLElement, s: number, px: number, py: number) =>
    setZ((z) => {
      s = Math.min(MAX_ZOOM, Math.max(1, s));
      return clamp(s, px - ((px - z.x) * s) / z.s, py - ((py - z.y) * s) / z.s, el);
    });
  const point = (e: { clientX: number; clientY: number; currentTarget: HTMLElement }) => {
    const r = e.currentTarget.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top] as const;
  };

  return {
    style: { transform: `translate(${z.x}px, ${z.y}px) scale(${z.s})`, transformOrigin: '0 0' },
    handlers: {
      onDoubleClick: (e: React.MouseEvent<HTMLElement>) => {
        const [px, py] = point(e);
        track('camera_action', z.s > 1 ? 'Zoom out' : 'Zoom in');
        if (z.s > 1) setZ({ s: 1, x: 0, y: 0 });
        else zoomAt(e.currentTarget, DOUBLE_CLICK_ZOOM, px, py);
      },
      onWheel: (e: React.WheelEvent<HTMLElement>) => {
        const [px, py] = point(e);
        zoomAt(e.currentTarget, z.s * Math.exp(-e.deltaY / 500), px, py);
      },
      onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        // A second finger is not a swipe.
        if (z.s === 1) swipe.current = e.isPrimary ? { px: e.clientX, py: e.clientY } : null;
        else drag.current = { px: e.clientX, py: e.clientY };
      },
      onPointerMove: (e: ReactPointerEvent<HTMLElement>) => {
        const d = drag.current;
        if (!d) return;
        const el = e.currentTarget;
        const dx = e.clientX - d.px;
        const dy = e.clientY - d.py;
        drag.current = { px: e.clientX, py: e.clientY };
        setZ((z) => clamp(z.s, z.x + dx, z.y + dy, el));
      },
      onPointerUp: (e: ReactPointerEvent<HTMLElement>) => {
        const from = swipe.current;
        drag.current = swipe.current = null;
        if (!from) return;
        const dx = e.clientX - from.px;
        if (Math.abs(dx) >= SWIPE_PX && Math.abs(dx) > Math.abs(e.clientY - from.py)) onSwipe(dx < 0 ? 1 : -1);
      },
      onPointerCancel: () => (drag.current = swipe.current = null),
    },
  };
}
