import crypto from 'node:crypto';
import type { Context, MiddlewareHandler } from 'hono';
import { requireHuman, requirePerson } from './auth.js';
import { parseDate } from './daily.js';
import type { DB } from './db.js';
import { rateLimit, readBody, type App, type AppEnv, type Services } from './http.js';
import { HttpError, now, sha256 } from './store.js';
import { localDate } from '../../server/src/localTime.js';

// How the apps improve themselves. Every night at 2:00 a computer at home runs laptop-improve/run.mjs, which has Claude look at how the
// apps are used (usage.ts) and at what people complained about, and twice a week lets it change something. Here is what
// both sides remember:
//   - complaints: what annoys people, spoken (transcribed here) or typed in any app, or told to an assistant;
//   - improvements: every change, made or proposed, with why, what was expected of it, and what came of it;
//   - improvement_nights: what each night found.
// The computer has its own token (pmn_…, `npm run admin -- improver-token`), which is good for these routes and for reading usage.

const TOKEN_PREFIX = 'pmn_';
const TOKEN_META = 'improver_token';
const MAX_TEXT = 4000;
/** About ten minutes of speech; the apps stop at three. */
const MAX_AUDIO = 5 * 1024 * 1024;
const MAX_TRIES = 5;
const HOUR = 3_600_000;
/** People get this long to run into a change before they are asked whether it is better. */
const ASK_AFTER = 12 * HOUR;
const ASK_AGAIN = 48 * HOUR;
const MAX_ASKED = 3;

export const IMPROVEMENT_KINDS = ['fault', 'complaint', 'friction', 'judgement'] as const;
/** proposed → approved or rejected; shipped → kept or undone; failed: tried, and not good enough to ship. */
export const IMPROVEMENT_STATES = ['proposed', 'approved', 'rejected', 'shipped', 'kept', 'undone', 'failed'] as const;
const COMPLAINT_STATES = ['new', 'planned', 'done', 'declined'];
const APPS = ['home', 'messages', 'todo', 'sleep', 'recipes', 'buttons', 'family', 'today'];

/** Speech to text; throws when it can't be done now. '' when nothing is said in it. */
export type Transcribe = (audio: Uint8Array) => Promise<string>;

export function transcriber(ai: Ai | undefined): Transcribe {
  return async (audio) => {
    if (!ai) throw new Error('no AI binding');
    const res = (await ai.run('@cf/openai/whisper-large-v3-turbo', { audio: Buffer.from(audio).toString('base64'), vad_filter: true })) as { text?: string };
    return (res.text ?? '').trim();
  };
}

/** A new token for the computer that does the improving; the old one stops working. */
export function newImproverToken(db: DB): string {
  const token = TOKEN_PREFIX + crypto.randomBytes(32).toString('base64url');
  db.setMeta(TOKEN_META, sha256(token));
  return token;
}

const isImprover = (db: DB, c: Context<AppEnv>) => {
  const token = c.req.header('authorization')?.match(/^Bearer (pmn_[\w-]+)$/)?.[1];
  return !!token && sha256(token) === db.getMeta(TOKEN_META);
};

const requireImprover = (s: Services): MiddlewareHandler<AppEnv> => async (c, next) =>
  isImprover(s.db, c) ? next() : c.json({ error: 'Only for the improver' }, 401);

/** People, their assistants, and the improver. */
export function orImprover(s: Services): MiddlewareHandler<AppEnv> {
  const person = requirePerson(s);
  return async (c, next) => (isImprover(s.db, c) ? next() : person(c, next));
}

interface ComplaintRow {
  id: number; user_id: number; app: string; screen: string; via: string; text: string | null; recording: string | null; tries: number;
  state: string; note: string; improvement_id: number | null; follows_id: number | null; created_at: number;
}
interface ImprovementRow {
  id: number; app: string; kind: string; state: string; title: string; evidence: string; plan: string; prediction: string; guard: string; question: string;
  check_on: string | null; commit_id: string | null; result: string; created_at: number; shipped_at: number | null; decided_at: number | null; decided_by: number | null;
}

const complaint = (r: ComplaintRow) => ({
  id: r.id, person: r.user_id, app: r.app, screen: r.screen, via: r.via, text: r.text, state: r.state, note: r.note, improvementId: r.improvement_id, notBetterAfter: r.follows_id, at: r.created_at,
});

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const oneOf = (v: unknown, all: readonly string[], what: string) => {
  if (typeof v !== 'string' || !all.includes(v)) throw new HttpError(400, `${what} must be one of ${all.join(', ')}`);
  return v;
};

export function registerImproveRoutes(app: App, s: Services) {
  const { db, files, tz } = s;
  const human = requireHuman(s);
  const improver = requireImprover(s);

  const improvement = (r: ImprovementRow) => ({
    id: r.id, app: r.app, kind: r.kind, state: r.state, title: r.title, evidence: r.evidence, plan: r.plan, prediction: r.prediction, mustNotGetWorse: r.guard,
    question: r.question, checkOn: r.check_on, commit: r.commit_id, result: r.result, createdAt: r.created_at, shippedAt: r.shipped_at, decidedAt: r.decided_at, decidedBy: r.decided_by,
    complaints: (db.prepare('SELECT id FROM complaints WHERE improvement_id = ? ORDER BY id').all(r.id) as { id: number }[]).map((x) => x.id),
    answers: (db.prepare('SELECT user_id, answer, at FROM improvement_answers WHERE improvement_id = ? AND answer IS NOT NULL').all(r.id) as any[]).map((a) => ({ person: a.user_id, better: a.answer === 'yes', at: a.at })),
  });
  const getImprovement = (id: string) => {
    const r = db.prepare('SELECT * FROM improvements WHERE id = ?').get(Number(id)) as ImprovementRow | undefined;
    if (!r) throw new HttpError(404, 'No such improvement');
    return r;
  };

  // ---------- complaints ----------

  /** The improvement a complaint is about, when it comes from answering "Better?" with no. */
  const about = (v: unknown) => (v && db.prepare('SELECT 1 FROM improvements WHERE id = ?').get(Number(v)) ? Number(v) : null);
  const add = (c: { user: number; app: unknown; screen: unknown; via: string; text: string | null; recording?: string; about?: unknown }) => {
    const { lastInsertRowid } = db
      .prepare(`INSERT INTO complaints (user_id, app, screen, via, text, recording, tries, state, note, follows_id, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, 'new', '', ?, ?)`)
      .run(c.user, APPS.includes(c.app as string) ? c.app : '', str(c.screen, 160), c.via, c.text, c.recording ?? null, about(c.about), now());
    return complaint(db.prepare('SELECT * FROM complaints WHERE id = ?').get(lastInsertRowid) as ComplaintRow);
  };
  const limit = rateLimit(30, '10 minutes');

  app.post('/api/complaints', requirePerson(s), limit, async (c) => {
    const b = await readBody(c, 64 * 1024);
    const text = str(b.text, MAX_TEXT);
    if (!text) throw new HttpError(400, 'Say what is annoying');
    return c.json({ complaint: add({ user: c.var.user.id, app: b.app, screen: b.screen, via: c.var.authMethod === 'oauth' ? 'assistant' : 'typed', text, about: b.about }) }, 201);
  });

  /** A recording. Written down at once and not kept; when that fails now, it is kept until it works (transcribeWaiting). */
  app.post('/api/complaints/voice', human, limit, async (c) => {
    if (!/^(audio|video)\//.test(c.req.header('content-type') ?? '')) throw new HttpError(415, 'Not a recording');
    if (Number(c.req.header('content-length') ?? 0) > MAX_AUDIO) throw new HttpError(413, 'That recording is too long');
    const audio = new Uint8Array(await c.req.arrayBuffer());
    if (!audio.length) throw new HttpError(400, 'The recording is empty');
    if (audio.length > MAX_AUDIO) throw new HttpError(413, 'That recording is too long');
    const more = { user: c.var.user.id, app: c.req.query('app'), screen: c.req.query('screen'), via: 'voice', about: c.req.query('about') };
    let text: string;
    try {
      text = await s.transcribe(audio);
    } catch (err) {
      console.error('could not transcribe a complaint', err);
      const recording = `complaints/${crypto.randomUUID()}`;
      await files.put(recording, audio);
      return c.json({ complaint: add({ ...more, text: null, recording }) }, 201);
    }
    if (!text) throw new HttpError(422, 'Nothing was heard');
    return c.json({ complaint: add({ ...more, text: text.slice(0, MAX_TEXT) }) }, 201);
  });

  /** Not what I said: gone, unless something was made of it already. */
  app.delete('/api/complaints/:id', human, async (c) => {
    const r = db.prepare(`DELETE FROM complaints WHERE id = ? AND user_id = ? AND state = 'new' RETURNING recording`).get(Number(c.req.param('id')), c.var.user.id) as { recording: string | null } | undefined;
    if (!r) throw new HttpError(404, 'No such complaint');
    if (r.recording) await files.delete(r.recording);
    return c.json({ ok: true });
  });

  /** Recordings that couldn't be written down when they came in. They are deleted as soon as they are, or when it keeps failing. */
  async function transcribeWaiting() {
    for (const r of db.prepare('SELECT * FROM complaints WHERE recording IS NOT NULL').all() as ComplaintRow[]) {
      let text: string | null = null;
      try {
        const file = await files.get(r.recording!);
        text = file ? (await s.transcribe(new Uint8Array(await file.arrayBuffer()))).slice(0, MAX_TEXT) : '';
      } catch (err) {
        console.error('could not transcribe a complaint', err);
        if (r.tries + 1 < MAX_TRIES) {
          db.prepare('UPDATE complaints SET tries = tries + 1 WHERE id = ?').run(r.id);
          continue;
        }
      }
      db.prepare('UPDATE complaints SET text = ?, recording = NULL, state = ?, note = ? WHERE id = ?').run(
        text ?? '', text ? 'new' : 'declined', text ? '' : text === null ? 'The recording could not be written down' : 'Nothing was heard in the recording', r.id,
      );
      await files.delete(r.recording!);
    }
  }

  // ---------- "Better?" ----------

  // Whoever complained is asked once the change has been there for a while, in the app it is about; one question a day at most.
  app.get('/api/improvements/question', human, (c) => {
    const t = now();
    const me = c.var.user.id;
    const app = c.req.query('app') ?? '';
    const today = localDate(t, tz);
    const last = db.prepare('SELECT MAX(at) AS at FROM improvement_answers WHERE user_id = ?').get(me) as { at: number | null };
    if (last.at !== null && localDate(last.at, tz) === today) return c.json({ question: null });
    const r = db
      .prepare(
        `SELECT i.id, i.question FROM improvements i LEFT JOIN improvement_answers a ON a.improvement_id = i.id AND a.user_id = ?1
         WHERE i.state = 'shipped' AND i.question != '' AND i.shipped_at < ?2 AND (i.app = ?3 OR i.app = '')
           AND EXISTS (SELECT 1 FROM complaints WHERE improvement_id = i.id AND user_id = ?1)
           AND (a.user_id IS NULL OR (a.answer IS NULL AND a.at < ?4 AND a.asked < ${MAX_ASKED}))
         ORDER BY i.shipped_at LIMIT 1`,
      )
      .get(me, t - ASK_AFTER, app, t - ASK_AGAIN) as { id: number; question: string } | undefined;
    return c.json({ question: r ?? null });
  });

  app.post('/api/improvements/:id/answer', human, async (c) => {
    const r = getImprovement(c.req.param('id'));
    const { better } = await readBody(c);
    if (better !== null && typeof better !== 'boolean') throw new HttpError(400, 'better must be true, false or null (ask me later)');
    db.prepare(
      `INSERT INTO improvement_answers (improvement_id, user_id, answer, asked, at) VALUES (?, ?, ?, 1, ?)
       ON CONFLICT DO UPDATE SET answer = excluded.answer, asked = asked + 1, at = excluded.at`,
    ).run(r.id, c.var.user.id, better === null ? null : better ? 'yes' : 'no', now());
    return c.json({ ok: true });
  });

  // ---------- how it is going ----------

  /** Everything there is to know: for people's assistants, and for the improver. */
  app.get('/api/improvements', orImprover(s), (c) =>
    c.json({
      improvements: (db.prepare('SELECT * FROM improvements ORDER BY id DESC LIMIT 300').all() as ImprovementRow[]).map(improvement),
      complaints: (db.prepare('SELECT * FROM complaints ORDER BY id DESC LIMIT 300').all() as ComplaintRow[]).map(complaint),
      nights: (db.prepare('SELECT * FROM improvement_nights ORDER BY night DESC LIMIT 30').all() as any[]).map((n) => ({ night: n.night, summary: n.summary, decided: !!n.decided, log: n.log, at: n.at })),
    }),
  );

  /** A person decides about a proposal. */
  app.post('/api/improvements/:id/decide', requirePerson(s), async (c) => {
    const r = getImprovement(c.req.param('id'));
    const b = await readBody(c);
    if (typeof b.approve !== 'boolean') throw new HttpError(400, 'approve must be true or false');
    if (!['proposed', 'approved', 'rejected'].includes(r.state)) throw new HttpError(409, `It is ${r.state} already`);
    db.prepare('UPDATE improvements SET state = ?, result = ?, decided_at = ?, decided_by = ? WHERE id = ?').run(b.approve ? 'approved' : 'rejected', str(b.note, 1000), now(), c.var.user.id, r.id);
    if (!b.approve) db.prepare(`UPDATE complaints SET state = 'declined', note = ? WHERE improvement_id = ? AND state = 'planned'`).run(str(b.note, 1000) || 'The proposal was turned down', r.id);
    return c.json({ improvement: improvement(getImprovement(c.req.param('id'))) });
  });

  // ---------- the improver ----------

  /** The first thing each night: recordings that are still waiting. */
  app.post('/api/improve/start', improver, async (c) => {
    await transcribeWaiting();
    const people = db.prepare('SELECT id, display_name AS name FROM users WHERE is_bot = 0 ORDER BY id').all();
    return c.json({ today: localDate(now(), tz), people });
  });

  app.put('/api/improve/nights/:night', improver, async (c) => {
    const night = parseDate(c.req.param('night'), 'night');
    const b = await readBody(c);
    db.prepare(
      `INSERT INTO improvement_nights (night, summary, decided, log, at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT DO UPDATE SET summary = excluded.summary, decided = MAX(decided, excluded.decided), log = excluded.log, at = excluded.at`,
    ).run(night, str(b.summary, 20_000), b.decided ? 1 : 0, str(b.log, 20_000), now());
    return c.json({ ok: true });
  });

  /** The columns the improver writes, from the names it uses. */
  const FIELDS: Record<string, [column: string, read: (v: unknown) => unknown]> = {
    app: ['app', (v) => (v === '' ? '' : oneOf(v, APPS, 'app'))],
    kind: ['kind', (v) => oneOf(v, IMPROVEMENT_KINDS, 'kind')],
    // Only people approve and reject.
    state: ['state', (v) => oneOf(v, IMPROVEMENT_STATES.filter((x) => x !== 'approved' && x !== 'rejected'), 'state')],
    title: ['title', (v) => str(v, 200)],
    evidence: ['evidence', (v) => str(v, 3000)],
    plan: ['plan', (v) => str(v, 3000)],
    prediction: ['prediction', (v) => str(v, 1000)],
    mustNotGetWorse: ['guard', (v) => str(v, 1000)],
    question: ['question', (v) => str(v, 200)],
    checkOn: ['check_on', (v) => (v === null ? null : parseDate(v as string, 'checkOn'))],
    commit: ['commit_id', (v) => str(v, 64)],
    result: ['result', (v) => str(v, 3000)],
  };
  const fields = (b: Record<string, unknown>) => {
    const all = Object.entries(FIELDS).filter(([k]) => b[k] !== undefined).map(([k, [column, read]]) => [column, read(b[k])] as const);
    if (b.state === 'shipped') all.push(['shipped_at', now()]);
    return all;
  };
  const link = (id: number, b: Record<string, unknown>) => {
    if (!Array.isArray(b.complaints)) return;
    for (const x of b.complaints) db.prepare(`UPDATE complaints SET improvement_id = ?, state = CASE state WHEN 'new' THEN 'planned' ELSE state END WHERE id = ?`).run(id, Number(x));
  };
  /** What became of a change is what became of the complaints behind it. */
  const settle = (id: number) => {
    const r = getImprovement(String(id));
    if (r.state === 'shipped' || r.state === 'kept') db.prepare(`UPDATE complaints SET state = 'done' WHERE improvement_id = ? AND state IN ('new', 'planned')`).run(id);
    // Undone, or it didn't work out: the complaint stands again.
    if (r.state === 'undone' || r.state === 'failed') db.prepare(`UPDATE complaints SET state = 'new' WHERE improvement_id = ? AND state IN ('planned', 'done')`).run(id);
    return improvement(r);
  };

  app.post('/api/improve/improvements', improver, async (c) => {
    const b = await readBody(c);
    if (!str(b.title, 200)) throw new HttpError(400, 'title missing');
    const set = new Map<string, unknown>([
      ['app', ''], ['evidence', ''], ['plan', ''], ['prediction', ''], ['guard', ''], ['question', ''], ['result', ''], ['created_at', now()],
      ...fields({ kind: b.kind ?? '', state: b.state ?? '', ...b }),
    ]);
    const id = db.transaction(() => {
      const { lastInsertRowid } = db.prepare(`INSERT INTO improvements (${[...set.keys()].join(', ')}) VALUES (${[...set].map(() => '?').join(', ')})`).run(...set.values());
      link(Number(lastInsertRowid), b);
      return Number(lastInsertRowid);
    })();
    return c.json({ improvement: settle(id) }, 201);
  });

  app.patch('/api/improve/improvements/:id', improver, async (c) => {
    const { id } = getImprovement(c.req.param('id'));
    const b = await readBody(c);
    const set = fields(b);
    db.transaction(() => {
      if (set.length) db.prepare(`UPDATE improvements SET ${set.map(([k]) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...set.map(([, v]) => v), id);
      link(id, b);
    })();
    return c.json({ improvement: settle(id) });
  });

  app.patch('/api/improve/complaints/:id', improver, async (c) => {
    const b = await readBody(c);
    const r = db
      .prepare('UPDATE complaints SET state = ?, note = ? WHERE id = ? RETURNING *')
      .get(oneOf(b.state, COMPLAINT_STATES, 'state'), str(b.note, 1000), Number(c.req.param('id'))) as ComplaintRow | undefined;
    if (!r) throw new HttpError(404, 'No such complaint');
    return c.json({ complaint: complaint(r) });
  });
}
