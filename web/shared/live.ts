// Live updates over /ws with automatic reconnects. On every reconnect after the first,
// onReconnect runs so the app can refetch whatever it missed.

interface Options {
  onEvent: (evt: any) => void;
  onReconnect: () => void;
  onStatus: (connected: boolean) => void;
  /** The server closed with 4401: the session is gone. */
  onUnauthorized: () => void;
}

export function startLive(opts: Options) {
  let socket: WebSocket | null = null;
  let retry = 0;
  let everConnected = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function connect() {
    if (socket || stopped) return;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws`);
    socket = ws;
    ws.onopen = () => {
      retry = 0;
      opts.onStatus(true);
      if (everConnected) opts.onReconnect();
      everConnected = true;
    };
    ws.onmessage = (e) => opts.onEvent(JSON.parse(e.data));
    ws.onclose = (e) => {
      if (socket !== ws) return;
      socket = null;
      opts.onStatus(false);
      if (e.code === 4401) return opts.onUnauthorized();
      if (stopped) return;
      timer = setTimeout(connect, Math.min(30_000, 500 * 2 ** retry++));
    };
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
    socket?.close();
    socket = null;
    window.removeEventListener('online', kick);
    window.removeEventListener('focus', kick);
    document.removeEventListener('visibilitychange', onVisible);
  };
}
