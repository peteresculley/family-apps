import type { AuthMethod } from './auth.js';

// Live updates: the WebSockets of open apps (and bots), and fanning events out to them. The sockets belong to the Durable
// Object's hibernation API, so it can be put to sleep while they stay open; what we know about each is attached to it.

interface Attached {
  userId: number;
  method: AuthMethod;
  /** The sign-in it was opened with runs out then; it is closed, and the app connects again with the new one. */
  expiresAt: number | null;
}

/** Both browsers and the Buttons helper send exactly this every 30 s; the runtime answers without waking us. */
export const PING = JSON.stringify({ type: 'ping' });
export const PONG = JSON.stringify({ type: 'pong' });

const tag = (userId: number) => `user:${userId}`;

export class Hub {
  constructor(private ctx: DurableObjectState) {
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
  }

  accept(who: Attached): Response {
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, ['live', tag(who.userId)]);
    server.serializeAttachment(who);
    server.send(JSON.stringify({ type: 'hello', userId: who.userId }));
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Accepts a WebSocket only to close it: a browser can't see the status of a refused one, but it sees the code. */
  static refuse(code: number, reason: string): Response {
    const { 0: client, 1: server } = new WebSocketPair();
    server.accept();
    server.close(code, reason);
    return new Response(null, { status: 101, webSocket: client });
  }

  publish(userIds: Iterable<number>, event: unknown) {
    const data = JSON.stringify(event);
    for (const id of userIds) {
      for (const ws of this.ctx.getWebSockets(tag(id))) if (ws.readyState === WebSocket.OPEN) ws.send(data);
    }
  }

  /** Ends a person's or bot's connections, after their access was taken away. */
  disconnect(userId: number, method?: AuthMethod) {
    for (const ws of this.ctx.getWebSockets(tag(userId))) {
      if (!method || (ws.deserializeAttachment() as Attached).method === method) ws.close(4401, 'unauthorized');
    }
  }

  private expiring() {
    return this.ctx
      .getWebSockets('live')
      .filter((ws) => ws.readyState === WebSocket.OPEN)
      .map((ws) => ({ ws, at: (ws.deserializeAttachment() as Attached).expiresAt }))
      .filter((x): x is { ws: WebSocket; at: number } => x.at !== null);
  }

  closeExpired(t: number) {
    for (const { ws, at } of this.expiring()) if (at <= t) ws.close(4000, 'sign-in expired');
  }

  nextExpiry(): number {
    return Math.min(Infinity, ...this.expiring().map((x) => x.at));
  }
}
