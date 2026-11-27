# CLAUDE.md

Three small private family apps (Messages, To-do, Sleep) on **one Node server, one SQLite file, one hostname,
one set of accounts**. User-facing docs, deploy steps and the bot API are in `README.md`.

## Structure

npm workspaces (`package.json`): `server`, `web/home`, `web/messages`, `web/todo`, `web/sleep`. Node 22.

| App | URL prefix | Frontend | Server routes | DB tables |
|---|---|---|---|---|
| Sign-in + app list | `/` | `web/home/` | `auth.ts`, login routes in `routes.ts` | `users`, `sessions` |
| AI assistants (MCP) | `/mcp`, `/oauth/*`, `/.well-known/*` | consent page in `oauth.ts`; list on `web/home/` | `oauth.ts`, `mcp.ts` | `oauth_clients`, `oauth_codes`, `oauth_grants`, `oauth_tokens` |
| Messages | `/c/` (chats `/c/<id>`) | `web/messages/` | `routes.ts`, `uploads.ts`, `webhook.ts` | `conversations`, `members`, `messages`, `attachments`, `api_tokens` |
| To-do | `/t/` = Shopping, `/t/lists` = to-do lists (`/t/<id>`) | `web/todo/` | `shopping.ts`, `todo.ts` | `shopping_items`, `todo_lists`, `todo_items` |
| Sleep | `/s/` (`/s/trends`) | `web/sleep/` | `sleep.ts` | `children`, `sleeps`, `cameras` |

### Server (`server/src/`, Fastify + better-sqlite3)
- `app.ts` builds the app and registers every app's routes, `/ws`, and `sites.ts`.
- `sites.ts` serves each built frontend (`web/<app>/dist`) under its prefix. The `APPS` list there holds each
  app's prefix and its client-side route regex; **a new client route must be added there** or it 404s.
- `db.ts`: schema as an ordered `MIGRATIONS` array tracked by `PRAGMA user_version`. Add schema changes as a new
  entry at the end; don't edit entries that have shipped.
- `auth.ts`: session cookie (browsers), bearer token (bots), or OAuth bearer token (a person's AI assistant).
  `requireAuth` allows all; `requirePerson` excludes bots. Bots may only use the messages API; to-do and sleep use `requirePerson`.
- `hub.ts`: WebSocket fan-out for live updates in all three apps.
- `oauth.ts` + `mcp.ts`: AI assistants (Claude, ChatGPT) connect at `/mcp` (remote MCP, Streamable HTTP, stateless)
  after an OAuth sign-in + consent page. Tokens (`pmo_…`, auth method `'oauth'`) act as that person. Each tool calls
  the REST API through `app.inject` with the caller's token, so new REST rules apply to the tools automatically.
  When adding app features, consider adding a matching tool in `mcp.ts`.
- `shopping.ts`: the one shared shopping list. Bought items are cleared, not deleted (`cleared_at`): they are the
  buying history. A new item without labels copies them from the latest row with the same `name_key`.
- `sleepDays.ts`: the sleep day/night rules, imported by both the server and `web/sleep/src/analysis.ts`.
- `store.ts`: shared helpers (`HttpError`, `now`, `personIds`, session pruning).
- `unknownRoutes.ts`: unmatched requests are counted per day instead of logged.
- Admin CLI in `server/scripts/` (`admin.ts`, `user-add.ts`, `convo-add.ts`, `token-add.ts`).
- Tests: `server/test/api.test.ts` (vitest). Run with `npm test` from the root.

### Frontends (`web/`, React + Vite PWAs)
- Each app's `vite.config.ts` calls `appConfig()` from `web/shared/vite.ts` with its `base` (= prefix = PWA
  scope, so each installs as its own PWA) and dev port: messages 5173, todo 5174, sleep 5175.
- `web/shared/`: API client + login redirect (`api.ts`), WebSocket live updates (`live.ts`), tiny router and
  store, `Dialog`/`Menu` components, `base.css`.
- Each app has `src/api.ts`, `src/store.ts`, `src/App.tsx` and `src/pages/`.
- Sleep app: day-based analysis happens in local time (`web/sleep/src/analysis.ts`, rules in
  `server/src/sleepDays.ts`). A "day" runs from `DAY_START_HOUR` (19:00, 7 pm) to 19:00 the next day; sleeps
  starting 19:00–06:00 count as night. The server stores epoch-ms start/end times; the MCP tools use its `TZ`.

### Android apps (`mobile/`, Capacitor 8, not an npm workspace)
- One Gradle project, three product flavors (`messages`, `todo`, `sleep`) = three apps (`family.apps.<flavor>`).
  Each loads the live site via Capacitor `server.url` (`https://<host>/c/` etc.), so web changes need no new APK.
- `mobile/build.mjs` (`npm run build` in `mobile/`) writes the gitignored `android/app/src/<flavor>/` (capacitor
  config with `SERVER_URL` from `mobile/.env`, icon from `web/<app>/public/icon-maskable-512.png`, colour), creates
  the signing key on first run, and outputs `mobile/dist/<flavor>.apk`. Phones download them from the home page;
  the server serves `<data>/apks/<app>.apk` (`server/src/apks.ts`).
- Native code in `android/app/src/main/java/family/apps/`: `MainActivity` (downloads), `RtspPlayerPlugin` +
  `RtspPlayerActivity` (Media3 RTSP player, one or two streams stacked). The two camera addresses are stored on the
  server (`/api/sleep/cameras`, not available to OAuth/MCP since they hold passwords) and cached in localStorage. The web side detects the app via `web/shared/native.ts`;
  keep plugin method signatures stable, since installed APKs only change when someone reinstalls.

## Commands
- **Node 22 is required** (`.nvmrc`). A SessionStart hook (`.claude/hooks/use-nvmrc-node.sh`) puts it on
  PATH for Claude Code's Bash commands. If `node -v` still shows an older version, run
  `source ~/.nvm/nvm.sh && nvm use` in the same command as `npm test` (not piped, or it runs in a subshell).
  On Node < 22.12 the tests stop with a "Node … is too old" error.
- `npm run build` builds all frontends, then the server. `npm start` runs it at http://localhost:3000.
- Dev: `npm run dev:server` plus `dev:messages` / `dev:todo` / `dev:sleep`. Build `web/home` once first
  (`npm run build -w web/home`) since the dev servers proxy `/` to the server.
- Type-check a frontend: `npx tsc --noEmit -p web/<app>`.

## Deploy
`Dockerfile` + `deploy/docker-compose.yml` (Caddy for HTTPS, `deploy/backup.sh`). `mobile/` is not part of the image. Adding a new app means
updating the root `package.json` workspaces and `build` script, the `Dockerfile` COPY lines, and `sites.ts`.
