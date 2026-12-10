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
  // Main edits a line above the PR's hunk in a.ts: the hunk's line numbers shift, so the stages no longer stand.
  repo.commit('main', 'main shifts a.ts', { 'a.ts': 'added on main\na1\na2\na3\n' });
  const shifted = repo.mergeMain();
  assert.equal(repo.headcheck(clean, shifted).code, 4);
  const own = repo.commit('pr', 'own work', { 'b.ts': 'b1 changed\nb2\nb3\n' });
  const moved = repo.headcheck(shifted, own);
  assert.equal(moved.code, 4);
  assert.deepEqual(moved.json(), { moved: true, now: own });
  assert.ok(existsSync(join(c.home, 'cache', 'o', 'r', '.git')));
});
