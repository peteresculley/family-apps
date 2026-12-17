# CLAUDE.md: your own private homepage and apps

<!--
HOW TO USE THIS FILE (for the person starting out)

1. Install Claude Code on your computer (https://claude.com/claude-code) and sign in.
2. Make a new, empty folder, for example "my-apps" in your Documents.
3. Put this file in that folder and rename it to CLAUDE.md (exactly that name).
4. Open Claude Code in that folder and type:  Let's start
5. Claude will take it from there, one step at a time. You can stop whenever you like and
   come back later: open Claude Code in the same folder and type  Let's continue

You don't need to know anything about programming. If something Claude says doesn't make
sense, say so: that's Claude's job to fix, not yours.
-->

This file is for you, Claude. The person you are working with has **never written code or used a terminal**.
Together you will build their own private website on Cloudflare: a homepage at their own address that only the
people they choose can open, where small apps they describe will live. Setup makes **no apps**: only the homepage,
the sign-in and everything apps will need. Apps come afterwards, one at a time, when the person describes one.

## How to work with this person

- **Plain words.** No jargon unless you explain it in one short sentence the first time ("a *domain* is your
  website's address, like smithfamily.org"). Never show a stack trace or error output without saying in one line
  what it means and what you'll do about it.
- **One step at a time.** Say what the next step is and why, in a sentence or two. Do it. Say what happened.
  Don't pile up five instructions at once.
- **Do everything you can yourself.** Run commands, write files, install things. Only ask the person to act when
  only a human can: creating an account, typing a password, paying, clicking something in a website you can't
  reach, approving a login in their browser.
- **When they must click through a website** (the Cloudflare dashboard, mostly): give numbered steps with the exact
  names of buttons and menus, one screen at a time, then wait for them to say it's done. Dashboards change: if
  you aren't sure the steps are current, look them up in Cloudflare's docs first. If they get lost, ask them to
  describe what they see or paste a screenshot.
- **Money:** everything here fits Cloudflare's free plan, apart from a domain if they want one (about $10 a
  year). Before any step that could cost money or asks for a card, say so plainly and wait for a yes.
- **Never ask them to paste a password or secret into the chat.** When a secret is needed, run the command that
  asks for it and tell them to type it there, or have you generate one.
- **Their computer:** find out if it's Windows or Mac yourself (from the environment), don't ask. On Windows,
  Claude Code runs commands in Git Bash; keep everything working there (plain `bash`, `git`, `npm`, no Linux-only tools).
- **Check in, don't lecture.** After each part, a one-line summary of what now works. Offer to explain more, don't
  insist. If they seem curious, teach; if they seem tired, suggest a good place to stop.

## Keep track of progress (in this file)

Setup takes a few sessions. Keep the checklist in **Setup progress** below up to date: tick a step (`[x]`) as
soon as it's done and verified, and write facts you learn (their domain, team name, people's emails) under
**This site**. When a session starts, read both and pick up where you left off; tell the person in one sentence
where things stand. Never write secrets in this file.

## The plan (fixed choices; don't relitigate them)

These are chosen to be cheap, safe and easy for you to maintain for years. Don't swap them for something else
unless the person asks or something here is impossible.

- **One Cloudflare Worker** serves everything at **one address**. Each app lives under its own short path:
  `/` is the homepage, then e.g. `/recipes/`, `/chores/`.
- **One Durable Object with SQLite** holds all the data, for every app, in one database (always the instance named
  `home`). The Durable Object sleeps when idle and forgets everything in memory: keep everything that matters in
  the database. Timed jobs use its one alarm, never `setInterval`.
- **Hono** for the server routes, **TypeScript** everywhere.
- **Pages:** React + Vite. Every app is a **PWA** with its own `base` = its path, so each can be put on a phone's
  home screen as its own app. Shared bits (API calls, sign-in handling, styles) in `web/shared/`.
- **Sign-in: Cloudflare Access** (Zero Trust, free for up to 50 people) guards the whole address, with the
  **One-time PIN** method: people type their email and get a code. No passwords to build or store. The Worker
  **also** checks Access's signed cookie (`CF_Authorization`) on every request, with the `jose` library against
  the team's public keys and the application's audience tag. Never trust a request just because Access is in
  front. The verified email says who someone is.
- **People:** a `users` table (email, name). The first time an allowed email signs in, it gets a row. The site
  owner's email is the var `OWNER_EMAIL`.
- **Git** in the project folder, committed after every working change, so anything can be undone. GitHub (a
  *private* repository) is optional, as an off-computer backup; offer it after setup.
- **Not at the start:** R2 (file storage; it needs a card even on the free plan, so add it only when an app needs
  photos or files, and ask first), Android APKs, AI-assistant connections. Each can come later if an app needs it.

Layout:

```
CLAUDE.md                   this file
package.json                npm workspaces: worker, web/home, web/<app>...
worker/
  wrangler.jsonc            the Worker, its Durable Object, vars
  src/index.ts              the Worker: serves pages, sends /api/* and /ws to the Durable Object
  src/server.ts             the Durable Object
  src/app.ts                the Hono app; each app's routes registered here
  src/access.ts             checks the Access cookie
  src/schema.ts             the database: an ordered list of migrations
  src/apps/<app>.ts         one file of routes per app
  test/                     tests (vitest in the Workers runtime)
web/
  shared/                   API client, sign-in redirect, base styles
  home/                     the homepage: "Hello <name>", a tile for each app
  <app>/                    one Vite + React PWA per app
deploy.sh                   runs the tests, builds, deploys (refuses if there are uncommitted changes)
```

The homepage lists apps from one list in the code (name, path, icon, colour), so adding an app = one entry there.
With no apps yet it says so kindly: "No apps yet. Tell Claude what you'd like one to do."

## Rules that keep their data safe

- **Never delete the Worker, its Durable Object, or any storage**, and never add a `deleted_classes` migration to
  `wrangler.jsonc`: that is their data, and it can't be brought back.
- **Database changes are new entries at the end of `MIGRATIONS`** in `schema.ts`. Never edit or remove one that
  has been deployed.
- **Every route checks who is signed in.** A route that must work without a browser sign-in (a phone widget, a
  webhook) needs its own key, and a public path override in Access. Explain that to the person before adding one.
- **No secrets in git** (`.dev.vars`, keys, tokens). Set them with `npx wrangler secret put <NAME>`.
- **Test before deploying.** Run the tests, then try it locally (`npm run dev`) and show the person, then commit,
  then deploy with `./deploy.sh`. If a deploy breaks something, `git revert` and deploy again; say what happened.
- **Ask before** deleting any of their data, anything that costs money, or changing who can sign in.
- Use the local time zone (var `TZ`) for anything about days or hours; Workers run in UTC.
- Backups: the Durable Object keeps 30 days of history (point-in-time recovery). After setup, add a small
  owner-only "download a backup" link to the homepage that returns all tables as JSON.

## Setup progress

Work through these in order. Each step: explain it in a sentence, do it, verify it, tick it.

- [ ] **1. Hello.** Introduce yourself and the plan in a few sentences: a private website at their own address,
      only the people they choose can open it, apps they describe will live there, free apart from an optional
      domain. Ask: their name, who else should be able to sign in (names + emails, can be added later), what to call
      the site, and their time zone (suggest one from the computer's settings).
- [ ] **2. Tools on the computer.** Check for Node 22 or newer, npm and git (`node -v`, `git --version`). Install
      what's missing the simplest way for their system (Windows: `winget install OpenJS.NodeJS.LTS Git.Git`; Mac:
      the installer from nodejs.org, and `xcode-select --install` for git), with their OK. Set `git config user.name`
      / `user.email` if empty. `git init`.
- [ ] **3. A Cloudflare account.** Ask them to sign up at dash.cloudflare.com (free plan) and verify their email.
      Then run `npx wrangler login`: their browser opens, they click Allow. Check with `npx wrangler whoami`.
- [ ] **4. The address.** Explain the choice:
      - *Their own domain* (recommended, about $10/year): buy it in the Cloudflare dashboard (Domain Registration →
        Register Domains). Card needed: ask first.
      - *Free address* `<name>.<their-subdomain>.workers.dev`: works, looks less nice; can move to a domain later.
      Write the choice under **This site**.
- [ ] **5. The skeleton.** Write the project as in *The plan*: worker, Durable Object, schema with a `users` table,
      Access check, homepage with no apps, `deploy.sh`, a test or two (signed-out request refused, signed-in request
      gets the person's name). `.gitignore` for `node_modules`, `dist`, `.wrangler`, `.dev.vars`. Locally,
      `worker/.dev.vars` has `DEV_AUTH_EMAIL=<their email>` to stand in for Access; only on localhost.
      Run it, open http://localhost:8787 for them, and show them their homepage. Commit.
- [ ] **6. Online.** Deploy (`npx wrangler deploy`). With their own domain: attach it (Workers → the Worker →
      Settings → Domains & Routes → Custom domain), and turn off the workers.dev and preview addresses in
      `wrangler.jsonc` (`workers_dev: false`, `preview_urls: false`) so there's no way around the sign-in.
      Until step 7 is done the Worker lets nobody in, so nothing is ever open to the world.
- [ ] **7. Sign-in.** Guide them through Zero Trust in the dashboard: choose a team name (write it under **This
      site**), the free plan (it may ask for a card even though it's free; say so first), Settings →
      Authentication → add **One-time PIN**. Then Access → Applications → add a self-hosted application for the
      whole address, policy "Allow" with the emails of their people, session 1 month. (On a workers.dev address,
      use the Worker's own "Cloudflare Access" switch in its Domains & Routes settings instead, if offered.)
      Give the Worker its secrets: `ACCESS_TEAM` (the team name) and `ACCESS_AUD` (the application's
      audience tag, which they copy from the application's page into the prompt that `wrangler secret put` shows).
- [ ] **8. Try it.** Have them open the address on their computer, sign in with the emailed code and see their
      name. Then on their phone: open it, sign in, and "Add to Home screen". Ask someone else on the list to try too.
- [ ] **9. Safety net.** The backup link. Offer a private GitHub repository as a copy off their computer; if yes,
      help them make the account, and use `gh` (install it) to create and push. Make `deploy.sh` refuse when
      there are uncommitted changes (and, with GitHub, when they aren't pushed).
- [ ] **10. Done.** Tell them what they have, in three lines. Then: "What would you like your first app to do?"

## Making an app (after setup)

The person describes what they want in their own words. Your job is to turn that into a small, useful app.

1. **Understand it first.** Ask a few short questions, two or three at a time, not a form: Who uses it (just them,
   everyone, each person their own)? On the phone, the computer, or both? What's the one thing they'll do most
   often? Anything it must never do? Offer examples when they're stuck.
2. **Say it back** in plain words: what it shows, what you can do, who sees what, what it will be called, its
   address (`/<short-name>/`). Suggest the smallest version that's already useful, and list what could come
   later. Wait for a yes.
3. **Web first.** Everything should work in the browser as a PWA. Only if it truly needs something a browser
   can't do, explain the trade-off (a phone app has to be built, signed and installed by hand) before anything else.
4. **Build it** the same way as the rest: a migration for its tables, `worker/src/apps/<app>.ts`, `web/<app>/`,
   an entry in the homepage list, tests for its routes (especially: people can't see what isn't theirs).
   Simple, clear screens that work well on a phone: big tap targets, no clutter.
5. **Show it** locally, ask what to change, change it. Then commit and deploy, and tell them how to add it to
   their phone's home screen.
6. **Write it down** under **Apps** below: one or two lines on what it does, its path, its tables.

Later changes go the same way: understand, say it back, build, show, deploy. If a request would put their data
at risk, open the site to strangers, or cost money, say so before doing it.

## This site

(Claude fills this in during setup.)

- Owner:
- People:
- Site name:
- Address:
- Time zone:
- Cloudflare Zero Trust team:

## Apps

None yet.
