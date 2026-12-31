// What the nightly run may do by itself. Claude writes the changes, but these limits are checked here, by plain code, before anything
// is pushed. This folder is itself out of reach, so the run can't change its own limits.
//
// Agreed on 2026-12-31: faults and small complaint fixes ship by themselves; everything else is a proposal, built only once a person
// approved it. Sign-in, deleting data, location, the camera player and the Android apps always need a session with a person.

/** The first night on which anything is decided, and the weekdays (0 = Sunday) of the nights after that. */
export const FIRST_DECISION = '2027-01-08';
export const DECISION_DAYS = [2, 5]; // Tuesday, Friday

export const MAX_BUILDS = 2;
export const MAX_PROPOSALS = 3;
/** Lines added and removed. */
export const MAX_LINES = { alone: 250, approved: 1200 };

const ALLOWED = [
  /^web\/(messages|todo|sleep|recipes|buttons|family|today)\/src\/[\w/.-]+\.(tsx?|css)$/,
  /^web\/shared\/(base\.css|(Dialog|Menu|Feedback)\.tsx|(live|pictures|router|store)\.ts)$/,
  /^worker\/src\/(daily|dishes|meals|recipes|routes|shopping|sleep|todo|todoRepeats)\.ts$/,
  /^server\/src\/(lightText|localTime|nutrition|recipeText|relationships|sleepDays)\.ts$/,
  /^worker\/test\/\w+\.test\.ts$/,
];
/** Inside what is allowed, but not without a person: cameras, location, the helpers on people's computers. */
const PROTECTED = [
  /^web\/sleep\/src\/(camera|laptopPlayer)\.ts$/,
  /^web\/sleep\/src\/pages\/(CameraView|CryAlertsDialog|LaptopCamerasDialog)\.tsx$/,
  /^web\/family\/src\/(phone|locationStatus|helper|musicHelper)\.ts$/,
  /^web\/family\/src\/(CameraDialog|HelperDialogs|MusicConnectDialog)\.tsx$/,
  /^web\/family\/src\/pages\/(MapPage|PhonePage)\.tsx$/,
  /^web\/buttons\/src\/(helper\.ts|pages\/Computers\.tsx)$/,
  /(^|\/)\.\.?(\/|$)/,
];

export const mayTouch = (file) => ALLOWED.some((r) => r.test(file)) && !PROTECTED.some((r) => r.test(file));

/** In code added to the server: deleting data, or changing what the database looks like. */
const DATA = /\b(DELETE\s+FROM|DROP\s+(TABLE|INDEX|COLUMN)|ALTER\s+TABLE|CREATE\s+TABLE|TRUNCATE)\b|\bfiles\.delete\(/i;
const OUTSIDE = /\bhttps?:\/\/(?!localhost|127\.0\.0\.1|family\.test)[\w.-]+/;

/**
 * Why a change may not ship; empty when it may.
 * `raw`: `git diff --cached --raw --no-renames`, `numstat`: `… --numstat --no-renames`, `patch`: `… --unified=0 --no-renames`.
 */
export function problems({ raw, numstat, patch, approved }) {
  const out = [];
  const files = raw.split('\n').filter(Boolean).map((l) => {
    const [meta, file] = l.split('\t');
    const [, mode, , , status] = meta.split(' ');
    return { mode, status, file };
  });
  if (!files.length) return ['Nothing was changed.'];
  for (const { mode, status, file } of files) {
    if (!mayTouch(file)) out.push(`${file} may not be changed without a person.`);
    else if (status !== 'M' && status !== 'A') out.push(`${file}: files may only be added and changed, not removed or anything else (${status}).`);
    else if (mode !== '100644') out.push(`${file} must be an ordinary file.`);
  }
  let lines = 0;
  for (const l of numstat.split('\n').filter(Boolean)) {
    const [added, removed, file] = l.split('\t');
    if (added === '-') out.push(`${file} is not text.`);
    // Tests don't count: they should be thorough. But what is there stays: it is what keeps a change from breaking other things.
    else if (file.startsWith('worker/test/')) {
      if (Number(removed) && !approved) out.push(`${file}: tests may be added, but the ones that are there may not be changed.`);
    } else lines += Number(added) + Number(removed);
  }
  const max = approved ? MAX_LINES.approved : MAX_LINES.alone;
  if (lines > max) out.push(`Too big: ${lines} lines changed, at most ${max}.`);
  let file = '';
  for (const l of patch.split('\n')) {
    if (l.startsWith('+++ ')) file = l.slice(6);
    else if (l.startsWith('+') && !file.startsWith('worker/test/')) {
      if (/^(worker|server)\//.test(file) && DATA.test(l)) out.push(`${file}: deleting data or changing the database needs a person: ${l.slice(1).trim().slice(0, 100)}`);
      if (OUTSIDE.test(l)) out.push(`${file}: no new addresses on the internet: ${l.slice(1).trim().slice(0, 100)}`);
    }
  }
  return out;
}

const day = 86_400_000;
export const addDays = (date, n) => new Date(Date.parse(date) + n * day).toISOString().slice(0, 10);

/** Whether tonight is for deciding: the latest decision night hasn't had its decisions yet (the computer may have been off). */
export function decisionDue(today, nights) {
  let last = today;
  while (!DECISION_DAYS.includes(new Date(last).getUTCDay())) last = addDays(last, -1);
  return last >= FIRST_DECISION && !nights.some((n) => n.decided && n.night >= last);
}

/** Which changes may be built, of what Claude chose. */
export function buildable(builds, improvements) {
  return builds
    .filter((b) => {
      if (b.kind === 'approved') return improvements.some((i) => i.id === b.improvementId && i.state === 'approved');
      return b.kind === 'fault' || (b.kind === 'complaint' && b.complaints.length > 0);
    })
    .slice(0, MAX_BUILDS);
}
