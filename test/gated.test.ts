import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dropBotBoilerplate } from '../src/boilerplate.ts';
import { plan } from '../src/plan.ts';
import { bodyLines, buildReview, LintError, type Draft } from '../src/post.ts';
import { limitNotice, reaskDue, REASK_BODY } from '../src/reask.ts';

test("a test file's name and size raise no risk and add no lens; the code file beside it still does", () => {
  const opts = { stacked: false, orgRules: true };
  const tests = [
    { filename: 'apps/vqs/backend/src/controllers/auth.controller.test.ts', additions: 3000, deletions: 0 },
    { filename: 'docs/plans/test-coverage.md', additions: 26, deletions: 3 },
  ];
  const only = plan(tests, opts);
  assert.ok(only.risk < 15, `risk ${only.risk}`);
  assert.ok(!only.lenses.includes('security') && !only.lenses.includes('breaker'));
  assert.ok(!only.drivers.some((d) => /auth|changed/.test(d)), only.drivers.join('; '));
  const withCode = plan([...tests, { filename: 'apps/vqs/backend/src/controllers/auth.controller.ts', additions: 30, deletions: 0 }], opts);
  for (const lens of ['security', 'specs-and-safety', 'breaker']) assert.ok(withCode.lenses.includes(lens), lens);
  assert.ok(plan([{ filename: 'src/big.ts', additions: 600, deletions: 0 }], opts).drivers.includes('600 changed code lines'));
});

test("a bot's collapsed boilerplate is dropped, nested blocks included; blocks that hold findings stay", () => {
  const body = [
    'Actionable comments posted: 2',
    '<details>',
    '<summary>🧹 Nitpick comments (1)</summary>',
    'rename `x` in a.ts',
    '<details>',
    '<summary>🤖 Prompt for AI Agents</summary>',
    'In a.ts, rename x to count.',
    '</details>',
    '</details>',
    '<details>',
    '<summary>Review details</summary>',
    '<details><summary>Commits</summary>abc123</details>',
    '<details><summary>Files selected for processing (3)</summary>a.ts</details>',
    '</details>',
    '<details><summary>Outside diff range comments (1)</summary>b.ts:4 is unused</details>',
  ].join('\n');
  const r = dropBotBoilerplate(body);
  assert.equal(r.removed, 2, 'the outer Review details block counts once, with what it holds');
  assert.match(r.text, /Actionable comments posted: 2/);
  assert.match(r.text, /rename `x` in a\.ts/);
  assert.match(r.text, /b\.ts:4 is unused/);
  assert.doesNotMatch(r.text, /Prompt for AI Agents|abc123|Files selected|Review details/);
  const plain = 'no blocks here\n\n\nthree newlines stay';
  assert.deepEqual(dropBotBoilerplate(plain), { text: plain, removed: 0 });
  const open = '<details><summary>Review details</summary>never closed';
  assert.deepEqual(dropBotBoilerplate(open), { text: open, removed: 0 });
});

const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 10, min)).toISOString();
const notice = (min: number, body = 'You are rate limited by coderabbit.ai. Next included review available in 12 minutes.') => ({ user: { login: 'coderabbitai[bot]' }, body, created_at: at(min) });

test("CodeRabbit's limit notice gives when it was posted and how long to wait", () => {
  assert.deepEqual(limitNotice([notice(0)], 'coderabbitai[bot]'), { at: at(0), minutes: 12 });
  assert.deepEqual(limitNotice([notice(0), notice(30, 'Rate limited by CodeRabbit: available in 1 hour and 5 minutes')], 'coderabbitai[bot]'), { at: at(30), minutes: 65 });
  assert.deepEqual(limitNotice([notice(0, 'rate limited by coderabbit')], 'coderabbitai[bot]'), { at: at(0), minutes: 60 });
  assert.equal(limitNotice([{ ...notice(0), user: { login: 'someone' } }], 'coderabbitai[bot]'), null);
  assert.equal(limitNotice([{ ...notice(0), body: 'Walkthrough of the change' }], 'coderabbitai[bot]'), null);
});

test('CodeRabbit is asked again once per commit, only after the limit lifts, on an open PR at the same head it has not reviewed since', () => {
  const base = { open: true, headAt: at(-5), notice: { at: at(0), minutes: 12 }, reviewedAt: [at(-60)], askedAt: [], askedHead: false };
  assert.deepEqual(reaskDue({ ...base, now: new Date(at(13)) }), { ask: false, why: `the limit lifts at ${at(14)}` });
  assert.deepEqual(reaskDue({ ...base, now: new Date(at(14)) }), { ask: true });
  const later = new Date(at(40));
  assert.equal(reaskDue({ ...base, askedHead: true, now: later }).ask, false, 'asked once for this commit');
  assert.equal(reaskDue({ ...base, askedAt: [at(20)], now: later }).ask, false, 'someone already asked by hand');
  assert.equal(reaskDue({ ...base, askedAt: [at(-30)], now: later }).ask, true, 'an ask before the notice is for an older commit');
  assert.equal(reaskDue({ ...base, headAt: at(5), now: later }).ask, false, 'the head moved');
  assert.equal(reaskDue({ ...base, open: false, now: later }).ask, false);
  assert.equal(reaskDue({ ...base, reviewedAt: [at(20)], now: later }).ask, false, 'CodeRabbit reviewed since');
  assert.equal(reaskDue({ ...base, notice: null, now: later }).ask, false);
  assert.equal(REASK_BODY, '@coderabbitai review');
});

const head = 'a'.repeat(40);
const files = [{ filename: 'src/a.ts', patch: '@@ -1,2 +1,4 @@\n a\n+b\n+c\n d' }];
const nit = { severity: 'nit' as const, path: 'src/a.ts', line: 2, body: 'rename to `count`' };
const build = (d: Partial<Draft>) => buildReview({ org: 'o', repo: 'o/r', number: 1, head, findings: [], ...d }, { pending: false, attribution: "From Sam's AI reviewer", files });

test('the review body says what a partial review did not read and lists the points about the PR itself; a full review with neither has none', () => {
  assert.equal(build({ findings: [nit] }).body, '');
  assert.equal(build({ findings: [nit], filesRead: 12, filesTotal: 12 }).body, '');
  const partial = build({ findings: [nit], filesRead: 40, filesTotal: 347, bodyPoints: ['The title says "fix" but the change adds a feature.'] });
  assert.deepEqual(partial.body.split('\n').slice(0, 2), ['- Sous read 40 of 347 changed files; the rest were not reviewed.', '- The title says "fix" but the change adds a feature.']);
  assert.match(partial.body, /_From Sam's AI reviewer_\n\n<!-- sous:aaaaaaaaaaaa -->$/);
  assert.equal(partial.comments.length, 1);
  assert.deepEqual(bodyLines({ filesRead: 40, filesTotal: 347, commentsCut: 3 }), ['- Sous read 40 of 347 changed files; the rest were not reviewed.', '- 3 more comments were left out by the limit per review.']);
  assert.deepEqual(bodyLines({ filesRead: 1, filesTotal: 13, filesNotRead: Array.from({ length: 12 }, (_, i) => `f${i}.ts`) }), ['Sous read 1 of 13 changed files; the rest were not reviewed: `f0.ts`, `f1.ts`, `f2.ts`, `f3.ts`, `f4.ts`, `f5.ts`, `f6.ts`, `f7.ts`, `f8.ts`, `f9.ts` and 2 more.']);
  assert.deepEqual(bodyLines({ moved: true, head: 'a'.repeat(40) }), ['This review read aaaaaaaaaaaa. Commits pushed after it are reviewed next.']);
  assert.deepEqual(bodyLines({ bodyPoints: ['how was this tested?\nA line on the steps would help.'] }), ['how was this tested? A line on the steps would help.']);
  // A point about the PR alone is a review: a body and no inline comment.
  const only = build({ bodyPoints: ['how was this tested?'] });
  assert.deepEqual([only.comments.length, only.event, only.body.startsWith('how was this tested?')], [0, 'COMMENT', true]);
  assert.throws(() => build({ bodyPoints: ['   '] }), /no findings/);
  // The body is linted like a comment.
  assert.throws(() => build({ findings: [nit], bodyPoints: ['Please add testing notes.'] }), (e: Error) => e instanceof LintError && /review body: please\/sorry/.test(e.message));
});

test("CodeRabbit's notice is dated by its last edit, and a file-count skip is no limit", () => {
  assert.deepEqual(limitNotice([{ ...notice(0), updated_at: at(40) }], 'coderabbitai[bot]'), { at: at(40), minutes: 12 });
  const skip = '<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->\n> ## Review skipped\n> This PR contains 439 files, which is 289 over the limit of 150.';
  assert.equal(limitNotice([notice(0, skip)], 'coderabbitai[bot]'), null);
});
