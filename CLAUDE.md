# CLAUDE.md

Seven small private family apps (Messages, To-do, Sleep, EatWell recipes, Buttons, Family, Today) on **one Cloudflare Worker, one
Durable Object with one SQLite database, one hostname, one set of accounts**. User-facing docs, deploy steps and the bot API are in `README.md`.

**Design rule: web first, native only when a browser can't do it.** Every app is a PWA. An app gets an Android APK
only when it needs a feature from outside the browser (today Sleep: Tapo cameras, reading the Tapo app's
crying notifications, a home screen widget; Family: sharing the phone's location in the background; and Today: a home
screen widget). Don't add an APK (a `mobile/` flavor, `mobile/build.mjs` `APPS`, `worker/src/apks.ts` `APPS`)
for convenience, looks or "feels more like an app"; if the web can do it, do it in the web app. Messages and To-do had
APKs once and were dropped for this reason.

## Structure

npm workspaces (`package.json`): `worker`, `server` (the old Node server, unused; see *Old server*), `web/home`, `web/messages`, `web/todo`, `web/sleep`, `web/recipes`, `web/buttons`, `web/family`, `web/today`. Node 22.

| App | URL prefix | Frontend | Server routes | DB tables |
|---|---|---|---|---|
| Sign-in + app list | `/login`, `/` | `web/home/` | `signIn.ts`, `auth.ts`, `access.ts` | `users`, `sessions`, `unlinked_logins` |
| AI assistants (MCP) | `/mcp`, `/oauth/*`, `/.well-known/*` | consent page in `oauth.ts`; list on `web/home/` | `oauth.ts`, `mcp.ts` | `oauth_clients`, `oauth_codes`, `oauth_grants`, `oauth_tokens` |
| Messages | `/c/` (chats `/c/<id>`) | `web/messages/` | `routes.ts`, `uploads.ts`, `push.ts`, `webhook.ts` | `conversations`, `members`, `messages`, `attachments`, `api_tokens`, `push_subscriptions` |
| To-do | `/t/` = Shopping, `/t/lists` = to-do lists (`/t/<id>`, repeating items `/t/<id>/repeating`) | `web/todo/` | `shopping.ts`, `todo.ts`, `todoRepeats.ts` | `shopping_items`, `todo_lists`, `todo_items`, `todo_repeats` |
| Sleep | `/s/` (`/s/history`) | `web/sleep/` | `sleep.ts`, `cries.ts`, `wakeLight.ts` | `sleeps`, `resettles`, `cries`, `cry_tokens` (children: `family_members`, + wake light columns) |
| EatWell (recipes) | `/r/` (`/r/<id>`, `/r/<id>/cook`, `/r/<id>/edit`, `/r/new`) | `web/recipes/` | `recipes.ts` | `recipes`, `recipe_versions` |
| Buttons | `/b/` (`/b/computers`) | `web/buttons/` | `buttons.ts` (+ helper `laptop-buttons/agent.mjs`) | `button_machines`, `buttons`, `button_runs` |
| Family | `/f/` = Music, `/f/meals` (`/history`, `/stats`, `/catalog`, a dish `/catalog/<id>`), `/f/map` (this phone `/f/map/phone`), `/f/people`, `/f/devices` (a light's history `/f/devices/<id>`) | `web/family/` | `music.ts` (+ helper `laptop-music/agent.mjs`), `family.ts`, `meals.ts`, `dishes.ts`, `devices.ts` (+ helper `laptop-iot/agent.mjs`), `location.ts`, `fcm.ts` | `family_members`, `cameras`, `iot_hubs`, `iot_devices`, `iot_events`, `iot_commands`, `location_people`, `location_latest`, `music_players`, `meals`, `dishes`, `dish_versions` |
| Today | `/d/` = Today, `/d/calendar`, `/d/history` (was Health at `/h/`, which redirects) | `web/today/` | `daily.ts` | `daily_items`, `daily_checks`, `daily_events` |

### Server (`worker/src/`, Cloudflare Worker + Durable Object, Hono)
- `index.ts` is the Worker: pages of the web apps (`sites.ts`), everything else goes to the one Durable Object (`server.ts`,
  always the instance named `family`). Files that exist in `worker/public/` are served without running the Worker;
  `scripts/assets.mjs` gathers them from `web/*/dist`.
- `server.ts`: the Durable Object. It **sleeps when idle and loses everything in memory** (timers and maps too); the database and
  open WebSockets survive. So keep no state in memory that matters: put it in the database or in a socket's attachment.
  There is one alarm for all timed jobs: each job has `tick()` and `next()` (when it is due), and `schedule()` sets the alarm to
  the earliest after every write. No `setInterval`.
- `app.ts` builds the Hono app and registers every app's routes and `/ws`. Register functions take `(app, s: Services)`
  (`http.ts`: database, hub, R2 bucket, time zone, …). Errors are thrown as `HttpError`.
- `sites.ts`: each app's prefix and its client-side route regex; **a new client route must be added there** or it 404s.
- `db.ts`: the Durable Object's SQLite behind a small better-sqlite3-like interface (`prepare().get/all/run`, `transaction`).
  `schema.ts`: the schema as an ordered `MIGRATIONS` array. Add schema changes as a new entry at the end; don't edit entries that
  have shipped. A new table also goes in `TABLES` (backup and restore). Limits: 100 bound values, LIKE patterns of 50 bytes.
- Sign-in: Cloudflare Access guards only `/login` and `/oauth/authorize`. **Every other route is open to the internet and must
  check who is asking itself** (`requireHuman` and the like, or its own key); a test calls them all without a sign-in. `/login`
  (`signIn.ts`) swaps Access's cookie (`CF_Authorization`, a signed token with the email, checked in `access.ts`; a month at most) for
  a session of ours: the cookie `__Host-session`, hash in `sessions`, one per device, ending after 180 days without use
  (`SESSION_IDLE_MS`). `/api/me` renews the browser's cookie. `users.email` says who it is. `POST /api/sign-out` ends one session or, with
  `everywhere`, all of them; `users.signed_out_at` then stops older Access cookies from signing in again. Approving an
  assistant needs a sign-in at Access itself, not just a session. `sessions` isn't in `TABLES` (not in backups).
  On localhost `DEV_AUTH_EMAIL` (`worker/.dev.vars`) stands in for all of it.
- `auth.ts`: session cookie (browsers, Android apps), bearer token (bots), or OAuth bearer token (a person's AI assistant).
  `requireAuth` allows all; `requirePerson` excludes bots; `requireHuman` also excludes AI assistants. Bots may only use the
  messages API.
- `hub.ts`: live updates over hibernating WebSockets. The ping text is fixed (`PING`): the runtime answers it without waking us.
- Files are in the R2 bucket `family-apps`: `uploads/`, `recipes/`, `apks/`. Pictures are made smaller in the browser
  (`web/shared/pictures.ts`); the server can't.
- Local time: Workers run in UTC. Use `localTime.ts` with the time zone `s.tz` (var `TZ`), never `getHours()` and the like.
- `oauth.ts` + `mcp.ts`: AI assistants (Claude, ChatGPT) connect at `/mcp` (remote MCP, Streamable HTTP, stateless)
  after an OAuth sign-in + consent page. Tokens (`pmo_…`, auth method `'oauth'`) act as that person. Each tool calls
  the REST API through `app.request` with the caller's token, so new REST rules apply to the tools automatically.
  When adding app features, consider adding a matching tool in `mcp.ts`.
- `push.ts`: notifications of new messages (Web Push, encrypted by hand with WebCrypto). The server pushes to all devices of the
  chat's other people; the service worker (`web/messages/public/push-sw.js`) shows nothing if Messages is on screen there, as the page
  then shows its own toast (`showToast` in `store.ts`). Someone with a socket open gets 2 s to read the message first. A subscription hangs
  on its session (cascade) and is registered again each time the app opens; not in `TABLES`. The VAPID key is made on first use
  and kept in `_meta`; a new one would need every device to open the app again.
- `shopping.ts`: the one shared shopping list. Bought items are cleared, not deleted (`cleared_at`): they are the
  buying history. A new item without labels copies them from the latest row with the same `name_key`.
- `todoRepeats.ts`: repeating to-do items. The daily job (local midnight), and each change, adds an item for each rule's
  latest due date (local dates), once per date, and not while the rule's previous item (`repeat_id`) is open.
  With `after_done` the next date is one step after `done_date` (set by `noteItemDone` when its open item is checked
  off or deleted, called from `todo.ts`) instead of the fixed schedule.
- `sleep.ts`: `resettles` are marks inside a sleep (half woke, settled again); they never split it or change its length.
  `POST /api/sleep/sleeps/:id/resettled` undoes a wake-up: the sleep is open again and its end becomes a resettle.
  `POST …/woke-up` (now, idempotent) is the camera view's button for the youngest child (`youngest` in `sleepDays.ts`);
  the Android player gets the sleep and the button's text as `wakeUp` in `GET /api/sleep/cries?since=`.
- `cries.ts`: crying detected by a camera. The Sleep APK's `CryListenerService` (notification listener) forwards the Tapo app's notification to
  `POST /api/sleep/cries` with a per-person cry token (`pmc_…`, valid only there). The camera is matched by name,
  one cry per camera per 2 min. `cries.changed` carries the new `cry` for the
  camera view's sign; the Android player asks `GET /api/sleep/cries?since=` when `/ws` says something changed.
- `recipes.ts`: shared recipes. Every change saves the old recipe in `recipe_versions` first. Pictures are
  files in R2 (an `imageUrl` is downloaded at once, public addresses only). DELETE is refused for anything but a
  person's own sign-in, so assistants can never delete. `server/src/recipeText.ts` (scaling, `{{key}}` step rendering) is imported
  by both the server and `web/recipes`. The `add_recipe` tool description in `mcp.ts` is where the AI is told how to
  write recipes (tokens, metric, step order); change it with care.
- `buttons.ts`: a press runs a script on the owner's computer. The computer runs `laptop-buttons/agent.mjs`
  (`npm run buttons`), which connects out to the WebSocket `/api/buttons/agent` with that computer's token (`pmb_…`,
  sent in a `hello` message, valid nowhere else) and reports the script file names in its folder. The server only
  ever sends `{type:'run', runId, script}`; the helper re-checks the name against the folder and runs it with no
  arguments (5 min limit). Keep it that way: never add arguments, paths or commands to the protocol. Buttons are private
  to the computer's owner unless `shared`; only the owner edits. Not for bots or OAuth (deliberately no MCP tools).
  Helper agents aren't in `hub.ts`; their sockets have the tag `agent`. Node's built-in WebSocket fires only
  `error` (no `close`) when a connection fails, so the helper reconnects from either. Setup: the helper runs as a
  service (`--install`, with only `SITE` configured) and listens on `127.0.0.1:47811`; the Computers page
  (`web/buttons/src/helper.ts`, only after a tap, like the camera relay) makes a token and POSTs it to `/setup`. The
  helper answers only `Origin` = its `SITE` (+ local dev) and `Host` = 127.0.0.1/localhost; keep both checks.
- `family.ts`: the family's people (`family_members`, each with a `relationship` seen from our children, keys and labels
  in `server/src/relationships.ts`; anyone optionally linked to a `users` row).
  It is the old `children` table renamed (ids kept): Sleep's children are its `relationship = 'child'` rows (other
  children, like cousins, aren't in Sleep), added and edited
  only here (`/api/sleep/children` is read-only). Everyone edits; OAuth reads only. Events `family.changed` +
  `sleep.changed`.
- `devices.ts`: the Family app's Devices. The two `cameras` (moved from sleep.ts; `GET /api/sleep/cameras` stays for
  old pages): name + `host` (IP address), and `tapo_account`, the Tapo account's password as the cameras check it
  (SHA-256, upper case hex; set from the Family app, which hashes it, or `npm run admin -- tapo-hash`), all for
  people only, not OAuth. The cameras are played the way the Tapo app does, not RTSP (it kept going to sleep). And home devices watched by a hub: a computer at home running `laptop-iot/agent.mjs` (`npm run iot`), which
  connects out to the WebSocket `/api/devices/agent` (tag `iot`) with its token (`pmi_…`, valid nowhere else). It reads
  its Tapo bulbs every 30 s and sends `devices` (key = the bulb's `device_id`, state) only when something changed;
  each change becomes an `iot_events` row (`state`/`unreachable`/`unwatched`, a hub gone < 2 min with nothing changed
  leaves no gap). The server only ever sends `{type:'set', cmdId, key, state}` with on/brightness/hue+saturation/
  colorTemp; the helper re-checks the key and values. Keep it that way. `iot_commands` remembers who sent a command
  (the DO forgets), so the `done` answer's state is recorded with its cause (`app` + user, `wake` + child, or `''`
  = outside the apps). `POST /api/devices/lights/:id` waits up to 10 s for that answer (in-memory waiter; fine, the
  request keeps the DO awake). Hubs and devices are shared by everyone; lights are open to OAuth (MCP `list_lights`,
  `set_light`, `light_history`), hubs and cameras are not. The Tapo account and bulb addresses never reach the
  server: the Devices page posts them to the helper's local port (`/tapo`), like the token (`/setup`); same Origin/Host
  checks as the Buttons helper (port 47812). `laptop-iot/tapo.mjs` is the Tapo local KLAP protocol.
- `music.ts`: the Family app's Music tab. A player (`music_players`) is a computer running `laptop-music/agent.mjs`
  (`npm run music`, Linux), which connects out to the WebSocket `/api/music/agent` (tag `music`) with its token
  (`pmm_…`, valid nowhere else) and reports its `songs` (names and made-up ids, never files or paths) and `state` when
  they change; the seconds are counted from `state_at`, not reported. The server only ever sends `{type:'do', cmdId,
  action}` with play (a song id + queue of ids)/pause/resume/seek/volume/autoplay/repeat (`on`)/refresh (read the folder
  again; the app asks each time it is opened), and waits up to 10 s for `done`;
  the helper re-checks everything. Keep it that way. The queue, autoplay and repeat live in the helper. **It plays only on the computer's own
  speakers** (`speakers()`: the PCI sound card's speaker port, never the default output): it switches the port back from
  headphones, moves the stream back, and pauses with an error when they are gone. ffmpeg decodes into `pacat` (ffmpeg's
  own Pulse output cuts off the end of songs). Volume is the speakers' volume. People only, no MCP tools. Its local
  setup port is 47813, with the same Origin/Host checks as the Buttons helper.
- `location.ts`: the Family app's Map, location sharing between the people in `location_people`, who are added
  only with `npm run admin -- location-allow` (never from the apps). Every route checks that list; `requireHuman`, so
  no bots or AI assistants, and deliberately **no MCP tools**. `location_latest` holds only each person's latest
  location (overwritten, no history) and is **not in `TABLES`** (not in backups; `import` clears it). Pausing deletes
  it. Locations travel only in request bodies; never log them or put them in URLs. The Family APK reports to
  `POST /api/location/report` with its phone token (`pml_…`, one phone per person, valid
  nowhere else): a fix and/or battery, moving, FCM token; an empty report is a heartbeat; the answer says whether
  sharing is paused. `location.changed` goes only to the sharers. Opening the map calls `/api/location/refresh`,
  which sends the other phones an FCM push `{type: 'refresh'}` (also `pause`/`resume`), at most once a minute each;
  pushes never carry a location. `fcm.ts` sends FCM HTTP v1 with the `FCM_SERVICE_ACCOUNT` secret (null without it;
  the tests make up one in `vitest.config.ts` and play Google in `location.test.ts`).
- `meals.ts`: the Family app's Meals, recorded and changed only through the MCP tools (`list_meals`, `add_meals`, `update_meals`,
  `delete_meals`, `meal_statistics`; assistants may delete here); the web pages only show them. One `meals` row per person per meal, on a
  local date, with the time they started eating (`time`, local HH:MM or null; never in the description; before 5:00 it is the night after the date, see
  `isAfterMidnight`), its items and their estimated nutrition as JSON; eaten together = a row each with the same content, which the tools show as one
  entry with everyone's meal ids. Only for `parent` and `child` family members; "everyone" in the tools leaves out a baby
  under 1. Any meal can change at any time, so totals and statistics are always worked out when asked for, never stored.
- `dishes.ts`: the catalog of dishes had again and again (MCP `list_dishes`, `get_dish`, `add_dish`, `update_dish`, `delete_dish`; people can also edit it
  on the web). A meal never copies a dish: its item is a `DishRef` (`{dish, version, portions, amount}` in `meals.items`), resolved into a
  `MealItem` by `catalog(db).resolve` on every read, so correcting a version (PATCH) counts for every meal that had it. A new version
  (POST `…/versions`) leaves meals alone, except those from an explicit `since` on. A meal gets the version of its date, and keeps it when
  its amount is corrected. Dishes in meals are never really deleted (`removed_at`), nor are versions in meals. Read items only through `catalog`.
- `daily.ts`: the Today app's Today tab. Items belong to a family member (`daily_items.member_id`, deleted with them);
  a check is one row per item per local date (`daily_checks`), so each day starts fresh at local midnight with no job
  to run, and the old days are the record. Removing an item archives it (`archived_at`) to keep its record. The page
  reloads at `nextDayAt`. `GET /api/daily/history?days=` (History tab, `web/today/src/stats.ts`) includes removed
  items with their last day (`until`); streaks are counted over all checks. Today counts in a rate only once done.
  The Calendar tab's events (`daily_events`) are things to do on one local date: on the Today list (`events` in
  `GET /api/daily`) on that date only, not carried over when not done, not in History, and really deleted.
  `GET /api/daily/mine` is the Android widget's list: today for the family member linked to the person asking.
  Everyone sees and checks everything; OAuth may do all but remove. MCP: `get_daily`, `daily_history`,
  `check_daily_item`, `add_daily_item`, `list_calendar`, `add_calendar_event`, `update_calendar_event`. (`/api/health` is the server's own health check, not this app: its API is `/api/daily`.)
- `wakeLight.ts`: a child's wake light. The alarm sends a light (`sendLight` returned by `registerDeviceRoutes`)
  `WAKE_COLOUR` once a nap has lasted `wake_after_min` (`family_members.wake_device_id`); once per sleep
  (`sleeps.wake_pressed_at`), not for night sleeps, not more than 15 min late, retried while the hub is offline.
  (`family_members.wake_button_id` is left over from when it pressed a Buttons button; unused.)
- `server/src/sleepDays.ts`: the sleep day/night rules, imported by both the server and `web/sleep/src/analysis.ts`.
- `server/src/relationships.ts`: the Family app's relationships, shared by the server and `web/family`.
- `server/src/nutrition.ts`: kinds of meals, nutrients, and adding them up, shared by the server and `web/family`. Nutrients with `of` (saturated fat, sugar, the kinds of fiber) are parts
  and optional: a sum without them for everything lists them in `partial` (shown as "≥"), never a total that is silently too low. `confidence` (0 to 1, shown in %) is per food, averaged by calories.
  `npm run admin -- nutrition` lists recorded foods that lack some, and adds estimates from a file, only where missing.
- `server/src/lightText.ts`: colour names and descriptions of a light's state, for the MCP tools and `web/family`.
- `store.ts`: shared helpers (`HttpError`, `now`, `personIds`), accounts and tokens.
- `admin.ts`: account administration and backups over `POST /api/admin/<command>` with the `ADMIN_TOKEN` secret, for
  `scripts/admin.mjs` (`npm run admin`; `--live` for the real site, settings in `worker/.admin.env`).
- `usage.ts`: how the apps are used, to improve them; nothing of it is shown in the apps, only through MCP (`usage_summary`, `usage_counts`,
  `usage_events`, also for the other person's use). `POST /api/usage` takes events from the pages (`web/shared/track.ts`, started in every
  `main.tsx`), Messages' service worker and the Android side (`Usage.java`: watching the cameras as `full screen`/`floating window`/`screen off`, widget taps).
  The server adds requests per hour (`countRequests`, before all routes), changes, refusals and MCP tools. New pages, dialogs (`role="dialog"`)
  and buttons are recorded by themselves; use `track`/`startSpan` only for what a page can't show (like the cameras). **Never record what people write
  or see**: a button's text only when it is wording in our code (`ownWords` in `web/shared/vite.ts`, collected at build time), ids left out of addresses.
  Tracking must never throw or be waited for. Stretches of time are cut at each full hour (`cont`), and sent again as they grow (same `key`).
  Kept for two years; not in `TABLES` (too big for a backup in memory).
- `improve.ts`: the apps improving themselves (the nightly run is `laptop-improve/`, below). `complaints`: what annoys people, from "Something annoying?" in
  every app's menu (`web/shared/Feedback.tsx`), by voice or typed, or from MCP `report_problem`. Speech is written down at once by Workers AI (`s.transcribe`, Whisper;
  the `AI` binding is always Cloudflare's, so the tests replace it) and the recording is not kept; only when that fails it waits in R2 `complaints/` for the
  nightly run. `improvements`: every change made or proposed, with evidence, prediction and what came of it; `improvement_answers`: "Better?", asked
  of whoever complained, 12 h after shipping, at most one a day. `improvement_nights`: a summary per night. The run has its own token (`pmn_…`, hash in `_meta`),
  valid for `/api/improve/*` and for reading usage and improvements (`orImprover`), nothing else. Only people approve proposals. MCP: `improvement_report`, `decide_improvement`.
- `unknownRoutes.ts`: unmatched requests are counted per day instead of logged.
- Tests: `worker/test/` (vitest in the Workers runtime; `harness.ts` has the fakes for everything on the internet), and
  `helper.node.test.ts`, which runs the real Buttons, home devices (against a fake Tapo bulb) and music helpers (with fake sound programs)
  against a local copy. Family and Devices tests are in `family.test.ts`, Music's in `music.test.ts`, Meals' in `meals.test.ts`, notifications' in `push.test.ts`, Today's in `daily.test.ts`, usage in `usage.test.ts`, the web apps' API client in `webApi.test.ts`, improvements in `improve.test.ts` and the nightly run's limits in `improve.node.test.ts`. Run with `npm test` from the root.

### Old server (`server/`)
Not used any more; it goes away once the move to Cloudflare has settled. Until then `recipeText.ts`, `sleepDays.ts`,
`lightText.ts`, `nutrition.ts`, `relationships.ts` and `localTime.ts` in `server/src/` are shared with `worker/` and `web/`.

### Frontends (`web/`, React + Vite PWAs)
- Each app's `vite.config.ts` calls `appConfig()` from `web/shared/vite.ts` with its `base` (= prefix = PWA
  scope, so each installs as its own PWA) and dev port: messages 5173, todo 5174, sleep 5175, recipes 5176, buttons 5177, family 5178, today 5179.
- `web/shared/`: API client + sign-in redirect (`api.ts`; every API answer must be JSON: one that can't be read was cut off and counts as failed, a GET is
  asked again once; read answers to your own `fetch` with `readAnswer`), shrinking pictures (`pictures.ts`), WebSocket live updates (`live.ts`), tiny router and
  store, `Dialog`/`Menu` components, `base.css`.
- Each app has `src/api.ts`, `src/store.ts`, `src/App.tsx` and `src/pages/`.
- Sleep app: day-based analysis happens in local time (`web/sleep/src/analysis.ts`, rules in
  `server/src/sleepDays.ts`). A "day" runs from `DAY_START_HOUR` (19:00, 7 pm) to 19:00 the next day; sleeps
  starting 19:00–06:00 count as night. The server stores epoch-ms start/end times; the MCP tools use its `TZ`.
- Sleep app: `ChildPager.tsx` swipes between children on Today (cameras, logging, and the last thing logged) and History (averages, chart, the whole log). Sleeps are loaded for every child, and
  how pages are shown (`useView` in `store.ts`) is shared by all. Keep transforms off its pages at rest: they hold
  `position: fixed` dialogs.

### Android apps (`mobile/`, Capacitor 8, not an npm workspace)
- One Gradle project with a product flavor per app that needs native features (see the design rule above): `sleep`
  (`family.apps.sleep`), `family` (`family.apps.family`) and `today` (`family.apps.today`). It loads the live site via Capacitor `server.url` (`https://<host>/s/`), so web
  changes need no new APK.
- `mobile/build.mjs` (`npm run build` in `mobile/`) writes the gitignored `android/app/src/<flavor>/` (capacitor
  config with `SERVER_URL` from `mobile/.env`, icon from `web/<app>/public/icon-maskable-512.png`, colour), creates
  the signing key on first run, and outputs `mobile/dist/<flavor>.apk`. Phones download them from the home page;
  the server serves `apks/<app>.apk` from R2 (`worker/src/apks.ts`), with the version code from `apks/<app>.json` (written by
  the build, uploaded with it) in `GET /api/apks`.
- `Updater` (all apps) updates the app itself: an exact alarm at 7:00 local time starts an expedited job (any network) that asks
  `/api/apks` with the WebView's session cookie, downloads into a `PackageInstaller` session and installs without asking
  (Android 12+, once *Install unknown apps* is allowed). Installing kills the app, and by the owner's choice it is **not** held
  back by anything, not even playing cameras: nobody watches them at 7:00. If someone starts running the cameras all night, or a
  feature must not be interrupted at 7:00, remind them of this. It says nothing unless Android refuses the update. An uploaded APK reaches
  every phone by itself, so test it before `npm run upload`; going back needs a new build (the version must be higher).
- Native code in `android/app/src/main/java/family/apps/`: `MainActivity` (downloads), `CameraPlayerPlugin` +
  `CameraPlayerActivity` (Media3 player, one or two cameras stacked; swiping goes through each camera and both, from `all` in its options, and keeps the
  streams that stay; the floating window's buttons are drawn by Android, which gives only small icons and no sign of a tap, so the time asleep there is an icon; the plugin was `RtspPlayer` before, and the page
  tells an APK that old to update). It plays the cameras over the Tapo app's own protocol, with the hash from the
  server: `TapoDataSource` (port 8800, digest login, AES-decrypted MPEG-TS, after go2rtc's pkg/tapo) + `TapoStream`
  (no access unit delimiters in the H264, so `FLAG_DETECT_ACCESS_UNITS`; Tapo's own G.711 sound stream types).
  `CryListenerService` + `CryListenerPlugin` (Sleep flavor only, via `@bool/cry_listener`):
  reads the Tapo app's crying notifications and POSTs them to `/api/sleep/cries` with the person's cry token. The two camera addresses are stored on the
  server (`/api/devices/cameras`, set in the Family app; not available to OAuth/MCP, with the Tapo hash) and cached in localStorage. The web side detects the app via `web/shared/native.ts`;
  keep plugin method signatures stable, since installed APKs only change when someone reinstalls.
- `SleepWidget` (Sleep flavor only, via `@bool/sleep_widget`): home screen widget, a row per child, youngest on top, white =
  awake, black = asleep. Asks `GET /api/sleep/status` with the WebView's session cookie: every 15 min (JobScheduler), on
  leaving the app, and on unlocking the phone if `CryListenerService` runs. The minutes count by themselves: a `TextClock` in
  a made-up time zone in which the child fell asleep or woke up at 0:00.
- `TodayWidget` (Today flavor only, via `@bool/today_widget`): home screen widget with the signed-in person's list for today,
  ticks shown but nothing to press; a tap opens the app. Asks `GET /api/daily/mine` every 15 min (JobScheduler), on leaving
  the app, and just after midnight (alarm). Its colours are resources, so it follows dark mode.
- `Usage` (all flavors): records camera watching and widget taps for `worker/src/usage.ts`; what couldn't be sent waits in its preferences.
- Location sharing (Family flavor only) is in `android/app/src/location/` (Java, its own manifest with the location
  permissions, Play services location, Firebase Messaging, WorkManager; added to the `family` source set in
  `build.gradle`, so the others have none of it; `MainActivity` registers `LocationPlugin` by name when it exists). `Tracker`:
  still = no location updates, woken by an activity transition or leaving a geofence; moving = fused balanced power,
  3 min / 50 m, batched, back to still on `STILL` or after 12 min without a fix. Only the newest fix is kept and
  uploaded (`UploadWorker`, at most every 5 min), plus a 45-min heartbeat. `PushService` handles the FCM pushes.
  No foreground service (deliberately: no permanent notification). Per-day counters for the debug screen in `Stats`.
  The web side is `web/family/src/phone.ts` + `pages/PhonePage.tsx`. `mobile/build.mjs` writes Firebase's strings
  from `mobile/google-services.json` (gitignored) into the family flavor; without it there are no pushes.

### Cameras in a computer's browser (`laptop-cameras/`, not an npm workspace)
- `npm run cameras` runs `relay.mjs` on the person's own computer: it downloads a pinned go2rtc (SHA-256 checked) and
  turns the cameras' Tapo streams (go2rtc's `tapo://admin:<hash>@<host>`) into WebRTC. The page talks only to the
  relay on `http://127.0.0.1:47801` (`POST /play {host, hash, sdp}`, both checked before they go into go2rtc), which
  answers only `SITE` (from `laptop-cameras/.env`, else `mobile/.env`'s `SERVER_URL`) and local dev origins; go2rtc's
  API stays on an internal port. Streams are added with PATCH (memory only), so the hash isn't written to disk.
- `web/sleep/src/laptopPlayer.ts` has a `play()` with the same options as the native `CameraPlayer`, so `camera.ts`
  uses whichever exists. `pages/CameraView.tsx` copies `CameraPlayerActivity` (NOT LIVE watchdog, reconnects, crying
  sign, woke-up button, swiping); keep the two in step. The browser only looks for the relay after it was found once (⋮ → Cameras on this
  computer), so nobody else gets a local-network permission prompt.

### The nightly run (`laptop-improve/`, not an npm workspace)
- Part of the app, though it runs on one computer at home: a crontab line at 2:00 (`npm run improve -- install`), from its own checkout in
  `~/.local/share/family-apps-improve/repo`, which it sets to `origin/main` each time. So **`main` can have commits from the night**: pull before working.
- `run.mjs`: every night a summary of the usage; on Tuesdays and Fridays (first 2027-01-08) it also checks earlier changes against their predictions (keep/undo), and
  decides. Claude runs with `--restricted`: it reads that night's data and reads or edits files, no commands, no internet, no MCP. The program does the rest: `rules.mjs`,
  type checks, all tests, a review by a second Claude, then push, `deploy/deploy.sh`, and putting the old version back if the site doesn't answer.
- `rules.mjs` is what may ship without a person, agreed with the owner: only faults and small complaint fixes; everything else is a proposal a person approves.
  Never sign-in, deleting data, the schema, location, cameras, helpers, `mcp.ts`, usage tracking, `mobile/` or itself. **Don't widen this unless the owner asks.** A new app or
  route file must be added to `ALLOWED` to be included.
- `prompts.mjs`: what Claude is asked. Commits it makes end with `Improvement #<id>`.
- Try changes with `npm run improve -- run --dry` (`--decide` for a decision night): nothing is recorded, pushed or deployed.

## Commands
- **Node 22 is required** (`.nvmrc`). A SessionStart hook (`.claude/hooks/use-nvmrc-node.sh`) puts it on
  PATH for Claude Code's Bash commands. If `node -v` still shows an older version, run
  `source ~/.nvm/nvm.sh && nvm use` in the same command as `npm test` (not piped, or it runs in a subshell).
  On Node < 22.12 the tests stop with a "Node … is too old" error.
- Developers use Linux and Windows (Claude Code runs its commands in Git Bash there; the nvm hook does nothing
  without `~/.nvm`, so Node 22 must be installed normally). Keep scripts working in both: plain `bash`, `git`, `ssh`
  and npm scripts, no Linux-only tools like `rsync`. `.gitattributes` keeps every checkout LF; don't remove it.
- `npm run build` builds all frontends and gathers them for the Worker. `npm run dev:server` then runs it all at
  http://localhost:8787 (wrangler dev), with data in `worker/.wrangler/`.
- Dev: `npm run dev:server` plus `dev:messages` / `dev:todo` / `dev:sleep` / `dev:family` / ….
- Type-check the server: `npm run check -w worker`. A frontend: `npx tsc --noEmit -p web/<app>`.

## Working together
Two people (each with their own Claude) work on this repo and deploy it, straight on `main`.
- Start each piece of work with `git pull --rebase`, and pull again before pushing.
- Commit, push, then deploy. Only deploy what is pushed.

## Deploy
`mobile/` is not part of a deploy. Adding a new app means updating the root `package.json` workspaces and `build`
script, `APPS` in `worker/scripts/assets.mjs`, and `sites.ts`.

- **Deploy with `deploy/deploy.sh`** (after `npm test` passes and the commit is pushed). It refuses unless the
  checkout is clean `main` and equal to `origin/main`, so a stale checkout can't roll the live site back. If it
  refuses, fix the cause it names (pull/rebase, push); don't work around it.
- It needs Wrangler logged in to the family's Cloudflare account. Secrets (`ACCESS_TEAM`, `ACCESS_AUD`, `ADMIN_TOKEN`) are set on the
  Worker, not in the repo.
- **Never delete the Worker, its Durable Object or the R2 bucket, and never add a `deleted_classes` migration**: they are the data.
- Logs: `npx wrangler tail family-apps`, or Workers → family-apps → Observability.
- The repo is public: don't commit secrets, server addresses or passwords.

## Android APKs
Only the person who has the signing key (`mobile/release.jks` + `mobile/keystore.properties`, gitignored) builds
APKs. **Without that key, don't run `npm run build` in `mobile/`**: its first run creates a new key, and APKs signed
with a different key can't update the apps already on the phones. Most changes are web-only and need no new APK;
if a change to `mobile/` is needed, commit it and leave the build and upload to the key holder.
