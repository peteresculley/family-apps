import type { WebSocket } from 'ws';

/** Tracks open WebSocket connections per user and fans events out to them. */
export class Hub {
  private sockets = new Map<number, Set<WebSocket>>();

  add(userId: number, ws: WebSocket) {
    let set = this.sockets.get(userId);
    if (!set) this.sockets.set(userId, (set = new Set()));
    set.add(ws);
    ws.on('close', () => {
      set!.delete(ws);
      if (set!.size === 0) this.sockets.delete(userId);
    });
  }

  publish(userIds: Iterable<number>, event: unknown) {
    const data = JSON.stringify(event);
    for (const id of userIds) {
      for (const ws of this.sockets.get(id) ?? []) {
        if (ws.readyState === ws.OPEN) ws.send(data);
      }
    }
  }

  closeAll() {
    for (const set of this.sockets.values()) for (const ws of set) ws.close(1001, 'shutdown');
  }
}
