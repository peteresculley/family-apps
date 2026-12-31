// The apps improve themselves: every night at 2:00 Claude looks at how they were used and what annoyed people, and twice a week changes something.
//
//   npm run improve -- install     on the computer that does it (one only): makes its key, its own copy of the repo, and the crontab line
//   npm run improve -- status      what the last nights did, and whether it is still set up
//   npm run improve -- run         now instead of at 2:00 (--decide: also decide about changes; --dry: change nothing, only show it)
//   npm run improve -- uninstall   takes the crontab line away
//
// It needs Linux or macOS with cron, Claude Code signed in, git access to the repo, Wrangler signed in (deploy/deploy.sh), and for `install`
// worker/.admin.env. Everything of its own is in ~/.local/share/family-apps-improve: .env (the site and its key), repo/ (its own checkout, so that nobody's
// work is in the way), data/<night>/ (what Claude was shown) and run.log.
//
// Claude itself can only read that data and read or edit files in that checkout: no commands, no internet, no accounts. This program does the rest: it gets the
// data, checks each change (rules.mjs, type checks, all tests, and a second Claude that looks for mistakes), and only then pushes and deploys it. If the site
// doesn't answer afterwards, it puts the old version back. What it found and did goes to the server (worker/src/improve.ts), for improvement_report over MCP.
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as prompts from './prompts.mjs';
import { addDays, buildable, decisionDue, FIRST_DECISION, MAX_PROPOSALS, problems } from './rules.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const home = process.env.IMPROVE_HOME || path.join(os.homedir(), '.local/share/family-apps-improve');
const repo = path.join(home, 'repo');
const envFile = path.join(home, '.env');
const MARK = '# family-apps: improve themselves';
const MINUTE = 60_000;
/** Of data/<night>. */
const KEEP_NIGHTS = 30;
const MAX_EVENTS = 15_000;
const CO_AUTHOR = 'Co-Authored-By: Claude <noreply@anthropic.com>';

const [command, ...flags] = process.argv.slice(2);
const dry = flags.includes('--dry');
// cron gives a bare PATH.
process.env.PATH = [path.dirname(process.execPath), path.join(os.homedir(), '.local/bin'), process.env.PATH, '/usr/local/bin:/usr/bin:/bin'].join(':');

const lines = [];
const log = (msg) => {
  lines.push(msg);
  console.log(`${new Date().toLocaleString('sv-SE')}  ${msg}`);
};
const fail = (msg) => {
  console.error(msg);
  process.exit(1);
};

// ---------- programs ----------

/** Runs a program; gives what it printed, or throws with the end of it. Claude's key and ours don't go along unless needed. */
function sh(cmd, args, { cwd = repo, input, timeout = 10 * MINUTE, both = false } = {}) {
  return new Promise((resolve, reject) => {
    const { IMPROVE_TOKEN: _, ...env } = process.env;
    const child = spawn(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    let out = '';
    let all = '';
    child.stdout.on('data', (d) => ((out += d), (all += d)));
    child.stderr.on('data', (d) => (all += d));
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      try {
        process.kill(-child.pid, 'SIGKILL'); // with everything it started
      } catch {
        // gone already
      }
    }, timeout);
    child.on('error', (e) => (clearTimeout(timer), reject(e)));
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(both ? all : out);
      else reject(new Error(`${cmd} ${args.slice(0, 3).join(' ')} ${late ? 'took too long' : `failed (${code})`}:\n${all.slice(-4000)}`));
    });
  });
}
const git = (...args) => sh('git', args).then((s) => s.trimEnd());

/** One question to Claude. It can read `dir` and the working folder, with `edit` also change files in that; nothing else. */
async function claude({ prompt, schema }, { cwd, dir, edit = false, timeout = 30 * MINUTE }) {
  const args = [
    '-p', '--restricted', '--strict-mcp-config', '--permission-prompts', 'none', '--permission-mode', edit ? 'acceptEdits' : 'dontAsk',
    '--tools', edit ? 'Read,Grep,Glob,Edit,Write' : 'Read,Grep,Glob', '--model', process.env.IMPROVE_MODEL || 'opus',
    '--output-format', 'json', '--json-schema', JSON.stringify(schema), ...(dir ? ['--add-dir', dir] : []),
  ];
  for (let attempt = 1; ; attempt++) {
    try {
      const r = JSON.parse(await sh(process.env.IMPROVE_CLAUDE || 'claude', args, { cwd, input: prompt, timeout }));
      if (r.is_error || !r.structured_output) throw new Error(`Claude: ${r.subtype ?? ''} ${String(r.result ?? '').slice(0, 500)}`);
      return r.structured_output;
    } catch (e) {
      if (attempt === 2) throw e;
      log(`Claude didn’t answer, once more: ${e.message.slice(0, 300)}`);
      await new Promise((r) => setTimeout(r, Number(process.env.IMPROVE_WAIT ?? 2 * MINUTE)));
    }
  }
}

// ---------- the site ----------

const site = () => process.env.SITE;
async function api(method, url, body) {
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetch(site() + url, {
        method,
        headers: { authorization: `Bearer ${process.env.IMPROVE_TOKEN}`, ...(body && { 'content-type': 'application/json' }) },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(MINUTE),
      });
    } catch (e) {
      if (attempt === 4) throw new Error(`Can’t reach the site: ${e.cause?.message ?? e.message}`);
      await new Promise((r) => setTimeout(r, attempt * 10_000));
      continue;
    }
    const data = await res.json().catch(() => ({}));
    if (res.ok) return data;
    if (res.status < 500 || attempt === 4) throw new Error(`${method} ${url.split('?')[0]}: ${res.status} ${data.error ?? ''}`);
    await new Promise((r) => setTimeout(r, attempt * 10_000));
  }
}
/** What changes something on the server; left out in a dry run. */
const tell = async (method, url, body) => {
  if (!dry) return api(method, url, body);
  console.log(`(dry) ${method} ${url} ${JSON.stringify(body, null, 1)}`);
  return { improvement: { id: 0, ...body } };
};

async function healthy() {
  let good = 0;
  for (let i = 0; i < 20 && good < 3; i++) {
    const ok = await Promise.all(
      ['/api/health', '/c/', '/t/', '/s/', '/r/', '/f/', '/d/'].map((u) => fetch(site() + u, { signal: AbortSignal.timeout(15_000) }).then(async (r) => r.ok && (await r.text()).length > 0, () => false)),
    );
    good = ok.every(Boolean) ? good + 1 : 0;
    await new Promise((r) => setTimeout(r, 3000));
  }
  return good >= 3;
}

// ---------- tonight's data ----------

const README = (from, to, since) => `How the family apps were used. Times are local.

improvements.json  every change made or proposed so far, the newest first: evidence, prediction, what came of it, answers to "Better?"
                   (state: proposed, approved, rejected = by a person; shipped = live, not yet checked; kept, undone = checked; failed = didn't make it)
complaints.json    what annoys people about the apps (via voice: written down by a machine). state new = nothing done yet.
                   notBetterAfter = the improvement they answered "No" about
nights.json        the summaries of earlier nights
counts.json        times, minutes and active minutes (someone touching it), ${from} to ${to}, by several things
earlier.json       the same for the 28 days up to ${to}, to compare with${since}
requests.json      requests to the server by route and status
devices.json       the phones and computers the apps were used on, first and last seen (only that)
events.jsonl       everything that happened from ${from} to ${to}, a line each, in order

Kinds of events: session (an app on screen until it is left), screen (one page of it, ids as :id), dialog, camera (watching; name = "full screen", "floating window",
"screen off" = only listening, "browser …"), camera_problem ("connecting", "not live"), camera_action, tap (name = what the button says; data.dead = nothing there to tap;
data.disabled = a disabled button), longpress, swipe, pinch, scroll (depth in % of the page), key, field (filled in, never what), submit, open (page loaded, with load time),
widget, notification, error, change (saved something), failed (refused or failed request), tool (done by an AI assistant: app "assistant"). cont = the rest of a longer stretch.
Tracking began on 2026-12-31; the cameras and widgets of the Android apps on 2027-01-01. Apps: recipes = EatWell, todo = Shopping and to-do lists.
`;

async function gather(dir, { today, people }, state, decide) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const save = (name, data) => fs.writeFileSync(path.join(dir, name), typeof data === 'string' ? data : JSON.stringify(data, null, 1));
  const who = (id) => people.find((p) => p.id === id)?.name ?? `person ${id}`;
  const to = addDays(today, -1);
  const last = state.nights.find((n) => n.night < today)?.night;
  let from = last && last < to ? last : to;
  if (decide) from = addDays(today, -14);
  if (from < addDays(today, -14)) from = addDays(today, -14);

  const SPLITS = ['person,app', 'app,kind,name,screen', 'app,screen', 'kind,name,person', 'app,hour', 'day,app', 'device,app'];
  const counts = async (a, b) =>
    Object.fromEntries(
      await Promise.all(
        SPLITS.map(async (by) => [
          by,
          (await api('GET', `/api/usage?${new URLSearchParams({ from: a, to: b, by })}`)).rows.map(({ person, n, ms, activeMs, ...r }) => ({
            ...(person !== undefined && { person: who(person) }), ...r, times: n, ...(ms && { minutes: Math.round(ms / 6000) / 10 }), ...(activeMs && { active: Math.round(activeMs / 6000) / 10 }),
          })),
        ]),
      ),
    );
  save('counts.json', await counts(from, to));
  save('earlier.json', await counts(addDays(to, -27), to));
  save('requests.json', (await api('GET', `/api/usage/requests?from=${from}&to=${to}`)).requests.map((r) => ({ ...r, person: who(r.person) })));

  const events = [];
  for (let skip = 0; skip < MAX_EVENTS; skip += 500) {
    const r = await api('GET', `/api/usage/events?from=${from}&to=${to}&limit=500&skip=${skip}`);
    events.push(...r.events);
    if (!r.more) break;
  }
  const when = (t) => new Date(t).toLocaleString('sv-SE', { timeZone: process.env.TZ_SITE || 'Europe/Berlin' });
  save(
    'events.jsonl',
    events.reverse().map((e) => JSON.stringify(Object.fromEntries(Object.entries({ ...e, at: when(e.at), person: who(e.person), device: e.device.slice(0, 6) }).filter(([, v]) => v !== null && v !== '' && v !== false)))).join('\n'),
  );
  save('devices.json', (await api('GET', '/api/usage/devices')).devices.map((d) => ({ ...d, id: d.id.slice(0, 6), person: who(d.person), firstAt: when(d.firstAt), lastAt: when(d.lastAt) })));
  const named = (x) => ({ ...x, ...(x.person && { person: who(x.person) }), ...(x.at && { at: when(x.at) }) });
  save('complaints.json', state.complaints.map(named));
  save('improvements.json', state.improvements.map((i) => ({ ...i, createdAt: when(i.createdAt), shippedAt: i.shippedAt && when(i.shippedAt), decidedAt: i.decidedAt && when(i.decidedAt), decidedBy: i.decidedBy && who(i.decidedBy), answers: i.answers.map(named) })));
  save('nights.json', state.nights.filter((n) => n.night < today).map(({ night, summary, decided }) => ({ night, summary, decided })));
  save('README.txt', README(from, to, events.length >= MAX_EVENTS ? ` (events.jsonl has only the last ${events.length})` : ''));
  log(`${events.length} events from ${from} to ${to}, ${state.complaints.filter((c) => c.state === 'new').length} new complaints`);
}

// ---------- the checkout ----------

/** Exactly what is on main, and its packages. */
async function fresh() {
  await git('fetch', '--quiet', 'origin', 'main');
  await git('checkout', '--quiet', '--force', '-B', 'main', 'origin/main');
  await git('clean', '-fdq');
  const lock = crypto.createHash('sha256').update(fs.readFileSync(path.join(repo, 'package-lock.json'))).digest('hex');
  const mark = path.join(home, 'installed');
  if (process.env.IMPROVE_CHECKS || (fs.existsSync(mark) && fs.readFileSync(mark, 'utf8') === lock)) return;
  await sh('npm', ['ci', '--no-audit', '--no-fund']);
  fs.writeFileSync(mark, lock);
}

/** Why the change in the checkout can't ship; '' when it can. */
async function trouble(approved) {
  await git('add', '-A');
  const diff = (...a) => sh('git', ['diff', '--cached', '--no-renames', ...a]);
  const found = problems({ raw: await diff('--raw'), numstat: await diff('--numstat'), patch: await diff('--unified=0'), approved });
  if (found.length) return found.join('\n');
  const checks = process.env.IMPROVE_CHECKS
    ? [['sh', ['-c', process.env.IMPROVE_CHECKS]]]
    : [['npm', ['test']], ['sh', ['-c', 'for a in home messages todo sleep recipes buttons family today; do npx tsc --noEmit -p web/$a || exit 1; done']]];
  const failed = (await Promise.allSettled(checks.map(([c, a]) => sh(c, a, { both: true, timeout: 15 * MINUTE })))).filter((r) => r.status === 'rejected');
  return failed.map((r) => r.reason.message).join('\n\n');
}

async function pushAndDeploy() {
  await git('push', '--quiet', 'origin', 'HEAD:main');
  await sh('sh', ['-c', process.env.IMPROVE_DEPLOY || 'deploy/deploy.sh'], { timeout: 15 * MINUTE });
  if (!(await healthy())) throw new Error('The site doesn’t answer properly after the deploy');
}

/** Takes a commit back, on main and on the site. */
async function undo(commit, why) {
  await fresh();
  // It never got to main, so it isn't on the site either.
  if (!(await git('merge-base', '--is-ancestor', commit, 'HEAD').then(() => true, () => false))) return;
  await git('revert', '--no-edit', commit);
  await git('commit', '--quiet', '--amend', '-m', `Undo: ${await git('log', '-1', '--format=%s', commit)}\n\n${why}\n\n${CO_AUTHOR}`);
  if (!process.env.IMPROVE_CHECKS) await sh('npm', ['test'], { timeout: 15 * MINUTE });
  await pushAndDeploy();
}

// ---------- deciding ----------

async function decide(dir, state, today) {
  const due = state.improvements.filter((i) => i.state === 'shipped' && i.checkOn && i.checkOn <= today);
  if (due.length) {
    const { verdicts } = await claude(prompts.check(dir, due), { cwd: repo, dir });
    for (const v of verdicts) {
      const i = due.find((x) => x.id === v.id);
      if (!i) continue;
      log(`#${i.id} “${i.title}”: ${v.verdict}. ${v.result}`);
      try {
        if (v.verdict === 'undo' && !dry) await undo(i.commit, 'It was not an improvement.');
        await tell('PATCH', `/api/improve/improvements/${i.id}`, v.verdict === 'wait' ? { checkOn: addDays(today, 10), result: v.result } : { state: v.verdict === 'keep' ? 'kept' : 'undone', result: v.result });
      } catch (e) {
        log(`Couldn’t undo #${i.id}, a person has to: ${e.message.slice(0, 600)}`);
        await tell('PATCH', `/api/improve/improvements/${i.id}`, { result: `Should be undone, but that didn’t work by itself. ${v.result}`, checkOn: null });
      }
    }
  }

  await fresh();
  // What was just checked counts.
  const { improvements, complaints } = dry ? state : await api('GET', '/api/improvements');
  const d = await claude(prompts.decide(dir), { cwd: repo, dir });
  log(d.thoughts);
  for (const c of d.complaints) if (complaints.some((x) => x.id === c.id && x.state === 'new')) await tell('PATCH', `/api/improve/complaints/${c.id}`, c);
  for (const p of d.proposals.slice(0, MAX_PROPOSALS)) {
    const { improvement } = await tell('POST', '/api/improve/improvements', { ...p, state: 'proposed' });
    log(`Proposed #${improvement.id}: ${p.title}`);
  }
  for (const b of buildable(d.builds, improvements)) {
    try {
      await make(b, dir, today);
    } catch (e) {
      log(`“${b.title}” failed: ${e.message.slice(0, 600)}`);
    }
  }
}

async function make(item, dir, today) {
  const approved = item.kind === 'approved';
  const { kind, improvementId, checkAfterDays, ...rest } = item;
  // On record before anything happens to the site.
  const { improvement } = approved
    ? await tell('PATCH', `/api/improve/improvements/${improvementId}`, { state: 'failed', result: 'Being built' })
    : await tell('POST', '/api/improve/improvements', { ...rest, kind, state: 'failed', result: 'Being built' });
  const id = improvement.id;
  const give = async (why) => {
    log(`Didn’t ship #${id} “${item.title}”: ${why.slice(0, 600)}`);
    await tell('PATCH', `/api/improve/improvements/${id}`, { state: 'failed', result: why.slice(0, 2500) });
  };
  log(`Building #${id}: ${item.title}`);
  let commit = '';
  try {
    await fresh();
    const base = await git('rev-parse', 'HEAD');
    let why = '';
    let message = '';
    for (let round = 1; ; round++) {
      const r = await claude(prompts.build(item, why), { cwd: repo, edit: true, timeout: 40 * MINUTE });
      if (!r.done) return await give(`Given up: ${r.explanation}`);
      message = r.commitMessage;
      why = await trouble(approved);
      if (!why) {
        fs.writeFileSync(path.join(dir, 'change.diff'), await sh('git', ['diff', '--cached']));
        const second = await claude(prompts.review(item, dir), { cwd: repo, dir });
        if (second.ok) break;
        why = `Someone who looked at it found:\n${second.problems}`;
      }
      log(`Round ${round}: ${why.slice(0, 400)}`);
      if (round === 3) return await give(`Not good enough after ${round} tries. ${why}`);
    }
    fs.copyFileSync(path.join(dir, 'change.diff'), path.join(dir, `change-${id}.diff`));
    if (dry) return log(`(dry) would ship: ${message}`);
    await git('commit', '--quiet', '-m', `${message.trim()}\n\nImprovement #${id}, made and checked by the nightly run (laptop-improve/).\n\n${CO_AUTHOR}`);
    await git('fetch', '--quiet', 'origin', 'main');
    if ((await git('rev-parse', 'origin/main')) !== base) return await give('Someone else changed the apps meanwhile; it can be tried again another night.');
    commit = await git('rev-parse', 'HEAD');
    await pushAndDeploy();
    await tell('PATCH', `/api/improve/improvements/${id}`, { state: 'shipped', commit, question: item.question, prediction: item.prediction, mustNotGetWorse: item.mustNotGetWorse, checkOn: addDays(today, checkAfterDays), result: '' });
    log(`Shipped #${id}: ${item.title} (${commit.slice(0, 7)})`);
  } catch (e) {
    await give(e.message).catch(() => {});
    if (!commit) return;
    log('Putting the old version back');
    await undo(commit, 'The deploy went wrong.').then(
      () => log('The old version is back'),
      (err) => log(`COULD NOT PUT THE OLD VERSION BACK, a person has to: ${err.message.slice(0, 600)}`),
    );
  }
}

// ---------- a night ----------

async function run() {
  if (!fs.existsSync(envFile)) fail('Not set up here: npm run improve -- install');
  process.loadEnvFile(envFile);
  const lock = path.join(home, 'lock');
  if (!flags.includes('--updated')) {
    const pid = fs.existsSync(lock) && Number(fs.readFileSync(lock, 'utf8'));
    if (pid && alive(pid)) fail(`It is running already (process ${pid}).`);
    fs.writeFileSync(lock, String(process.pid));
    await fresh();
    // Tonight's version of this program, from main.
    const next = path.join(repo, 'laptop-improve/run.mjs');
    if (!process.env.IMPROVE_CHECKS) {
      const { status } = await new Promise((r) => spawn(process.execPath, [next, ...process.argv.slice(2), '--updated'], { stdio: 'inherit' }).on('close', (status) => r({ status })));
      fs.rmSync(lock, { force: true });
      process.exit(status ?? 1);
    }
  }
  const start = await api('POST', '/api/improve/start');
  const { today } = start;
  const dir = path.join(home, 'data', today);
  const state = await api('GET', '/api/improvements');
  const deciding = flags.includes('--decide') || decisionDue(today, state.nights);
  let summary = '';
  let decided = false;
  const report = () => tell('PUT', `/api/improve/nights/${today}`, { summary: summary || 'No summary: something went wrong (see the log).', decided, log: lines.join('\n') });
  try {
    await gather(dir, start, state, false);
    ({ summary } = await claude(prompts.summary(dir), { cwd: dir, timeout: 15 * MINUTE }));
    await report();
    if (deciding) {
      await gather(dir, start, state, true);
      await decide(dir, state, today);
      decided = true;
    }
  } catch (e) {
    log(`Went wrong: ${e.message.slice(0, 1500)}`);
    process.exitCode = 1;
  }
  await report();
  for (const old of fs.readdirSync(path.join(home, 'data'))) if (old < addDays(today, -KEEP_NIGHTS)) fs.rmSync(path.join(home, 'data', old), { recursive: true, force: true });
  log('Done');
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// ---------- setting up ----------

const crontab = () => {
  try {
    return execFileSync('crontab', ['-l'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return ''; // none yet
  }
};
const others = () => crontab().split('\n').filter((l) => !l.includes(MARK));
const setCrontab = (all) => execFileSync('crontab', ['-'], { input: all.join('\n').replace(/\n*$/, '\n') });

async function install() {
  const main = path.dirname(here);
  if (home === main || main === repo) fail('Run this in your own checkout.');
  process.loadEnvFile(path.join(main, 'worker/.admin.env'));
  const url = process.env.SITE.replace(/\/+$/, '');
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(repo)) execFileSync('git', ['clone', '--quiet', execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: main, encoding: 'utf8' }).trim(), repo], { stdio: 'inherit' });
  await fresh();
  const res = await fetch(`${url}/api/admin/improver-token`, { method: 'POST', headers: { authorization: `Bearer ${process.env.ADMIN_TOKEN}` } });
  if (!res.ok) fail(`The site refused to make a key: ${res.status}`);
  fs.writeFileSync(envFile, `SITE=${url}\nIMPROVE_TOKEN=${(await res.json()).token}\n`, { mode: 0o600 });
  setCrontab([...others().filter((l, i, a) => l || i < a.length - 1), `0 2 * * * "${process.execPath}" "${path.join(repo, 'laptop-improve/run.mjs')}" run >> "${path.join(home, 'run.log')}" 2>&1 ${MARK}`]);
  console.log(`Set up: every night at 2:00. Decisions from ${FIRST_DECISION} on. Everything is in ${home}`);
}

async function status() {
  const line = crontab().split('\n').find((l) => l.includes(MARK));
  console.log(line ? `In the crontab: ${line}` : 'Not in the crontab here.');
  if (!fs.existsSync(envFile)) return;
  process.loadEnvFile(envFile);
  const { nights, improvements, complaints } = await api('GET', '/api/improvements');
  console.log(`Complaints: ${complaints.length} (${complaints.filter((c) => c.state === 'new').length} new). Improvements:`);
  for (const i of improvements.slice(0, 20)) console.log(`  #${i.id} ${i.state}: ${i.title}`);
  for (const n of nights.slice(0, 3)) console.log(`\n${n.night}${n.decided ? ' (decided)' : ''}\n${n.summary}\n${n.log}`);
  if (!nights.length) console.log('No nights yet.');
}

switch (command) {
  case 'run':
    await run().catch((e) => fail(e.message));
    break;
  case 'install':
    await install();
    break;
  case 'uninstall':
    setCrontab(others());
    console.log(`No longer runs. Its files are still in ${home}`);
    break;
  case 'status':
    await status();
    break;
  default:
    fail('npm run improve -- install | status | run [--decide] [--dry] | uninstall');
}
