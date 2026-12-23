import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dropBotBoilerplate } from '../src/boilerplate.ts';
import { plan } from '../src/plan.ts';
import { bodyLines, buildReview, LintError, type Draft } from '../src/post.ts';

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
