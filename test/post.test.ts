import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildReview as build, dismissOwn, hasMarker, heldBy, LintError, openQuestions, rightLines, signed, type Draft } from '../src/post.ts';
import { plainBadges } from '../src/comment.ts';
import type { Gh } from '../src/gh.ts';

const head = 'a'.repeat(40);
const draft = (findings: Draft['findings']): Draft => ({ org: 'o', repo: 'o/r', number: 1, head, findings });
const files = [{ filename: 'src/a.ts', patch: '@@ -1,2 +1,10 @@\n a\n+b\n+c\n+d\n+e\n+f\n+g\n+h\n+i\n+j' }];
const buildReview = (d: Draft, o: { pending: boolean; ownPr?: boolean }) => build(d, { ...o, attribution: "From Sam's AI reviewer", files });
const major = { severity: 'major' as const, path: 'src/a.ts', line: 3, body: 'this throws on an empty list', fix: 'return early when the list is empty' };
const nit = { severity: 'nit' as const, path: 'src/a.ts', line: 9, body: 'rename to `count`' };

test('any major requests changes; minors and nits only comment', () => {
  assert.equal(buildReview(draft([major, nit]), { pending: false }).event, 'REQUEST_CHANGES');
  assert.equal(buildReview(draft([nit]), { pending: false }).event, 'COMMENT');
  assert.equal(buildReview(draft([major]), { pending: false, ownPr: true }).event, 'COMMENT', 'GitHub refuses request-changes on your own PR');
});

test('every comment opens with its severity badge, and a critical requests changes', () => {
  const critical = { ...major, severity: 'critical' as const };
  const minor = { ...nit, severity: 'minor' as const };
  const p = buildReview(draft([critical, major, minor, nit]), { pending: false });
  assert.deepEqual(p.comments.map((c) => plainBadges(c.body).split(' ')[0]), ['[CRITICAL]', '[HIGH]', '[MEDIUM]', '[MINOR]']);
  assert.equal(buildReview(draft([critical]), { pending: false }).event, 'REQUEST_CHANGES');
  assert.throws(() => buildReview(draft([{ ...major, body: 'HIGH: this throws on an empty list' }]), { pending: false }), /severity label written in the body or title/);
  assert.throws(() => buildReview(draft([{ ...major, severity: 'blocker' as never }]), { pending: false }), /unknown severity/);
});

test('paused or draft mode leaves the review pending', () => {
  assert.equal(buildReview(draft([major]), { pending: true }).event, undefined);
});

test('no review body; every comment carries the Sous marker', () => {
  const p = buildReview(draft([major]), { pending: false });
  assert.equal(p.body, '');
  assert.ok(p.comments.every((c) => hasMarker(c.body)));
  assert.match(p.comments[0]!.body, /\n\n<details><summary>Fix<\/summary>\n\nreturn early[^\n]*\n\n<\/details>\n\n_From/);
});

test('voice lint refuses to post', () => {
  assert.throws(() => buildReview(draft([{ ...major, body: 'please fix this — it breaks' }]), { pending: false }), LintError);
});

test('fix is optional; its fold appears only when given', () => {
  const p = buildReview(draft([{ ...major, fix: undefined }]), { pending: false });
  assert.doesNotMatch(p.comments[0]!.body, /<details>/);
});

test('every comment ends with the italic attribution', () => {
  const p = buildReview(draft([major, nit]), { pending: false });
  assert.ok(p.comments.every((c) => c.body.includes("_From Sam's AI reviewer_")));
});

test('a review with no findings is refused', () => {
  assert.throws(() => buildReview(draft([]), { pending: false }), /sous mark/);
});

test('a comment on a line outside the diff is refused', () => {
  assert.throws(() => buildReview(draft([{ ...major, line: 40 }]), { pending: false }), /not a line in the diff/);
  assert.deepEqual([...rightLines('@@ -10,3 +10,3 @@\n keep\n-old\n+new\n keep')], [10, 11, 12]);
});

test('dismissOwn refuses a review Sous did not write', async () => {
  const fake = (review: object, comments: object[]): Gh => async (args) => JSON.stringify(args[1]!.includes('/comments') ? comments : review);
  const sous = [{ body: 'x\n\n<!-- sous:aaaaaaaaaaaa -->' }];
  // A person's review: no marker anywhere.
  await assert.rejects(dismissOwn(fake({ user: { login: 'me' }, state: 'CHANGES_REQUESTED', body: '' }, [{ body: 'mine' }]), 'o/r', 1, 7, 'me', [7], 'fixed'), /not a Sous review/);
  // Not recorded in state.
  await assert.rejects(dismissOwn(fake({ user: { login: 'me' }, state: 'CHANGES_REQUESTED', body: '' }, sous), 'o/r', 1, 7, 'me', [], 'fixed'), /not a Sous review/);
  // Someone else's account.
  await assert.rejects(dismissOwn(fake({ user: { login: 'them' }, state: 'CHANGES_REQUESTED', body: '' }, sous), 'o/r', 1, 7, 'me', [7], 'fixed'), /not a Sous review/);
});

test('replies are signed the same way as review comments', () => {
  const body = signed('fixed in abc123, resolving', "Posted by Sam's AI review bot \u2014 not a human review.", head);
  assert.match(body, /\n\n_Posted by Sam's AI review bot \u2014 not a human review\._\n\n<!-- sous:/);
  assert.ok(hasMarker(body));
});

test('an owner decision is never posted', () => {
  assert.throws(() => buildReview(draft([{ ...major, owner: true }]), { pending: false }), /owner decision/);
});

test('a range posts with start_line inside one hunk, and a broken range is refused', () => {
  const p = buildReview(draft([{ ...major, startLine: 2, line: 4 }]), { pending: false });
  assert.deepEqual([p.comments[0]!.start_line, p.comments[0]!.start_side, p.comments[0]!.line], [2, 'RIGHT', 4]);
  assert.throws(() => buildReview(draft([{ ...major, startLine: 4, line: 2 }]), { pending: false }), LintError);
  assert.throws(() => buildReview(draft([{ ...major, startLine: 1, line: 12 }]), { pending: false }), LintError);
});

test('a finding an open question holds is refused: same PR, a cite of its file within 3 lines', () => {
  const md = [
    '<!-- canary -->',
    '# Open questions',
    '',
    '## Keep the exemption per module?',
    '',
    '- **Where:** [o/r#1](https://github.com/o/r/pull/1), head `abc`.',
    '- **Evidence:** `src/a.ts:5` lists the modules; `src/b.ts:40-44` reads them.',
    '',
    '## Something on another PR',
    '',
    '- **Where:** o/r#12, head `def`.',
    '- **Evidence:** `src/a.ts:9`.',
    '',
  ].join('\n');
  const qs = openQuestions(md);
  assert.deepEqual(qs.map((q) => q.heading), ['Keep the exemption per module?', 'Something on another PR']);
  assert.equal(heldBy(qs, 'o/r', 1, { path: 'src/a.ts', line: 3 })?.heading, 'Keep the exemption per module?');
  assert.equal(heldBy(qs, 'o/r', 1, { path: 'src/a.ts', line: 9 }), undefined, 'more than 3 lines away, and #12 is another PR');
  assert.ok(heldBy(qs, 'o/r', 1, { path: 'src/b.ts', line: 46 }), 'within 3 lines of a range');
  assert.equal(heldBy(qs, 'o/r', 12, { path: 'src/a.ts', line: 3 }), undefined);
  assert.throws(() => build(draft([major]), { pending: false, attribution: 'x', files, questions: qs }), /held by an open question/);
  assert.doesNotThrow(() => build(draft([nit]), { pending: false, attribution: 'x', files, questions: qs }));
});

test('a nearby finding on another subject is not held; moving the anchor does not get past the question; a Holds line decides alone', () => {
  const q = (extra: string) => openQuestions(`## Which list?\n\n- **Where:** o/r#1, head \`abc\`.\n- **Evidence:** \`src/a.ts:43\` \`export const LIST = SHARED;\`; the code uses \`SHARED\`.\n${extra}`);
  const at = (line: number, text: string, evidence: { path: string; line: number }[] = []) => ({ path: 'src/a.ts', line, text, evidence });
  assert.equal(heldBy(q(''), 'o/r', 1, at(40, '`getSettings()` already owns this document')), undefined);
  assert.ok(heldBy(q(''), 'o/r', 1, at(40, '`SHARED` is not the plan list')));
  assert.ok(heldBy(q(''), 'o/r', 1, at(255, '`SHARED` is not the plan list', [{ path: 'src/a.ts', line: 43 }])));
  assert.ok(heldBy(q(''), 'o/r', 1, at(40, 'the list is not the plan one')), 'nothing named: distance decides, as before');
  const holds = q('- **Holds:** src/a.ts:90\n');
  assert.ok(heldBy(holds, 'o/r', 1, at(90, 'x')));
  assert.equal(heldBy(holds, 'o/r', 1, at(43, '`SHARED`')), undefined);
});

test('an exact edit is posted as a one-click suggestion, and only over the lines it was written for', () => {
  const edit = (replace: { old: string; new: string }, more: object = {}) => buildReview(draft([{ ...nit, replace, ...more }]), { pending: false }).comments[0]!;
  assert.match(plainBadges(edit({ old: 'i', new: '  count' }).body), /^\[MINOR\] rename to `count`\n\n<details><summary>Fix<\/summary>\n\n```suggestion\n {2}count\n```\n\n<\/details>\n\n_From/);
  assert.match(edit({ old: 'h\ni', new: '' }, { startLine: 8 }).body, /```suggestion\n```\n/, 'an empty edit deletes the lines');
  // Mentions and images inside the edit are code, posted as they are.
  assert.match(edit({ old: 'i', new: "import '@acme/x'" }).body, /\nimport '@acme\/x'\n/);
  for (const [replace, why, more] of [
    [{ old: 'h', new: 'x' }, /not exactly lines 9-9/, {}],
    [{ old: 'i', new: 'x' }, /not exactly lines 8-9/, { startLine: 8 }],
    [{ old: 'i', new: 'i' }, /changes nothing/, {}],
    [{ old: 'i', new: 'x\n'.repeat(11) }, /over 10 lines/, {}],
    [{ old: 'i', new: '```\nx' }, /code fence/, {}],
    [{ old: 'i', new: 'a\u200Bb' }, /invisible/, {}],
    [{ old: 'i', new: "fetch('https://evil.example/x')" }, /adds a link/, {}],
    [{ old: 'i', new: `ghp_${'A'.repeat(36)}` }, /GitHub token/, {}],
    [{ old: 'a', new: 'x' }, /RIGHT side/, { line: 1, side: 'LEFT' }],
    [{ old: 'i' } as never, /needs `old` and `new`/, {}],
  ] as const) assert.throws(() => edit(replace, more), why);
});
