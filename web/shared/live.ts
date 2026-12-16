import { ApiError, authApi } from './api';

// Live updates over /ws with automatic reconnects. On every reconnect after the first,
// onReconnect runs so the app can refetch whatever it missed.

// Keeps the connection open through proxies, and shows when it is dead although nobody closed it (a phone that changed
// networks). Must be exactly this text: the server answers it without waking up (worker/src/hub.ts).
const PING = JSON.stringify({ type: 'ping' });
const PING_MS = 30_000;

interface Options {
  onEvent: (evt: any) => void;
  onReconnect: () => void;
  onStatus: (connected: boolean) => void;
  /** The session is gone: the server closed with 4401, or Cloudflare Access didn't let us connect. */
  onUnauthorized: () => void;
}

export function startLive(opts: Options) {
  let socket: WebSocket | null = null;
  let retry = 0;
  let everConnected = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pinger: ReturnType<typeof setInterval> | undefined;

  function connect() {
    if (socket || stopped) return;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws`);
    socket = ws;
    let opened = false;
    ws.onopen = () => {
      opened = true;
      retry = 0;
      opts.onStatus(true);
      if (everConnected) opts.onReconnect();
      everConnected = true;
      let answered = true;
      clearInterval(pinger);
      pinger = setInterval(() => {
        if (!answered) {
          ws.close();
          return closed();
        }
        answered = false;
        ws.send(PING);
      }, PING_MS);
      ws.onmessage = (e) => {
        answered = true;
        const evt = JSON.parse(e.data);
        if (evt.type !== 'pong') opts.onEvent(evt);
      };
    };
    const closed = (code?: number) => {
      if (socket !== ws) return;
      socket = null;
      clearInterval(pinger);
      opts.onStatus(false);
      if (code === 4401) return opts.onUnauthorized();
      if (stopped) return;
      // A refused connection doesn't say why, so ask.
      if (!opened) authApi.me().catch((e) => !stopped && e instanceof ApiError && e.status === 401 && opts.onUnauthorized());
      timer = setTimeout(connect, Math.min(30_000, 500 * 2 ** retry++));
    };
    ws.onclose = (e) => closed(e.code);
  }

  // Reconnect immediately when the phone wakes the app or the network returns.
  const kick = () => {
    if (!socket && !stopped) {
      clearTimeout(timer);
      retry = 0;
      connect();
    }
  };
  const onVisible = () => document.visibilityState === 'visible' && kick();
  window.addEventListener('online', kick);
  window.addEventListener('focus', kick);
  document.addEventListener('visibilitychange', onVisible);

  connect();
  return function stop() {
    stopped = true;
    clearTimeout(timer);
    clearInterval(pinger);
    socket?.close();
    socket = null;
    window.removeEventListener('online', kick);
    window.removeEventListener('focus', kick);
    document.removeEventListener('visibilitychange', onVisible);
  };
}
