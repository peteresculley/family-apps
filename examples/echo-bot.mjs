// Minimal bot: receives webhook events and replies through the REST API.
// A template for wiring up OpenClaw or any other agent.
//
//   SERVER=http://localhost:3000 BOT_TOKEN=pm_... WEBHOOK_SECRET=... PORT=3999 node examples/echo-bot.mjs
//
// Register it with: npm run token:add -- openclaw --webhook http://<this-host>:3999/hook
import crypto from 'node:crypto';
import http from 'node:http';

const { SERVER = 'http://localhost:3000', BOT_TOKEN, WEBHOOK_SECRET, PORT = 3999 } = process.env;
if (!BOT_TOKEN) throw new Error('BOT_TOKEN is required');

http
  .createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', async () => {
      if (WEBHOOK_SECRET) {
        const expected = 'sha256=' + crypto.createHmac('sha256', WEBHOOK_SECRET).update(raw).digest('hex');
        const got = String(req.headers['x-signature-256'] ?? '');
        if (got.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(expected))) {
          res.writeHead(401).end('bad signature');
          return;
        }
      }
      res.end('ok'); // ack fast; do the work afterwards
      const evt = JSON.parse(raw);
      if (evt.type !== 'message.created') return;
      console.log(`${evt.sender.displayName} in #${evt.conversation.id}: ${evt.message.body}`);

      const reply = evt.message.attachment
        ? `Got your file "${evt.message.attachment.filename}"`
        : `You said: ${evt.message.body}`;
      await fetch(`${SERVER}/api/conversations/${evt.conversation.id}/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${BOT_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ body: reply }),
      });
    });
  })
  .listen(PORT, () => console.log(`echo bot listening on :${PORT}`));
