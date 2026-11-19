import crypto from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import type { DB } from './db.js';
import { getConversation, getUser, memberIds, toPublicUser, type MessageDTO, type UserRow } from './store.js';

const RETRY_DELAYS_MS = [0, 2_000, 10_000];

/**
 * When a message lands in a conversation that includes a bot with a webhook,
 * POST it to the bot. The bot replies by calling POST /api/conversations/:id/messages
 * with its API token.
 */
export function dispatchWebhooks(db: DB, log: FastifyBaseLogger, message: MessageDTO) {
  const conversation = getConversation(db, message.conversationId);
  const sender = getUser(db, message.senderId);
  if (!conversation || !sender) return;

  const bots = memberIds(db, message.conversationId)
    .filter((id) => id !== message.senderId)
    .map((id) => getUser(db, id))
    .filter((u): u is UserRow => !!u && !!u.is_bot && !!u.webhook_url);

  for (const bot of bots) {
    const body = JSON.stringify({
      type: 'message.created',
      message,
      conversation: { id: conversation.id, kind: conversation.kind, title: conversation.title },
      sender: toPublicUser(sender),
      bot: toPublicUser(bot),
    });
    void deliver(bot, body, log);
  }
}

async function deliver(bot: UserRow, body: string, log: FastifyBaseLogger) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (bot.webhook_secret) {
    headers['x-signature-256'] =
      'sha256=' + crypto.createHmac('sha256', bot.webhook_secret).update(body).digest('hex');
  }
  for (const [attempt, delay] of RETRY_DELAYS_MS.entries()) {
    if (delay) await new Promise((r) => setTimeout(r, delay));
    try {
      const res = await fetch(bot.webhook_url!, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) return;
      log.warn({ bot: bot.username, status: res.status, attempt }, 'webhook rejected');
      if (res.status >= 400 && res.status < 500) return; // don't retry client errors
    } catch (err) {
      log.warn({ bot: bot.username, err: String(err), attempt }, 'webhook failed');
    }
  }
}
