import { describe, expect, it } from 'vitest';
// @ts-expect-error plain JavaScript, for a computer at home
import { buildable, decisionDue, mayTouch, problems } from '../../laptop-improve/rules.mjs';

// What the nightly run may ship without a person (laptop-improve/rules.mjs).

const diff = (file: string, o: { status?: string; mode?: string; lines?: [number, number]; add?: string[]; approved?: boolean } = {}) =>
  problems({
    raw: `:100644 ${o.mode ?? '100644'} abc def ${o.status ?? 'M'}\t${file}`,
    numstat: `${(o.lines ?? [3, 1]).join('\t')}\t${file}`,
    patch: [`--- a/${file}`, `+++ b/${file}`, '@@ -1 +1 @@', ...(o.add ?? ['const a = 1;']).map((l) => `+${l}`)].join('\n'),
    approved: o.approved ?? false,
  }) as string[];

describe('the nightly run', () => {
  it('may change the apps, but not what needs a person', () => {
    for (const f of ['web/todo/src/pages/Shopping.tsx', 'web/shared/base.css', 'web/sleep/src/styles.css', 'worker/src/daily.ts', 'server/src/sleepDays.ts', 'worker/test/daily.test.ts']) expect(mayTouch(f), f).toBe(true);
    for (const f of [
      'worker/src/auth.ts', 'worker/src/signIn.ts', 'worker/src/schema.ts', 'worker/src/location.ts', 'worker/src/mcp.ts', 'worker/src/usage.ts', 'worker/src/improve.ts', 'worker/wrangler.jsonc', 'worker/test/improve.node.test.ts',
      'web/shared/track.ts', 'web/shared/api.ts', 'web/home/src/Home.tsx', 'web/sleep/src/pages/CameraView.tsx', 'web/sleep/src/camera.ts', 'web/family/src/pages/MapPage.tsx', 'web/todo/src/../../../deploy/deploy.sh', 'web/todo/vite.config.ts',
      'laptop-improve/rules.mjs', 'deploy/deploy.sh', 'package.json', 'package-lock.json', 'CLAUDE.md', '.claude/settings.json', '.github/workflows/x.yml', 'mobile/android/app/build.gradle',
    ])
      expect(mayTouch(f), f).toBe(false);
  });

  it('ships only small, additive, harmless changes', () => {
    expect(diff('web/todo/src/App.tsx')).toEqual([]);
    expect(problems({ raw: '', numstat: '', patch: '', approved: true })).toHaveLength(1);
    expect(diff('worker/src/auth.ts', { approved: true })).toHaveLength(1);
    expect(diff('web/todo/src/App.tsx', { status: 'D' })).toHaveLength(1);
    expect(diff('web/todo/src/App.tsx', { mode: '120000' })).toHaveLength(1);
    expect(diff('web/todo/src/App.tsx', { lines: [200, 51] })).toHaveLength(1);
    expect(diff('web/todo/src/App.tsx', { lines: [200, 51], approved: true })).toEqual([]);
    expect(diff('worker/test/daily.test.ts', { lines: [400, 0] })).toEqual([]);
    expect(diff('worker/test/daily.test.ts', { lines: [4, 1] })).toHaveLength(1);
    expect(diff('worker/src/daily.ts', { add: ['db.prepare("DELETE FROM daily_items").run();'], approved: true })).toHaveLength(1);
    expect(diff('web/todo/src/App.tsx', { add: ["fetch('https://elsewhere.example/x')"] })).toHaveLength(1);
  });

  it('decides on Tuesdays and Fridays from 2027-01-08 on, and catches up', () => {
    expect(decisionDue('2027-01-05', [])).toBe(false);
    expect(decisionDue('2027-01-08', [{ night: '2027-01-07', decided: false }])).toBe(true);
    expect(decisionDue('2027-01-08', [{ night: '2027-01-08', decided: true }])).toBe(false);
    expect(decisionDue('2027-01-10', [{ night: '2027-01-08', decided: true }])).toBe(false);
    expect(decisionDue('2027-01-10', [{ night: '2027-01-07', decided: false }])).toBe(true);
    expect(decisionDue('2027-01-12', [{ night: '2027-01-08', decided: true }])).toBe(true);
  });

  it('builds only what it may choose itself, and what a person approved', () => {
    const b = (kind: string, more: object = {}) => ({ kind, complaints: [], ...more });
    const known = [{ id: 1, state: 'approved' }, { id: 2, state: 'proposed' }];
    expect(buildable([b('friction'), b('complaint'), b('approved', { improvementId: 2 }), b('approved')], known)).toEqual([]);
    expect(buildable([b('fault'), b('complaint', { complaints: [4] }), b('approved', { improvementId: 1 })], known)).toHaveLength(2);
  });
});
