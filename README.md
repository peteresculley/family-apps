# Messages

A private WhatsApp-style chat for a few people (and bots). It's a single web app that installs on Android as a PWA and works in any laptop browser. One small Node server, one SQLite file.

- Notes to self, 1:1 chats, group chats
- Live updates over WebSocket, with catch-up after reconnects
- Photos (auto thumbnails), videos and any file up to 25 MB
- Bot API with a bearer token and signed webhooks, for OpenClaw or any agent
- No sign-up page. Accounts are created and managed from the command line.

## Run locally

Requires Node 22 (`nvm use`).

```bash
npm install
npm run user:add -- peter "Peter"          # prompts for a password; also creates "Notes to self"
npm run user:add -- wife "Wife"
npm run convo:add -- peter wife            # a 1:1 chat
npm run build && npm start                 # http://localhost:3000
```

For development, run `npm run dev:server` and `npm run dev:web` (Vite on :5173, which proxies the API).
Tests: `npm test`.

## Deploy to a VPS

1. Get a small VPS (Hetzner/DigitalOcean, about $5/mo) with Docker installed. Point a DNS name at it (your own domain, or a free one from DuckDNS).
2. On the server:
   ```bash
   git clone <this repo> messages && cd messages
   mkdir -p data && sudo chown 1000:1000 data       # the container runs as uid 1000
   printf 'DOMAIN=chat.example.com\nTZ=Europe/Berlin\n' > deploy/.env   # read by every docker compose command; TZ is for admin output
   cd deploy && docker compose up -d --build
   ```
   Caddy gets an HTTPS certificate automatically. Ports 80 and 443 must be open.
   On a 1 GB server, add swap first or the build may run out of memory.
3. Create accounts inside the container:
   ```bash
   docker compose exec app node dist/scripts/user-add.js peter "Peter"
   docker compose exec app node dist/scripts/user-add.js wife "Wife"
   docker compose exec app node dist/scripts/convo-add.js peter wife
   docker compose exec app node dist/scripts/convo-add.js peter wife --title Family   # optional group
   ```
   To reset a password, add `--reset`. That also signs out all of that user's devices.

   Managing accounts afterwards (`docker compose exec app node dist/scripts/admin.js <command>`):
   ```
   users | convos                     list accounts / conversations
   disable <user> | enable <user>     block sign-in and sign out everywhere (reversible)
   delete <user>                      permanent; removes their 1:1 chats and their group messages
   sessions <user>                    signed-in devices, with ids
   session-revoke <user> <id>|--all   sign out a device
   tokens <bot> | token-revoke <bot> <id>|--all
   ```
   A device stays signed in until it goes unused for a whole year; every launch resets that clock.
   Revoked or disabled devices are cut off within a minute, including open connections.
4. On each phone, open `https://chat.example.com` in Chrome, sign in, then choose ⋮ → **Install app** (or "Add to Home screen").
5. Backups: put `deploy/backup.sh` in cron (see the comments in the file) and copy the archives off the server.

## Bots / OpenClaw

```bash
docker compose exec app node dist/scripts/token-add.js openclaw --display OpenClaw --webhook https://<bot-host>/hook
docker compose exec app node dist/scripts/convo-add.js peter openclaw
```

This prints an **API token** and a **webhook secret**.

- **Receive:** every message in a chat the bot belongs to is POSTed to the webhook as JSON:
  `{ type: "message.created", message, conversation, sender, bot }`. It's signed with
  `X-Signature-256: sha256=<HMAC-SHA256(body, secret)>`. The bot's own messages are not sent back to it.
- **Send:** `POST /api/conversations/:id/messages` with `Authorization: Bearer <token>` and body `{ "body": "..." }`.
- **Read:** `GET /api/conversations` and `GET /api/conversations/:id/messages?limit=50&before=<id>|after=<id>`.
- **Files:** `POST /api/uploads` (multipart, field `file`) returns `{ id }`. Then send `{ "attachmentId": id }`.
  Fetch attachments with `GET /api/uploads/:id`.
- **Live (alternative to webhooks):** connect a WebSocket to `/ws` with the `Authorization: Bearer` header.

`examples/echo-bot.mjs` is a complete working bot, about 40 lines. Use it as the template for an OpenClaw bridge.

## Layout

```
server/   Fastify API, WebSocket hub, uploads, SQLite (src/), admin CLI (scripts/), tests (test/)
web/      React + Vite PWA
deploy/   docker-compose + Caddy (HTTPS) + backup script
examples/ echo bot
```

## Not yet

- **Push notifications** (Web Push). Today the phone only updates while the app is open, so this is the next thing to add.
- A Capacitor-wrapped APK, read receipts, search, message edit/delete.
