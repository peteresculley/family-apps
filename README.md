# Family apps

Seven small private apps for a few people, running on Cloudflare: one Worker, one database, one hostname and one set of accounts.
Each installs on Android as its own PWA and works in any laptop browser.

| Path | |
|---|---|
| `/` | Links to the apps, once signed in |
| `/c/` | **Messages**: WhatsApp-style chat (below). Chats at `/c/<id>` |
| `/t/` | **To-do**, in two sections. **Shopping** (`/t/`): one family shopping list with labels (e.g. a shop or aisle), a priority (high, medium or low: a red or blue border, high first in every sort; set it by tapping an item), filter (by label and priority) and sort ("My order", which you change by dragging items by their dots handle, also within each label under "By label"); bought items are kept as history, so adding something bought before suggests it and brings back its labels. **To-do** (`/t/lists`): lists that are *personal* (only you) or *shared* (everyone), each at `/t/<id>`; drag an item by its dots handle to reorder the list. **Repeating items** (list menu → Repeating items, `/t/<id>/repeating`): e.g. "every week: call about ID card" adds that item, with its assignee, to the list on schedule, but not while the one added last time is still open; set "Counting from" to *When the last one is done* to have it come back that long after the last one was checked off or deleted instead. Deleting an item (or buying one) shows an Undo bar for 6 seconds; the delete is only sent when it closes. Changes show up live. |
| `/s/` | **Sleep**: a button for each baby camera and for both, and log when each child falls asleep and wakes up; the last thing logged can be corrected or removed right there. **History** (`/s/history`) has night vs naps, average bedtime / wake-up, average wake window and a chart over 7, 14 or 30 days, with the whole log of those days below, where everything can be changed. **Resettling** marks a moment they half woke and were settled again, without splitting the sleep; after a wake-up, **Was resettled** opens the sleep again and keeps that time as a resettling (offered for 2 hours). Every person sees every child; the children are the ones in Family |
| `/r/` | **EatWell**: the family recipes, mostly saved by Claude or ChatGPT ("add this recipe to EatWell"). Search by title, ingredient or tag; each recipe records who added it. Steps reference ingredients as `{{key}}`, so they show their own amounts, scaled to the servings you pick. **Cook** shows one big step at a time and keeps the screen on. **Add to shopping list** puts the ingredients on the To-do shopping list at the chosen servings. Every edit keeps the previous version (**History** in the recipe menu, with Restore). Pictures are stored on the server (from a link an assistant passes, or a photo you add), and recipes and pictures stay readable offline. Recipes can only be deleted in the app, not by an assistant |
| `/b/` | **Buttons**: big buttons on your phone that run scripts on your own computer (below). Each has a name, icon and colour, can ask before running, and shows how its last run went and what the script printed. Yours only, unless you share one: then everyone can see and press it, and only you can change it. Computers and their scripts at `/b/computers` |
| `/f/` | **Family**, in five tabs. **Music** (`/f/`): pick a device, then play its songs, with the place in the song and the volume; several devices can play at once (below). **Meals** (`/f/meals`): what each of the parents and our children ate today, each meal with when it started, its items and their estimates as on a nutrition label: calories, fat (and how much is saturated), carbs (sugar), fiber (soluble and insoluble), protein, and how sure they are; "≥" means a part isn't known for every food; the days before (`/f/meals/history`) and averages with a chart over 7, 30 or 90 days (`/f/meals/stats`). Meals are recorded and corrected by telling Claude or ChatGPT ("we all had pancakes for breakfast"), for any day; the app only shows them. The **catalog** (`/f/meals/catalog`) holds the dishes had again and again, with what is in one usual portion; meals refer to it ("a third of a plate of lasagna"), so correcting a dish corrects every meal that had it, while a new version (made differently now) counts only from then on. Claude or ChatGPT keep it up, and it can be edited in the app. **Family** (`/f/people`): the family's people, each with their relationship (Sleep tracks the ones marked "Our child"; anyone can be linked to their sign-in). **Map** (`/f/map`, only for the people who share their location, below): where each of them is, as their phone last said. **Devices** (`/f/devices`): the smart lights at home (on/off, brightness, colour, for everyone) with each light's history at `/f/devices/<id>`, the two baby cameras' addresses, and the computer at home that watches the devices (below) |
| `/d/` | **Today**, the daily tasks. **Today** tab (`/d/`): what each person in Family takes or does every day (vitamins, exercise), amount and all in one line. Everyone sees and checks off everyone's; checked items stay ticked until midnight, when the list starts fresh. **Calendar** (`/d/calendar`): a month of things to do on one day only ("Dentist 14:30"), each for one person; on that day they are at the top of their Today list, and the next day they are gone from it, done or not (the calendar keeps them). Each item shows the last 7 days as dots, and removing an item keeps its record. **History** (`/d/history`): over 7, 30 or 90 days, each person's share done, a calendar of the days (green: all done, red: none) and per item its rate, current streak and best streak |

Cloudflare Access signs people in (e.g. with Google), once for all the apps; who you are here goes by your email. After that a
device stays signed in for as long as it is used (it ends after 180 days without). **Sign out everywhere**, at the bottom of the
home page, ends that on all your phones and computers at once. An app
opened while signed out sends you there and comes back afterwards. The apps don't link to each other or to `/`. Bots can only use the messages API.

## Messages

- Notes to self, 1:1 chats, group chats
- Live updates over WebSocket, with catch-up after reconnects
- Photos (with thumbnails), videos and any file up to 25 MB
- Bot API with a bearer token and signed webhooks, for any agent
- No sign-up page. Accounts are created and managed from the command line.

**Notifications:** tap **Turn on** above the chats, once on each device. A new message then shows as a notification when Messages isn't on
screen, or as a banner inside the app when another chat is open. A message you read right away on one device doesn't
notify the others. On an iPhone, first add Messages to the home screen. They go through the browser's push service
(Google, Mozilla or Apple), encrypted so that only your browser can read them. Signing a device out stops them.

## Run locally

Requires Node 22 (`nvm use`).

```bash
npm install
printf 'DEV_AUTH_EMAIL=ann@example.com\nADMIN_TOKEN=dev\n' > worker/.dev.vars   # who you are on localhost
npm run build && npm run dev:server
npm run admin -- user-add ann "Ann" ann@example.com                             # in another terminal
npm run admin -- user-add bob "Bob" bob@example.com
npm run admin -- convo-add ann bob                                              # a 1:1 chat
```

Then open http://localhost:8787. The data is in `worker/.wrangler/`.

For development, add one or more of `npm run dev:messages` (http://localhost:5173/c/), `dev:todo` (:5174/t/) and
`dev:sleep` (:5175/s/); Vite proxies the API to the server. Tests: `npm test`.

## Deploy to Cloudflare

It is meant to fit the free plan. `server/` is the old Node server, kept only until the move is finished.

1. Log in: `npx wrangler login`. Turn on R2 (in the dashboard) and make the bucket: `npx wrangler r2 bucket create family-apps`.
2. `npm install && npm run build && npm run deploy -w worker`.
3. Attach your hostname: dashboard → Workers → *family-apps* → Settings → Domains & Routes → Custom domain.
4. In Zero Trust → Access → Applications, add one self-hosted application with two destinations: `<hostname>/login` and
   `<hostname>/oauth/authorize` (approving an AI assistant). Policy: allow the family's emails. Leave **Cookie path attribute** off.
   Everything else is reachable without Access, and the server checks each request itself: a session (below), or the key of a
   bot, assistant, helper or phone.

   The Android apps can't use Google's sign-in (Google refuses in-app browsers), so also have the **One-time PIN** login
   method. If you add a second hostname, turn off **Eager redirect cookie**: it sends people through every hostname after signing
   in, which throws the Sleep Android app out to the browser.
5. Give the Worker its secrets, each with `npx wrangler secret put <name>` in `worker/`: `ACCESS_TEAM` (the Zero Trust team name),
   `ACCESS_AUD` (the application's audience tag), `ADMIN_TOKEN` (a long random text). Optional: `FCM_SERVICE_ACCOUNT`, for
   the Family app's pushes (see *Location sharing*).
6. Put `SITE=https://<hostname>` and the same `ADMIN_TOKEN=` in `worker/.admin.env` (not in git), and make the accounts with
   `npm run admin -- --live user-add …` as above. `npm run admin` lists all its commands (`users`, `link`, `disable`, `delete`,
   `convos`, tokens, …). Someone who signs in with an email nobody has sees "Not linked yet" and shows up in `users`;
   `link <user> <email>` connects them.
7. On each phone, open the site in Chrome and sign in. Then open each app you want from the list
   and choose ⋮ → **Install app** (or "Add to Home screen"). Each one installs separately.

Afterwards, `deploy/deploy.sh` deploys the pushed `main`. To cut off a lost phone, use **Sign out everywhere**, or `npm run admin -- --live devices <user>` and
`sign-out <user> <id>` (without the id: all their devices). To cut someone off altogether, use `disable`; taking their email out of the
Access policy only stops new sign-ins.

**Backups:** Cloudflare can take the database back to any moment of the last 30 days (Durable Objects point-in-time recovery; that takes a few lines of code in `server.ts`).
For a copy of your own: `npm run admin -- --live backup family.json` (the database, not the files in R2).

## Android apps (and the baby camera)

`mobile/` builds an Android app only for an app that needs something a browser can't do: Sleep (the Tapo baby cameras,
the crying notifications, and a home screen widget), Family (sharing your location in the background) and Today (a home screen widget). The others are installed as PWAs. The app is a
thin [Capacitor](https://capacitorjs.com) shell that shows the live web app from your server. Deploying the server
as usual updates it too. A new APK is only needed when something in `mobile/` changes.

What they add over the PWAs:
- **Today: the home screen widget.** Your own list for today, from the calendar and the daily items, with the done ones
  ticked. It only shows them; tap it to open the app. Long-press the home screen → **Widgets** → **Today** to add it. It's
  up to date when you leave the app and right after midnight, and otherwise within about 15 minutes. You must be linked to your
  sign-in in Family (`/f/people`).
- **Sleep: the baby cameras.** The buttons at the top of the Today tab open either of the two cameras, or both at once (one
  above the other), full screen with sound. Browsers can't play the cameras, so the phone plays them the way the
  Tapo app does (port 8800; not RTSP, which kept going to sleep), directly from the cameras, at their smaller stream
  (1280×720). It works on the home Wi-Fi, and no video goes through the server. The cameras' names and IP addresses,
  and the Tapo account's password they need (**Family → Devices → Change the cameras**;
  only a SHA-256 hash of the password is kept, which is what the cameras check) are shared by everyone:
  they're stored on the server and each phone keeps a copy so the button works at once. AI assistants can't read
  them. `npm run admin -- --live tapo-hash` sets the password from a computer. APKs from before the Tapo protocol
  can't play the cameras any more; their camera buttons say to install the new one. The minimize button or going home shrinks the camera (or both) into a floating window that keeps
  playing, with sound, while you use the phone; drag the window to the bottom (or tap it, then ✕) to close it.
  Back (button or gesture) closes the camera.
  Full screen, swipe left for the next view and right for the one before, round and round: the first camera, the second,
  both. A camera that is in the next view too plays on without a gap. Needs the APK from this version or later.
  Full screen, each camera zooms on its own: pinch to zoom, drag to move around a zoomed picture, double-tap to zoom
  in there (or, when zoomed, back out). It always opens zoomed out, and goes back out for the floating window.
  Zooming needs the APK from this version or later.
  If no new picture has arrived from a camera for 2 seconds, a big red **NOT LIVE** sign covers it, saying how long
  it has been. Each camera reconnects by itself (a full reset, like closing and reopening it) when its picture stops
  for 3 seconds, a connection shows nothing within 10 seconds, or the stream fails. Tap the sign to reconnect at once.
  Watching both needs the APK from this version or later; older ones show only the first camera.
  **Crying:** while a camera is open (also in the floating window), a half-transparent sound sign pulses over its
  picture for a few seconds whenever that camera reports crying (see *Crying alerts* below), in case the phone's
  sound is off. If the crying camera isn't the one open, or isn't known, the sign shows on every picture. Needs the
  APK from this version or later.
  **Time asleep:** while the youngest child is asleep, how long shows above the picture. On the floating window, tap the
  window and it shows at the bottom right (needs the APK from this version or later).
  **Woke up:** while the youngest child is asleep, a button (*<name> woke up*; above the time with one camera, between the
  pictures with both) logs the wake-up at once,
  before you run upstairs. It also turns the cameras' sound off, with the screen off too, until you close the cameras
  and open them again. On the floating window, tap the window and then the crying baby (bottom left) for the same. If they went back to sleep after all, tap **Was resettled** in the app. Needs the APK from
  this version or later; it's on the cameras in a computer's browser too.
- The app has its own sign-in, separate from the browser: use the emailed code there, not Google.

### Cameras on a computer (Sleep)

Browsers can't play the cameras, so on a laptop or desktop at home, run the camera relay from this folder (Node 22, on
Linux, Windows or macOS) and leave it running while you watch:

```bash
echo "SITE=https://chat.example.com" > laptop-cameras/.env   # once: the family site (else mobile/.env's SERVER_URL)
npm run cameras
```

The first run downloads [go2rtc](https://github.com/AlexxIT/go2rtc) (a pinned version, checked by SHA-256) into
`laptop-cameras/.go2rtc/`. It plays each camera the way the Tapo app does (with the camera addresses and Tapo password
hash the page gets from the server) and turns it into WebRTC, with sound, about half a second behind. The
video goes from the cameras to that computer only. Then, in the Sleep app in that computer's browser: **⋮ → Cameras on
this computer → Connect** (allow the site to reach devices on your network if the browser asks). The camera buttons
then work as on the phone: one camera or both stacked, in the window or full screen, with the **NOT LIVE** sign,
reconnecting by itself, and the crying sign. Drag left or right (or use the → and ← keys) to
go through the cameras as on the phone; double-click or scroll to zoom, then drag to move. The browser remembers the
relay and looks for it on each visit; the camera buttons appear whenever it's running.

The relay answers only the family site (and `localhost:8787`/`:5175` for development) and only plays a Tapo camera
by its address; go2rtc's own API stays private to it.

**Starting it automatically** (instead of `npm run cameras`; don't run both, they use the same port):

- **Linux** (systemd user service: starts at log-in, restarts if it stops). Save as
  `~/.config/systemd/user/family-cameras.service`, with `WorkingDirectory` set to this folder:

  ```ini
  [Unit]
  Description=Family apps camera relay (go2rtc)
  After=network-online.target

  [Service]
  WorkingDirectory=%h/projects/family-apps
  # Node 22 from nvm (a service doesn't get your shell's PATH); with Node installed normally: ExecStart=/usr/bin/node laptop-cameras/relay.mjs
  ExecStart=/bin/bash -c 'source "$HOME/.nvm/nvm.sh" && exec "$(nvm which 22)" laptop-cameras/relay.mjs'
  Restart=always
  RestartSec=5

  [Install]
  WantedBy=default.target
  ```

  ```bash
  systemctl --user daemon-reload
  systemctl --user enable --now family-cameras   # start now and at every log-in
  journalctl --user -u family-cameras -f         # its output
  systemctl --user restart family-cameras        # after a git pull that changes laptop-cameras/
  systemctl --user disable --now family-cameras  # stop for good
  ```

- **Windows** (Task Scheduler → Create Task): trigger **At log on**; action: program `node`, arguments
  `laptop-cameras\relay.mjs`, *Start in* this folder; tick *Run whether user is logged on or not* (no console window)
  and, under Settings, *If the task fails, restart every 1 minute*; untick *Stop the task if it runs longer than*.

### Home screen widget (Sleep)

How long each child has been awake (black on white) or asleep (white on black), one above the other, the youngest on top.
Hold a finger on the home screen → **Widgets** → **Sleep**. Tapping it opens the app. The time counts on by itself; what someone
else logged shows up within about 15 minutes, or as soon as you unlock the phone if crying alerts are turned on (below).
Grey numbers mean the server couldn't be reached for over an hour.

### Crying alerts (Sleep)

Tapo-style cameras detect crying themselves but only tell their own app, as a phone notification; there's no API
for it. So the Sleep Android app reads those notifications and passes the crying ones on to the server:
1. In the Sleep app: menu → **Crying alerts** → **Turn on**. This makes your own cry token (it can only report cries)
   and opens Android's *Notification access* list: switch on **Sleep**. Since the APK isn't from the Play Store,
   Android 13+ may call this a *restricted setting*: then open **App info** (button in the dialog), tap ⋮ →
   *Allow restricted settings*, and switch it on again.
2. Give each camera the same name in **Family → Devices** as in the Tapo app: the server finds the camera by its name
   in the notification.

Only notifications from TP-Link's apps that mention crying (English, German and a few other languages) leave the
phone. The dialog lists the last few TP-Link notifications the phone saw and whether each was passed on, to check
the wording matches. Each parent turns it on on their own phone.

Each cry appears in the Sleep app's log and as a tick on the chart (both in History) (tap one in the log to delete a false alarm),
and AI assistants can list them (`list_cries`). If both phones pass on the same cry, it's kept once (one per camera
every 2 minutes). To test, play a crying sound near a camera.

### Location sharing (Family)

Two people (us) see each other on the Family app's **Map** (`/f/map`): a pin with the accuracy circle, how long ago,
moving or still, and the phone's battery. A pin turns grey when it's stale (on the move with a location over 20 minutes
old) or the phone is offline (not heard from for 90 minutes). Only the Family Android app sends locations; the map
works in any browser. Each of us has a **Share my location** switch on the map: pausing deletes your location at once
and stops your phone. Only the latest location is kept, no history, and it isn't in backups. Bots and AI assistants
can't see any of it.

Who may share is set only from a computer, never in the apps:
```bash
npm run admin -- --live location-allow <user>     # and location, location-remove <user>
```
Then, on each phone: install the Family APK, open **Map → This phone** and go through the steps (precise location,
*Allow all the time*, physical activity, battery unrestricted, **Turn on**). The page also counts what the phone did
each day (fixes, uploads, heartbeats, pushes, time spent moving, battery) for checking its battery use.

How it saves battery: while the phone lies still it asks for no location at all; Android's activity recognition, or
leaving a 150 m geofence, wakes it when it moves. While moving it asks every 3 minutes (after 50 m) at *balanced*
power (Wi-Fi and cell towers, rarely GPS) and uploads at most every 5 minutes; Android itself hands background fixes
over only a few times an hour. A heartbeat every 45 minutes tells "still" from "offline". Opening the map asks the
other phone for one fresh fix with a Firebase push (the push carries no location). There's no foreground service,
so no permanent notification. If the pins are too stale while moving, that's the next step (a notification only
while moving).

**Firebase** (for the fresh fix on opening the map; without it everything else works): make a project in the
[Firebase console](https://console.firebase.google.com), add an Android app with package name `family.apps.family`,
and save its `google-services.json` as `mobile/google-services.json` (not in git; `mobile/build.mjs` reads it). Then
under Project settings → Service accounts → *Generate new private key*, and in `worker/`:
`npx wrangler secret put FCM_SERVICE_ACCOUNT < the-key.json` (then delete the file).

Who sees what: Cloudflare hosts it all. Google's location services work out where the phone is (with *Google
Location Accuracy* on, from Wi-Fi and cell scans) and Firebase sees when a push goes to a phone, not what's in it.
OpenStreetMap's tile servers see which part of the map you look at, and from where.

**Build** (on a laptop; needs Node 22, JDK 21 and the Android SDK, by default at `~/Android/Sdk`):
```bash
cd mobile && npm install
echo 'SERVER_URL=https://chat.example.com' > .env
npm run build      # → mobile/dist/sleep.apk, family.apk, today.apk
npm run upload     # put them in the R2 bucket, as apks/<app>.apk, with their versions; the phones then update themselves
                   # (only some of them: npm run upload -- today)
```
The first build creates the signing key, `mobile/release.jks` + `mobile/keystore.properties`. **Back both up.**
Android only installs an update signed with the same key. Without it, you'd have to uninstall the apps and sign in
again.

**Install:** on the phone, open the home page in Chrome. Under **Android apps**, tap **Download**, open the file
and allow installs from Chrome when asked.

**Updates:** on opening, the app asks to update itself (once a day until it's allowed): tap **Continue** and switch on
*Allow from this source* (later: Android settings → the app → *Install unknown apps*). After `npm run upload`, each phone
installs the new version by itself at the next 7:00 in the morning, on Wi-Fi or mobile data. It does so **whatever the app is
doing: cameras that are playing are closed**. If the phone was off at 7:00 it happens a few minutes after it's switched on; without a network,
once there is one; if the app's sign-in had run out, the morning after signing in again. There's a notification only if the
installation failed, or on Android 10 and 11, which can't install without asking.

The SDK: unzip Google's [command-line tools](https://developer.android.com/studio#command-line-tools-only) to
`~/Android/Sdk/cmdline-tools/latest`, then `sdkmanager "platform-tools" "platforms;android-36" "build-tools;36.0.0"`.

## Buttons: run scripts on your computer

1. On the computer, in its checkout of this repo (Node 22): `npm run buttons -- --install`. It asks for the site's
   address (unless `mobile/.env` has it), saves it in `laptop-buttons/.env` (gitignored), and installs the helper as a
   service that runs now and at every login (a systemd user service on Linux, a hidden Startup item on Windows).
   On Linux: `journalctl --user -u family-buttons -f` for its log, `systemctl --user disable --now family-buttons` to stop.
   (`npm run buttons` runs it in a terminal instead.)
2. On that computer, open the app: **⋮ → Computers → Set up this computer**. The page finds the helper on
   `http://127.0.0.1:47811`, makes the computer's token (as a new computer, or in place of one you had) and hands it
   over; the helper saves it in its `.env` and connects. The browser may ask to let the site reach this device: allow it.
3. Put scripts in `~/family-app-buttons` (or set `BUTTONS_DIR=` in that `.env`): `.sh`, `.py`, `.js`/`.mjs`, `.ps1`, `.bat`/`.cmd`
   (Windows), or any executable file on Linux and macOS. They show up under the computer in the app; tap **Add button**.
   Scripts that open windows may need `DISPLAY`/`WAYLAND_DISPLAY`, which a user service gets from a normal desktop login.

How it stays safe: a press sends the computer only a script's name. The helper runs it only if that file is in the
folder at that moment, with no arguments, and stops it after 5 minutes; the last 4000 characters it printed go back to
the app. So neither the site nor anyone who got into it can make the computer run something you didn't put in the folder.
Each computer has its own token (`pmb_…`, stored hashed on the server, valid only for that connection); **Revoke token**
in the computer's menu cuts it off (set it up again from that computer). The helper's local port listens on 127.0.0.1
only and answers only pages of the site in its `SITE` (checked by `Origin`, and `Host` must be 127.0.0.1/localhost),
so other websites can't read it or give it a token; the site is fixed at install, so a page can't redirect it. Buttons are for signed-in people only: not bots, and not AI
assistants (no MCP tools). Each press is kept with who pressed it, the exit code and the output; on a shared button,
others see only their own presses' output.

## Home devices (Family)

The site runs on Cloudflare and can't reach anything on the home network, and Tapo bulbs don't announce their changes.
So a computer at home runs a helper that reads each bulb every 30 seconds over the home network (Tapo's own local
protocol, nothing to install) and tells the site whenever something changed. That makes the light's history: every
on/off, brightness and colour change, who made it (someone in the apps, a child's wake light, or outside the apps: the
Tapo app, a schedule or a switch), when the bulb stopped answering (switched off at the wall), and when nobody was
watching (the computer was off or asleep). The history only covers the time that computer is on; an always-on box
(a Raspberry Pi, an old laptop) running the same helper gives a complete one. A change between two readings that is
undone before the next one is missed.

1. On that computer, in its checkout of this repo (Node 22): `npm run iot -- --install`. It asks for the site's address
   (unless `mobile/.env` has it), saves it in `laptop-iot/.env` (gitignored, only you can read it) and installs the
   helper as a service (Linux: `journalctl --user -u family-iot -f` for its log, `systemctl --user disable --now
   family-iot` to stop; Windows: a hidden Startup item). `npm run iot` runs it in a terminal instead.
2. On that computer, open **Family → Devices → Connect this computer**. The page finds the helper on
   `http://127.0.0.1:47812`, makes its token and hands it over, then asks for the Tapo account and the bulbs' addresses
   (Tapo app → the bulb → ⚙ → Device info; best fixed in the router). Those go to the helper only, never to the site.
   If a Buttons `tapo.json` was set up before, the helper takes it over on its first run.

Everyone can then turn the lights on and off and change them from the Devices tab, and so can AI assistants
(`list_lights`, `set_light`, `light_history`). The site only ever sends the helper "set this bulb (one it reported)
to on/off, this brightness, this colour"; the helper checks both again, so nothing else can be done through it. Each
computer has its own token (`pmi_…`); **Disconnect** in its menu cuts it off. Its local port answers only the site's
pages, like the Buttons helper's.

### Music (Family)

A computer plays the songs in its music folder, and everyone controls it from their phone. For now that is a Linux
computer with PulseAudio or PipeWire; it needs `ffmpeg` and `pulseaudio-utils`.

1. On that computer, in its checkout of this repo (Node 22): `npm run music -- --install`. It asks for the site's address
   (unless `mobile/.env` has it) and installs the helper as a service (`journalctl --user -u family-music -f` for its
   log, `systemctl --user disable --now family-music` to stop).
2. On that computer, open **Family → Music → Connect this computer**.

It uses `~/music` or `~/Music` with its subfolders (`MUSIC_DIR` in `laptop-music/.env` for another one), and looks for new
songs each time someone opens the Family app (and every minute). The sound always comes from the computer's own speakers, even with headphones or a headset
connected; if they aren't there, it pauses. Tapping a song plays it and, with **Autoplay** on, then the rest of the
list as shown (so search first to play only those). **Repeat** plays the same song again and again, whatever Autoplay
says. Both are kept per device. The volume is that of the computer's speakers. The songs themselves never leave the computer:
the site knows their names, and can only ask for one of them to be played, paused, and so on. For signed-in
people only, not AI assistants.

### Wake light (Sleep + Family)

A light in the child's room that turns light blue when a nap has lasted long enough, to show they can get up. In
Sleep, **⋮ → Wake light for <child>**: pick a light (from Family → Devices) and the minutes (default 75). When the child
has been asleep that long (counted from **Fell asleep**), the server turns it on, once per nap. Nothing happens if the
wake-up was logged first, for sleeps that start at night (19:00–06:00), or if the home helper was offline for more
than 15 minutes past the time. It shows in the light's history as "wake light for <child>".

## Use from Claude or ChatGPT

The server is a remote MCP server at `https://<your domain>/mcp`. An AI assistant connected to it can use
To-do, Sleep, Messages, EatWell, Family and Today as the person who connected it: add items, check things off, log sleeps, read chats,
send messages, save, find, change and shop for recipes (not delete them), and see, change and look back at the lights at home, and record, correct and analyse what everyone ate. Each person connects their own account once.

**Claude** (any plan; Free allows one custom connector):
1. On claude.ai go to **Customize → Connectors → + Add → Add custom connector**. Give it a name (e.g. "Family") and
   the URL `https://<your domain>/mcp`.
2. Click **Connect**. Sign in if asked, then tap **Allow**.
3. It's then available in the Claude phone app on the same account. Turn it on per chat under **+ → Connectors**.
   Try "add milk to the shopping list", "she fell asleep 10 minutes ago" or "add this recipe to EatWell".

**ChatGPT:** on chatgpt.com, add a custom MCP server/connector with the same URL and OAuth (OpenAI's docs:
**Plugins → + → Add custom MCP server**; availability depends on the plan). Sign in and Allow the same way.

Connected assistants are listed on the home page, each with a **Disconnect** button. `npm run admin` can do the same
(`assistants <user>`, `assistant-revoke <user> [id]`). Disabling a user disconnects them too.

Under the hood: OAuth 2.1 with PKCE and dynamic client registration (`worker/src/oauth.ts`). Only redirect URIs on
claude.ai, claude.com, chatgpt.com or this computer (`localhost`) can register. Access tokens last an hour and
refresh tokens rotate; a connection unused for 90 days expires. The tools (`worker/src/mcp.ts`) call the normal
REST API as that person, so permissions and live updates work as in the apps. To try it locally, point
`npx @modelcontextprotocol/inspector` at `http://localhost:8787/mcp`.

### How the apps are used

To improve the apps, they record how they are used: the time on each screen, taps, swipes, watching the cameras (also with the screen off), widgets,
notifications, errors, and what assistants do. There is nothing to see in the apps; ask Claude or ChatGPT ("which screens do we use most?", "how long were
the cameras on last week?"). Everyone with a sign-in is recorded, and both people's assistants see all of it. What you write or see isn't recorded: no messages,
items, names or places, only the apps' own wording. It is kept for two years and isn't in the backups (`npm run admin -- backup`).

### The apps improve themselves

- **Complain in any app**: ⋮ → *Something annoying?*, tap the microphone and say it, in any language (or type it, or tell Claude or ChatGPT). It is written down right away and the recording isn't kept.
- **Every night at 2:00** a computer at home has Claude summarise how the apps were used. **On Tuesdays and Fridays** (from 8 January 2027) it also decides whether to change something.
- **By itself** it only makes small fixes: things that are broken, and small things someone complained about. They are tested, checked by a second Claude and deployed; if the site doesn't
  answer afterwards, the old version goes back. Anything else it only proposes. Sign-in, deleting data, location, cameras and the Android apps are out of its reach.
- Some time after a fix, whoever complained is asked **"Better?"** in the app. After about two weeks each change is compared with what was expected of it, and kept or undone.
- **To see how it is going**, ask Claude or ChatGPT: "how are the apps improving?", "which proposals are waiting?", "yes to number 12".

Set it up on one computer that is on at night (Linux or macOS, with cron), from the repo root. It needs Claude Code signed in, `git push` without a password, Wrangler signed in
and `worker/.admin.env`:

```
npm run improve -- install      # or: status, run, uninstall
```

Transcribing uses Workers AI, whose free daily allowance is some 200 minutes of speech.

## Bots

```bash
npm run admin -- --live token-add mybot https://<bot-host>/hook
npm run admin -- --live convo-add ann mybot
```

This prints an **API token** and a **webhook secret**.

- **Receive:** every message in a chat the bot belongs to is POSTed to the webhook as JSON:
  `{ type: "message.created", message, conversation, sender, bot }`. It's signed with
  `X-Signature-256: sha256=<HMAC-SHA256(body, secret)>`. The bot's own messages are not sent back to it.
- **Send:** `POST /api/conversations/:id/messages` with `Authorization: Bearer <token>` and body `{ "body": "..." }`.
- **Read:** `GET /api/conversations` and `GET /api/conversations/:id/messages?limit=50&before=<id>|after=<id>`.
- **Files:** `POST /api/uploads` (multipart, field `file`; for a picture optionally `thumb`, a small WebP or JPEG, with `width` and `height`) returns `{ id }`. Then send `{ "attachmentId": id }`.
  Fetch attachments with `GET /api/uploads/:id`.
- **Live (alternative to webhooks):** connect a WebSocket to `/ws` with the `Authorization: Bearer` header.

`examples/echo-bot.mjs` is a complete working bot, about 40 lines. Use it as the template for your own bot.

## Layout

```
worker/        the server: API for all the apps, live updates, database, timed jobs (src/), admin tool (scripts/), tests (test/)
server/        the old Node server, until the move to Cloudflare is finished; a few of its files are shared with worker/ and web/
web/home/      app list at /
web/messages/  React + Vite PWA: chat
web/todo/      React + Vite PWA: shopping list + to-do lists
web/sleep/     React + Vite PWA: sleep tracking
web/recipes/   React + Vite PWA: EatWell recipes
web/buttons/   React + Vite PWA: buttons that run scripts on a computer
web/family/    React + Vite PWA: music, the family list, the map (location sharing) and the devices at home
web/today/     React + Vite PWA: daily tasks (exercise, vitamins), their history, and the calendar
web/shared/    API client, live updates, dialogs, base styles and Vite config used by the apps
mobile/        Android apps: Capacitor shells around the web apps, plus the Tapo camera player, location sharing and home screen widgets
laptop-cameras/  camera relay (go2rtc) so a computer's browser can watch the cameras: npm run cameras
laptop-buttons/  the helper that runs a computer's scripts for the Buttons app: npm run buttons
laptop-iot/      the helper that watches and controls the home's smart lights for the Family app: npm run iot
laptop-music/    the helper that plays a computer's songs for the Family app: npm run music
laptop-improve/  the nightly run in which Claude improves the apps: npm run improve
deploy/   deploy script (the rest belongs to the old server)
examples/ echo bot
```

## Not yet

- Read receipts, search, message edit/delete.
- Listening to the camera with the screen off (needs a foreground service in the Android app).
