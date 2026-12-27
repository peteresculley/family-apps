import type { AuthMethod } from './auth.js';

// Live updates: the WebSockets of open apps (and bots), and fanning events out to them. The sockets belong to the Durable
// Object's hibernation API, so it can be put to sleep while they stay open; what we know about each is attached to it.

interface Attached {
  userId: number;
  method: AuthMethod;
  /** sha256 of the session or token it was opened with. */
  credentialHash: string;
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

  /** Whether this person has any of the apps open somewhere (perhaps in the background). */
  isConnected(userId: number): boolean {
    return this.ctx.getWebSockets(tag(userId)).some((ws) => ws.readyState === WebSocket.OPEN);
  }

  /** Ends a person's or bot's connections (all, of one kind, or of one session), after their access was taken away. */
  disconnect(userId: number, method?: AuthMethod, credentialHash?: string) {
    for (const ws of this.ctx.getWebSockets(tag(userId))) {
      const a = ws.deserializeAttachment() as Attached;
      if ((!method || a.method === method) && (!credentialHash || a.credentialHash === credentialHash)) ws.close(4401, 'unauthorized');
    }
  }
}
