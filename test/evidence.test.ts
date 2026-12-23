import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyCorrections, completePath, decidedTwice, diffLines, isDuplicate, locate, missingDecisions, verifyEvidence } from '../src/evidence.ts';
import type { Finding } from '../src/voice-lint.ts';

const patch = '@@ -1,4 +1,4 @@\n a\n-if (!tenant) throw\n+run()\n c\n d';

test('diff lines per side: removed lines are LEFT anchors', () => {
  const d = diffLines(patch);
  assert.deepEqual([...d.RIGHT], [1, 2, 3, 4]);
  assert.deepEqual([...d.LEFT], [1, 2, 3, 4]);
  assert.ok(diffLines('@@ -10,2 +10,1 @@\n-gone\n kept').LEFT.has(10) && !diffLines('@@ -10,2 +10,1 @@\n-gone\n kept').RIGHT.has(11));
});

test('a quote moves to the one line within 3 that holds it; a tie or a miss fails', () => {
  const lines = ['a', 'b', 'x = 1', 'c', 'd', 'e', 'f', 'x = 1'];
  assert.equal(locate(lines, 3, 'x = 1'), 3);
  assert.equal(locate(lines, 4, 'x = 1'), 3);
  assert.equal(locate(lines, 5, 'x = 1'), null, 'lines 3 and 8 are both within 3: a tie');
  assert.equal(locate(lines, 1, 'zzz'), null);
  assert.equal(locate(['y', 'y', 'q', 'y'], 3, 'y'), null);
});

test('shortened paths complete only when one file matches', () => {
  assert.equal(completePath('a.ts', ['src/a.ts', 'src/b.ts']), 'src/a.ts');
  assert.equal(completePath('a.ts', ['src/a.ts', 'lib/a.ts']), null);
});

const files = { 'src/a.ts': ['a', 'run()', 'c', 'd'], 'src/g.ts': ['export function guard() {}'] };
const ctx = {
  files: [{ filename: 'src/a.ts', patch }],
  tree: Object.keys(files),
  read: (side: 'RIGHT' | 'LEFT', path: string) => (side === 'LEFT' ? ['a', 'if (!tenant) throw', 'c', 'd'] : (files as Record<string, string[]>)[path] ?? null),
};
const base: Finding = { severity: 'major', path: 'a.ts', line: 4, body: 'x', quote: 'run()', evidence: [{ path: 'src/a.ts', line: 2, quote: 'run()' }], counterEvidence: [{ path: 'g.ts', line: 1, quote: 'guard()' }] };

test('evidence is checked against real files; paths complete and lines move', () => {
  const r = verifyEvidence([base], ctx);
  assert.deepEqual(r.problems, []);
  assert.equal(r.findings[0]!.path, 'src/a.ts');
  assert.equal(r.findings[0]!.line, 2);
  assert.equal(r.findings[0]!.counterEvidence![0]!.path, 'src/g.ts');
});

test('missing counter-evidence, a wrong quote and a LEFT anchor on a removed line', () => {
  const r = verifyEvidence([{ ...base, counterEvidence: [] }, { ...base, quote: 'nope' }], ctx);
  assert.ok(r.problems.some((p) => p.index === 0 && /counter-evidence/.test(p.problem)));
  assert.ok(r.problems.some((p) => p.index === 1 && /quote not found/.test(p.problem)));
  const left = verifyEvidence([{ ...base, side: 'LEFT', line: 2, quote: 'if (!tenant)' }], ctx);
  assert.deepEqual(left.problems, []);
});

test("a deleted file's lines are LEFT anchors, and evidence on removed code with no side is found at the base", () => {
  assert.deepEqual([...diffLines('@@ -1,3 +0,0 @@\n-a\n-b\n-c').LEFT], [1, 2, 3]);
  assert.deepEqual([...diffLines('@@ -1,3 +0,0 @@\n-a\n-b\n-c').RIGHT], []);
  assert.deepEqual([...diffLines('@@ -0,0 +1,2 @@\n+a\n+b').RIGHT], [1, 2]);
  const del = {
    files: [{ filename: 'test/old.test.ts', patch: '@@ -1,3 +0,0 @@\n-a\n-it(x)\n-c' }, { filename: 'src/a.ts', patch }],
    tree: ['src/a.ts', 'src/g.ts'],
    read: (side: 'RIGHT' | 'LEFT', path: string) => (path === 'test/old.test.ts' ? (side === 'LEFT' ? ['a', 'it(x)', 'c'] : null) : ctx.read(side, path)),
  };
  const r = verifyEvidence([{ ...base, path: 'old.test.ts', side: 'LEFT', line: 2, quote: 'it(x)', evidence: [{ path: 'old.test.ts', line: 2, quote: 'it(x)' }] }], del);
  assert.deepEqual(r.problems, []);
  assert.equal(r.findings[0]!.evidence![0]!.side, 'LEFT');
  const notInDiff = verifyEvidence([{ ...base, evidence: [{ path: 'src/a.ts', line: 2, quote: 'never anywhere' }] }], del);
  assert.equal(notInDiff.problems.length, 1);
  // A claim that the head still has a line the PR removed fails; it is never relabelled LEFT.
  const removed = verifyEvidence([{ ...base, evidence: [{ path: 'src/a.ts', line: 2, quote: 'if (!tenant) throw' }] }], del);
  assert.equal(removed.problems.length, 1);
});

test('a repair changes only line, side, path or quote', () => {
  const [f] = applyCorrections([base], [{ index: 0, target: 'anchor', field: 'line', value: 2 }, { index: 0, target: 'anchor', field: 'body' as 'line', value: 'rewritten' }, { index: 0, target: 'evidence', item: 0, field: 'quote', value: 'a' }]);
  assert.equal(f!.line, 2);
  assert.equal(f!.body, 'x');
  assert.equal(f!.evidence![0]!.quote, 'a');
});

test('a repair aimed at a missing finding or item fails loudly instead of doing nothing', () => {
  assert.throws(() => applyCorrections([{ ...base, counterEvidence: [] }], [{ index: 0, target: 'counterEvidence', item: 0, field: 'quote', value: 'q' }]), /can't add one/);
  assert.throws(() => applyCorrections([base], [{ index: 3, target: 'anchor', field: 'line', value: 2 }]), /no such finding/);
});

test('the same point already posted is a duplicate; a different point on the same line is not', () => {
  const e = { path: 'src/a.ts', line: 10, body: 'this throws on an empty list. more' };
  assert.ok(isDuplicate({ path: 'src/a.ts', line: 12, body: 'this throws on an empty list' }, e));
  assert.ok(!isDuplicate({ path: 'src/a.ts', line: 10, body: 'the tenant check is missing here' }, e));
  assert.ok(!isDuplicate({ path: 'src/a.ts', line: 20, body: 'this throws on an empty list' }, e));
});

test('every candidate id needs exactly one verifier decision', () => {
  assert.deepEqual(missingDecisions(['c-1', 'c-2', 'c-3'], { kept: [{ id: 'c-1', merged: ['c-2'] }], dropped: [{ id: 'c-3' }] }), []);
  assert.deepEqual(missingDecisions(['c-1', 'c-2'], { kept: [{ id: 'c-1' }], dropped: [{ id: 'c-1' }] }), ['c-1', 'c-2']);
});

test('an id merged and also dropped is decided twice; an undecided one is only missing', () => {
  const v = { kept: [{ id: 'a', merged: ['b'] }], dropped: [{ id: 'b' }] };
  assert.deepEqual(decidedTwice(['a', 'b', 'c'], v), ['b']);
  assert.deepEqual(missingDecisions(['a', 'b', 'c'], v), ['b', 'c']);
});

test("a range's quote may be its first line, and a one-line range is a plain comment", () => {
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
  lines[9] = 'process.on("SIGTERM", stop);';
  const rctx = { files: [{ filename: 'src/m.ts', patch: '@@ -1,30 +1,30 @@\n' + lines.map((l) => ` ${l}`).join('\n') }], tree: ['src/m.ts'], read: () => lines };
  const counterEvidence = [{ path: 'src/m.ts', line: 1, quote: 'line 1' }];
  const range: Finding = { severity: 'minor', path: 'src/m.ts', startLine: 10, line: 25, body: 'x', quote: 'process.on("SIGTERM"', counterEvidence };
  const r = verifyEvidence([range], rctx);
  assert.deepEqual(r.problems, []);
  assert.equal(r.findings[0]!.line, 25);
  assert.equal(r.findings[0]!.startLine, 10);
  const one = verifyEvidence([{ ...range, startLine: 10, line: 10 }], rctx);
  assert.deepEqual(one.problems, []);
  assert.ok(!('startLine' in one.findings[0]!));
  assert.equal(verifyEvidence([{ ...range, quote: 'nowhere at all' }], rctx).problems.length, 1);
});

test('evidence cited far from its line moves to the one line of the file that holds the quote; an anchor never does', () => {
  const lines = Array.from({ length: 130 }, (_, i) => (i + 1 === 95 ? 'x()' : `line ${i + 1}`));
  const twice = lines.map((l, i) => (i + 1 === 120 ? 'x()' : l));
  const far = (body: string[]) => ({ files: [{ filename: 'a.mjs', patch: '@@ -1,2 +1,2 @@\n line 1\n line 2' }], tree: ['a.mjs'], read: () => body });
  const f: Finding = { severity: 'minor', path: 'a.mjs', line: 1, body: 'x', quote: 'line 1', evidence: [], counterEvidence: [{ path: 'a.mjs', line: 62, quote: 'x()' }] };
  const moved = verifyEvidence([f], far(lines));
  assert.deepEqual(moved.problems, []);
  assert.equal(moved.findings[0]!.counterEvidence![0]!.line, 95);
  assert.match(verifyEvidence([f], far(twice)).problems[0]!.problem, /quote not found/);
  const anchor = verifyEvidence([{ ...f, line: 62, quote: 'x()', counterEvidence: [{ path: 'a.mjs', line: 1, quote: 'line 1' }] }], far(lines));
  assert.ok(anchor.problems.some((p) => /^anchor a\.mjs:62: quote not found/.test(p.problem)));
});

test('a finding that cites a doc section its evidence line is not under is refused; the right section and a parent section stand', () => {
  const doc = ['#### 3.3 A', 'text', '', '', '#### 3.11 B', '', 'the rule'];
  const md = { files: [{ filename: 'src/a.ts', patch }], tree: ['src/a.ts', 'src/g.ts', 'docs/spec.md'], read: (side: 'RIGHT' | 'LEFT', path: string) => (path === 'docs/spec.md' ? doc : ctx.read(side, path)) };
  const cite = (body: string): Finding => ({ ...base, body, evidence: [{ path: 'docs/spec.md', line: 7, quote: 'the rule' }] });
  assert.deepEqual(verifyEvidence([cite('This breaks §3.3 of the spec.')], md).problems, [{ index: 0, problem: 'docs/spec.md:7 is under §3.11, but the finding cites §3.3' }]);
  assert.deepEqual(verifyEvidence([cite('This breaks §3.11 of the spec.')], md).problems, []);
  assert.deepEqual(verifyEvidence([cite('This breaks § 3 of the spec.')], md).problems, []);
  assert.deepEqual(verifyEvidence([cite('This breaks the spec.')], md).problems, []);
});

test('an anchor in a file GitHub serves no patch for says so; a line outside a real patch keeps its message', () => {
  const big = { ...ctx, files: [...ctx.files, { filename: 'src/g.ts' }] };
  const r = verifyEvidence([{ ...base, path: 'src/g.ts', line: 1, quote: 'guard()' }, { ...base, line: 2, quote: 'run()', path: 'src/a.ts', side: 'RIGHT' }], big);
  assert.match(r.problems[0]!.problem, /^src\/g\.ts:1: GitHub serves no patch for this file/);
  assert.equal(r.problems.length, 1);
  const outside = verifyEvidence([{ ...base, line: 2 }], { ...ctx, files: [{ filename: 'src/a.ts', patch: '@@ -40,1 +40,1 @@\n-x\n+y' }] });
  assert.match(outside.problems[0]!.problem, /not a added or kept line of the diff/);
});

test('a path:line the verifier names in its note but no quote shows is listed', async () => {
  const { unshownCites, diffFileLines } = await import('../src/evidence.ts');
  const kept = { path: 'src/a.ts', line: 4, verified: 'Read src/routes/user.routes.ts:12 and a.ts:5; the guard at src/g.ts:1 does not cover it.', evidence: [{ path: 'src/a.ts', line: 2 }], counterEvidence: [{ path: 'src/g.ts', line: 1 }] };
  assert.deepEqual(unshownCites(kept), ['src/routes/user.routes.ts:12']);
  assert.deepEqual(unshownCites({ verified: 'nothing cited' }), []);
  const d = diffFileLines('diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,1 +1,2 @@\n a\n+b\ndiff --git a/old.ts b/old.ts\n--- a/old.ts\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-gone\n');
  assert.deepEqual([[...d.get('a.ts')!.RIGHT], [...d.get('old.ts')!.LEFT], [...d.get('old.ts')!.RIGHT]], [[1, 2], [1], []]);
});

test('a blank line is cited by an empty quote at its exact line, and a section a quoted line names is repeated, not cited', async () => {
  const { locate, unshownCites } = await import('../src/evidence.ts');
  assert.deepEqual([locate(['a', '', 'b'], 2, ''), locate(['a', 'x', 'b'], 2, ''), locate(['a', '', 'b'], 1, '')], [2, null, null]);
  const doc = ['#### 7 A', '', 'Rules: docs/plan.md §6.1.'];
  const md = { files: [{ filename: 'src/a.ts', patch }], tree: ['src/a.ts', 'src/g.ts', 'docs/guide.md'], read: (side: 'RIGHT' | 'LEFT', path: string) => (path === 'docs/guide.md' ? doc : ctx.read(side, path)) };
  const f: Finding = { ...base, body: "the plan's §6.1 does not list these", evidence: [{ path: 'docs/guide.md', line: 3, quote: 'Rules: docs/plan.md §6.1.' }] };
  assert.deepEqual(verifyEvidence([f], md).problems, []);
  assert.equal(verifyEvidence([{ ...f, body: 'This breaks §3.3' }], md).problems.length, 1);
  assert.deepEqual(unshownCites({ verified: 'rules/seed.md:120 asks for it, rules/seed.md:200 does not', memory: ['rules/seed.md:120'] }), ['rules/seed.md:200']);
});
