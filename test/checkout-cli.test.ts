import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { cli } from './cli-harness.ts';

/**
 * An upstream repo for o/r with PR 1 on branch `pr`, and Sous's cached clone of it. `main` has a.ts,
 * b.ts, c.ts and x.md; the PR's first commit changes a.ts and line 3 of x.md.
 */
function prRepo(c: ReturnType<typeof cli>) {
  const up = join(c.home, 'upstream');
  mkdirSync(up);
  const git = (...a: string[]) => {
    const r = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: up, encoding: 'utf8' });
    return r.stdout.trim();
  };
  const write = (file: string, text: string) => writeFileSync(join(up, file), text);
  /** Writes `files` on `branch`, commits, and returns the sha; the PR ref follows the `pr` branch. */
  const commit = (branch: string, message: string, files: Record<string, string> = {}): string => {
    if (git('rev-parse', '--abbrev-ref', 'HEAD') !== branch) git('checkout', '-q', branch);
    for (const [file, text] of Object.entries(files)) write(file, text);
    git('add', '-A');
    git('commit', '-qm', message);
    git('update-ref', 'refs/pull/1/head', 'refs/heads/pr');
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'main');
  git('config', 'uploadpack.allowAnySHA1InWant', 'true');
  write('a.ts', 'a1\na2\na3\n');
  write('b.ts', 'b1\nb2\nb3\n');
  write('c.ts', 'c1\n');
  write('x.md', 'one\ntwo\nthree\nfour\nfive\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  git('branch', 'pr');
  git('checkout', '-q', 'pr');
  write('a.ts', 'a1\na2 changed\na3\n');
  write('x.md', 'one\ntwo\nbranch\nfour\nfive\n');
  const first = commit('pr', 'first');
  const clone = join(c.home, 'cache', 'o', 'r');
  mkdirSync(join(c.home, 'cache', 'o'), { recursive: true });
  spawnSync('git', ['clone', '-q', '--no-checkout', up, clone]);
  const pull = (sha: string, state = 'open') => ({ 'repos/o/r/pulls/1': { state, merged_at: null, base: { ref: 'main' }, head: { sha } } });
  return {
    commit,
    first,
    /** Merges main into the PR branch; on a conflict, x.md gets `resolved` and the merge is finished. */
    mergeMain(resolved?: string): string {
      git('checkout', '-q', 'pr');
      git('merge', '-q', '--no-edit', 'main');
      return commit('pr', 'merge main', resolved === undefined ? {} : { 'x.md': resolved });
    },
    /** Rewrites the PR branch as one commit on today's main, as a rebase and force push does. */
    rewrite(files: Record<string, string>): string {
      git('checkout', '-q', '-B', 'pr', 'main');
      return commit('pr', 'rewritten', files);
    },
    pull,
    checkout: (head: string, ...more: string[]) => c.run(['checkout', 'o', 'o/r', '1', head, 'main', ...more], pull(head)),
    headcheck: (head: string, now: string, state = 'open') => c.run(['headcheck', 'o', 'o/r', '1', head, 'lens'], pull(now, state)),
  };
}

test('checkout stops with exit 4 and a moved event when the PR was pushed since due, before any fetch', () => {
  const c = cli();
  const r = c.run(['checkout', 'o', 'o/r', '1', 'a'.repeat(40), 'main'], { 'repos/o/r/pulls/1': { state: 'open', merged_at: null, base: { ref: 'main' }, head: { sha: 'b'.repeat(40) } } });
  assert.equal(r.code, 4);
  assert.deepEqual(r.json(), { moved: true, now: 'b'.repeat(40) });
  assert.deepEqual(c.events().map((e) => [e.type, e.stage, e.pr]), [['moved', 'checkout', 'o/r#1']]);
  assert.ok(!r.calls.some((a) => a[0] === 'repo'), 'no clone was made');
});

test("checkout lists the PR's own files with counts, and an incremental one writes its own diff files and since-range counts", () => {
  const c = cli();
  const repo = prRepo(c);
  // Main moves on after the PR branched: c.ts is main's change, never the PR's.
  repo.commit('main', 'main moves', { 'c.ts': 'c1 on main\n' });
  const full = repo.checkout(repo.first);
  assert.equal(full.code, 0, full.err);
  assert.deepEqual(full.json().files, [{ path: 'a.ts', added: 1, deleted: 1 }, { path: 'x.md', added: 1, deleted: 1 }]);
  assert.equal(full.json().sinceNumstat, undefined);
  const second = repo.commit('pr', 'second', { 'b.ts': 'b1\nnew\nnew\nnew\nb3\n' });
  const inc = repo.checkout(second, '--since', repo.first);
  assert.equal(inc.code, 0, inc.err);
  const out = inc.json();
  assert.deepEqual(out.scope, { changed: ['b.ts'], unchanged: ['a.ts', 'x.md'] });
  assert.deepEqual(out.sinceNumstat, [{ file: 'b.ts', added: 3, deleted: 1 }]);
  assert.equal(basename(out.diffFile), `r-1-${second.slice(0, 12)}.since-${repo.first.slice(0, 12)}.diff`);
  assert.equal(basename(out.sinceDiffFile), `r-1-${second.slice(0, 12)}.since-${repo.first.slice(0, 12)}.increment.diff`);
  const sinceDiff = readFileSync(out.sinceDiffFile, 'utf8');
  assert.match(sinceDiff, /^diff --git a\/b\.ts b\/b\.ts/);
  assert.ok(!sinceDiff.includes('a.ts'));
  assert.equal(out.mergeOnly, undefined);
  // A reply-judge's full checkout of the same head leaves the review's scoped diff alone.
  const scoped = readFileSync(out.diffFile, 'utf8');
  const again = repo.checkout(second);
  assert.equal(basename(again.json().diffFile), `r-1-${second.slice(0, 12)}.diff`);
  assert.equal(readFileSync(out.diffFile, 'utf8'), scoped);
  assert.match(readFileSync(again.json().diffFile, 'utf8'), /a\.ts/);
});

test('a push that only merges the base is nothing new; its conflict resolution is the whole increment; a carried file joins the scope', () => {
  const c = cli();
  const repo = prRepo(c);
  repo.commit('main', 'main moves', { 'c.ts': 'c1 on main\n' });
  const clean = repo.mergeMain();
  const nothing = repo.checkout(clean, '--since', repo.first);
  assert.equal(nothing.code, 0, nothing.err);
  assert.equal(nothing.json().mergeOnly, true);
  assert.deepEqual(nothing.json().scope.changed, []);
  assert.deepEqual(JSON.parse(readFileSync(nothing.json().nothingNew, 'utf8')), { kept: [], dropped: [], nothingNew: { since: repo.first, head: clean } });
  // The last plan left a.ts past the cap, and gone.ts, which the PR no longer changes.
  writeFileSync(join(c.orgDir, 'unreviewed.json'), JSON.stringify({ 'o/r#1': { head: repo.first, files: ['a.ts', 'gone.ts'], prev: [] } }));
  const carried = repo.checkout(clean, '--since', repo.first);
  assert.deepEqual([carried.json().scope.changed, carried.json().scope.carried, carried.json().nothingNew], [['a.ts'], ['a.ts'], undefined]);
  writeFileSync(join(c.orgDir, 'unreviewed.json'), '{}');
  // Main and the branch both edited line 3 of x.md; the author resolves the conflict by hand.
  repo.commit('main', 'main edits the same line', { 'x.md': 'one\ntwo\nmain\nfour\nfive\n' });
  const resolved = repo.mergeMain('one\ntwo\nbranch and main\nfour\nfive\n');
  const conflict = repo.checkout(resolved, '--since', clean);
  assert.equal(conflict.code, 0, conflict.err);
  assert.equal(conflict.json().mergeOnly, true);
  assert.deepEqual(conflict.json().scope.changed, ['x.md']);
  assert.match(readFileSync(conflict.json().resolutionDiffFile, 'utf8'), /\+branch and main/);
  // One commit of the PR's own in the range: an ordinary increment.
  const own = repo.commit('pr', 'own work', { 'a.ts': 'a1\na2 changed again\na3\n' });
  const plain = repo.checkout(own, '--since', resolved);
  assert.equal(plain.json().mergeOnly, undefined);
  assert.deepEqual(plain.json().scope.changed, ['a.ts']);
});

test('headcheck carries on when only a merge of the base moved the head and the diff is the same line for line', () => {
  const c = cli();
  const repo = prRepo(c);
  assert.equal(repo.checkout(repo.first).code, 0);
  repo.commit('main', 'main moves', { 'c.ts': 'c1 on main\n' });
  const clean = repo.mergeMain();
  const baseOnly = repo.headcheck(repo.first.slice(0, 12), clean);
  assert.equal(baseOnly.code, 0, baseOnly.err);
  assert.deepEqual(baseOnly.json(), { moved: true, baseOnly: true, now: clean });
  assert.deepEqual([c.events().at(-1).type, c.events().at(-1).baseOnly], ['moved', true]);
  // Main edits a line above the PR's hunk in a.ts: the hunk's line numbers shift, so a.ts waits for the next review.
  repo.commit('main', 'main shifts a.ts', { 'a.ts': 'added on main\na1\na2\na3\n' });
  const shifted = repo.mergeMain();
  const shift = repo.headcheck(clean, shifted);
  assert.deepEqual([shift.code, shift.json()], [0, { moved: true, rewritten: false, touched: ['a.ts'], now: shifted }]);
  const own = repo.commit('pr', 'own work', { 'b.ts': 'b1 changed\nb2\nb3\n' });
  const moved = repo.headcheck(shifted, own);
  assert.deepEqual([moved.code, moved.json()], [0, { moved: true, rewritten: false, touched: ['b.ts'], now: own }]);
  const closed = repo.headcheck(own, own, 'closed');
  assert.deepEqual([closed.code, closed.json()], [4, { stop: 'closed' }], 'only a merged or closed PR stops a review');
  assert.ok(existsSync(join(c.home, 'cache', 'o', 'r', '.git')));
});

/** A draft with one finding on a.ts and one on x.md, both true at the reviewed head, and the routes a post needs. */
function moving(c: ReturnType<typeof cli>, repo: ReturnType<typeof prRepo>, now: string) {
  writeFileSync(join(c.home, 'config.json'), JSON.stringify({ orgs: ['o'], maxCommentsPerReview: 10, attribution: 'From the AI reviewer' }));
  writeFileSync(join(c.orgDir, 'state.json'), JSON.stringify({ prs: { 'o/r#1': { head: 'c'.repeat(40) } } }));
  const finding = (id: string, path: string, line: number, quote: string, body: string) => ({ id, severity: 'minor', path, line, quote, body, evidence: [{ path, line, quote }], counterEvidence: [{ path: 'c.ts', line: 1, quote: 'c1' }] });
  const draft = join(c.home, 'draft.json');
  writeFileSync(draft, JSON.stringify({ org: 'o', repo: 'o/r', number: 1, head: repo.first, findings: [finding('a-1', 'a.ts', 2, 'a2 changed', 'this drops the old value'), finding('x-1', 'x.md', 3, 'branch', 'this line names no owner')] }));
  const r = c.run(['post', draft], {
    user: { login: 'me' },
    ...repo.pull(now),
    'repos/o/r/pulls/1': { state: 'open', base: { ref: 'main' }, head: { sha: now }, user: { login: 'author' } },
    'repos/o/r/pulls/1/reviews': [],
    'repos/o/r/pulls/1/comments': [],
    'repos/o/r/pulls/1/files': [{ filename: 'a.ts', patch: '@@ -1,3 +1,3 @@\n a1\n-a2\n+a2 changed\n a3' }, { filename: 'x.md', patch: '@@ -1,5 +1,5 @@\n one\n two\n-three\n+branch\n four\n five' }],
    'repos/o/r/pulls/1/requested_reviewers': { users: [], teams: [] },
    'POST repos/o/r/pulls/1/reviews': { id: 9 },
    'repos/o/r/pulls/1/reviews/9/comments': [{ id: 90 }],
  });
  assert.equal(r.code, 0, r.err);
  const sent = JSON.parse(readFileSync(join(c.home, 'gh.log.sent'), 'utf8').trim().split('\n').at(-1)!);
  return { r, sent, state: JSON.parse(readFileSync(join(c.orgDir, 'state.json'), 'utf8')).prs['o/r#1'] };
}

test('post after a push: comments go on the head that was read, files the push changed wait, and the next review starts from that head', () => {
  const c = cli();
  const repo = prRepo(c);
  assert.equal(repo.checkout(repo.first).code, 0);
  const now = repo.commit('pr', 'fixes a.ts', { 'a.ts': 'a1\na2 fixed\na3\n' });
  const { r, sent, state } = moving(c, repo, now);
  assert.equal(sent.commit_id, repo.first);
  assert.deepEqual(sent.comments.map((x: { path: string; line: number }) => [x.path, x.line]), [['x.md', 3]]);
  assert.match(sent.body, new RegExp(`This review read ${repo.first.slice(0, 12)}\\. Commits pushed after it are reviewed next\\.`));
  assert.equal(r.json().leftForNext, 1);
  assert.deepEqual([state.head, state.patchId], [repo.first, undefined]);
  assert.deepEqual(c.events().filter((e) => e.type === 'moved').map((e) => e.leftForNext), [['a-1']]);
});

test('post after a force push: comments go on the new head, where GitHub takes them', () => {
  const c = cli();
  const repo = prRepo(c);
  assert.equal(repo.checkout(repo.first).code, 0);
  repo.commit('main', 'main moves', { 'c.ts': 'c1 on main\n' });
  const now = repo.rewrite({ 'a.ts': 'a1\na2 changed\na3\n', 'x.md': 'one\ntwo\nbranch\nfour\nfive\n' });
  const { sent, state } = moving(c, repo, now);
  assert.equal(sent.commit_id, now);
  assert.equal(sent.comments.length, 2, 'the rebase changed neither file');
  assert.equal(state.head, repo.first);
});

test("checkout leaves its whole output on disk, and says why a rewritten branch has no since diff", () => {
  const c = cli();
  const repo = prRepo(c);
  const full = repo.checkout(repo.first);
  assert.deepEqual(JSON.parse(readFileSync(full.json().checkoutFile, 'utf8')), full.json());
  const now = repo.rewrite({ 'b.ts': 'b1\nnew\nb3\n' });
  const out = repo.checkout(now, '--since', repo.first).json();
  assert.equal(out.sinceDiffFile, undefined);
  assert.match(out.sinceDiffSkipped, new RegExp(`^${repo.first.slice(0, 12)} is not an ancestor of ${now.slice(0, 12)}`));
});
