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
    const r = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: up, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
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
  writeFileSync(join(c.home, 'config.json'), JSON.stringify({ orgs: ['o'], attribution: 'From the AI reviewer' }));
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

test("after a merge of main, the increment holds only the author's work, and a conflicting file falls back to its own diff", () => {
  const c = cli();
  const repo = prRepo(c);
  // Main edits another part of a file the PR changes; the author merges it and adds one line.
  repo.commit('main', 'main grows x.md', { 'x.md': 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nmain 1\nmain 2\nmain 3\n' });
  repo.mergeMain('one\ntwo\nbranch\nfour\nfive\nsix\nseven\neight\nmain 1\nmain 2\nmain 3\n');
  const own = repo.commit('pr', 'own line', { 'a.ts': 'a1\na2 changed\na3\na4\n' });
  const out = repo.checkout(own, '--since', repo.first).json();
  assert.equal(out.baseMergedInRange, true);
  const inc = readFileSync(out.sinceDiffFile, 'utf8');
  assert.match(inc, /\+a4/);
  assert.ok(!inc.includes('main 1'), "main's lines are not the PR's");
  assert.deepEqual(out.sinceNumstat.find((r: { file: string }) => r.file === 'a.ts'), { file: 'a.ts', added: 1, deleted: 0 });
});

test('prepare checks out, plans and writes one context file with what each lens needs', () => {
  const c = cli();
  const repo = prRepo(c);
  repo.commit('main', 'rules', { 'AGENTS.md': '# Rules\n\n## Tests\n\nEvery fix has a test.\n' });
  repo.mergeMain();
  const head = repo.commit('pr', 'drop an export', { 'b.ts': 'b1\nb3\n', 'new.ts': 'export const added = 1;\nfunction helper() {}\n', '.mcp.json': '{}\n' });
  mkdirSync(join(c.orgDir, 'rules'));
  writeFileSync(join(c.orgDir, 'rules', 'seed.md'), '- [scope: a.ts] Name the failing input. (count: 2) (evidence: a long trail)\n');
  writeFileSync(join(c.orgDir, 'questions.md'), '# Open questions\n\n## Is the rule right?\n\n- **Where:** o/r#9\n- **Evidence:** rules/seed.md:1\n- **Until then:** Sous posts nothing about it.\n');
  const bot = { login: 'bot[bot]', type: 'Bot' };
  const routes = {
    ...repo.pull(head),
    'repos/o/r/pulls/1': { state: 'open', merged_at: null, number: 1, title: 'Drop it', body: 'Why.', labels: [], user: { login: 'author' }, base: { ref: 'main' }, head: { sha: head, ref: 'pr', repo: { default_branch: 'main' } } },
    'repos/o/r/pulls/1/files': [{ filename: 'a.ts', additions: 1, deletions: 1, patch: '@@ -1 +1 @@\n-a\n+b' }, { filename: 'b.ts', additions: 0, deletions: 1, patch: '@@ -1 +1 @@\n-a\n+b' }, { filename: 'new.ts', status: 'added', additions: 2, deletions: 0, patch: '@@ -0,0 +1 @@\n+b' }, { filename: 'x.md', additions: 1, deletions: 1, patch: '@@ -1 +1 @@\n-a\n+b' }, { filename: '.mcp.json', status: 'added', additions: 1, deletions: 0, patch: '@@ -0,0 +1 @@\n+{}' }],
    'repos/o/r/pulls/1/comments': [{ id: 5, user: bot, path: 'a.ts', line: 2, body: '<img src="x"> **This drops the old value silently**\n\nBecause of reasons.' }],
    'repos/o/r/pulls/1/reviews': [{ id: 8, user: { login: 'me' }, state: 'COMMENTED', body: 'how was this tested?\n\n_From me_\n\n<!-- sous:abc123 -->' }],
    'repos/o/r/pulls/1/requested_reviewers': { users: [], teams: [] },
    'repos/o/r/issues/1/comments': [{ id: 6, user: bot, body: 'Next included review available in 9 minutes.' }],
    [`repos/o/r/commits/${head}/check-runs`]: { check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }, { name: 'e2e', status: 'in_progress', conclusion: null }, { id: 77, name: 'unit', status: 'completed', conclusion: 'failure', app: { slug: 'github-actions' } }] },
    'repos/o/r/actions/jobs/77/logs': 'expected 1, got 2',
    'repos/o/r/pulls': [{ number: 1, user: null, head: { ref: 'pr', sha: head }, base: { ref: 'main' } }, { number: 2, user: null, head: { ref: 'next', sha: 'f'.repeat(40) }, base: { ref: 'pr' } }, { number: 3, user: null, head: { ref: 'last', sha: 'e'.repeat(40) }, base: { ref: 'next' } }],
    'repos/o/r': { private: true },
    graphql: { data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } },
    user: { login: 'me' },
  };
  const r = c.run(['prepare', 'o', 'o/r', '1', head, 'main'], routes);
  assert.equal(r.code, 0, r.err);
  const out = r.json();
  assert.deepEqual([out.filesRead, out.filesTotal, out.draftStem.endsWith(`r-1-${head.slice(0, 12)}`)], [5, 5, true]);
  assert.deepEqual([out.light, out.lenses, out.fullLenses.includes('correctness')], [true, ['light'], true]);
  assert.ok(existsSync(out.prText) && existsSync(out.diffFile));
  const text = readFileSync(out.contextFile, 'utf8');
  const has = (...parts: string[]) => { for (const p of parts) assert.ok(text.includes(p), `missing: ${p}\n${text}`); };
  has(`Checkout (read every file here): ${out.tree}`, 'b.ts (+0/-1)', 'new.ts (+2/-0; new, 3 lines); declares `added`, `helper`');
  has('PRs stacked on this one: #2 (next,', '[5] bot[bot] on a.ts:2 (open): This drops the old value silently', '[6] bot[bot]: review limit notice; the run handles it');
  has('The whole stack above this one: #2, #3. Its top: #3 at eeee', '[8] Sous, in a review body, with no thread: how was this tested?', 'Left out of the checkout on purpose (AI config): .mcp.json. Read one with');
  has('- in_progress: e2e', '- success: ci', '- failure: unit', `unit: ${out.draftStem}.ci-77.pr-text.md`, 'Screenshots in the description', 'AGENTS.md (the whole repo), copy at', '  - 3: Tests');
  has('rules/seed.md:1 (lead): [scope: a.ts] Name the failing input.', 'held: "Is the rule right?". Sous posts nothing about it.');
  assert.ok(!text.includes('a long trail') && !text.includes('Because of reasons'), 'no evidence trail, and never the argument');
  // The next push: what the last verifier dropped is told, from wherever its file was moved.
  const stale = join(c.orgDir, 'drafts', 'stale-1');
  mkdirSync(stale, { recursive: true });
  writeFileSync(join(stale, `r-1-${repo.first.slice(0, 12)}.verified.json`), JSON.stringify({ kept: [], dropped: [{ id: 'x-1', claim: 'the export is still used', why: 'no caller is left' }] }));
  const next = c.run(['prepare', 'o', 'o/r', '1', head, 'main', '--since', repo.first], routes);
  assert.equal(next.code, 0, next.err);
  const again = readFileSync(next.json().contextFile, 'utf8');
  assert.match(again, /the export is still used Dropped: no caller is left/);
  assert.match(text, /never posted\. Raise one again only[^\n]*\nnone\n/);
  // Between two panels: one reader now, and once its head is recorded the push stays owed to the next panel.
  const reader = c.run(['prepare', 'o', 'o/r', '1', head, 'main', '--since', repo.first, '--one-reader'], routes);
  assert.equal(reader.code, 0, reader.err);
  assert.deepEqual([reader.json().oneReader, reader.json().lenses], [true, ['light']]);
  assert.match(readFileSync(reader.json().contextFile, 'utf8'), /One reader: the full panel reads this push again/);
  writeFileSync(`${reader.json().draftStem}.lens-light.json`, JSON.stringify({ lens: 'light', candidates: [], checked: ['b.ts', 'lib/caller.ts'] }));
  const verified = `${reader.json().draftStem}.verified.json`;
  writeFileSync(verified, JSON.stringify({ kept: [], dropped: [{ claim: 'the helper is dead', why: 'new.ts calls it' }] }));
  const pr = () => JSON.parse(readFileSync(join(c.orgDir, 'state.json'), 'utf8')).prs['o/r#1'];
  const mark = () => c.run(['mark', 'o', 'o/r', '1', head, '--verified', verified], routes);
  assert.equal(mark().code, 0);
  assert.deepEqual([pr().owed, pr().panelAt], [{ since: repo.first }, undefined]);
  // The panel's turn: it hears what every review since the last panel dropped and opened, and settles what was owed.
  const panel = c.run(['prepare', 'o', 'o/r', '1', head, 'main', '--since', repo.first], routes);
  const told = readFileSync(panel.json().contextFile, 'utf8');
  assert.match(told, /the helper is dead Dropped: new\.ts calls it/);
  assert.match(told, /the export is still used/);
  assert.match(told, /changed since, read them again: b\.ts\n- not changed by this push: lib\/caller\.ts/);
  writeFileSync(verified, JSON.stringify({ kept: [], dropped: [] }));
  assert.equal(mark().code, 0);
  assert.equal(pr().owed, undefined);
});

test('prepare passes on a merged PR and an empty increment, and never plans or gathers for them', () => {
  const c = cli();
  const repo = prRepo(c);
  const closed = c.run(['prepare', 'o', 'o/r', '1', repo.first, 'main'], repo.pull(repo.first, 'closed'));
  assert.deepEqual([closed.code, closed.json()], [3, { stop: 'closed', at: null }]);
  repo.commit('main', 'main moves', { 'c.ts': 'c1 on main\n' });
  const merged = repo.mergeMain();
  const nothing = c.run(['prepare', 'o', 'o/r', '1', merged, 'main', '--since', repo.first], repo.pull(merged));
  assert.equal(nothing.code, 0, nothing.err);
  assert.ok(existsSync(nothing.json().nothingNew));
  assert.ok(!nothing.calls.some((a) => a.some((x) => x.includes('/check-runs'))));
});

test('LFS files stay pointers: no filter runs on a checkout, whatever the global git config asks', () => {
  const c = cli();
  const repo = prRepo(c);
  const pointer = 'version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 3\n';
  const head = repo.commit('pr', 'lfs', { 'a.bin': pointer, '.gitattributes': '*.bin filter=lfs\n' });
  const ran = join(c.home, 'filter-ran');
  const config = join(c.home, 'gitconfig');
  writeFileSync(config, `[filter "lfs"]\n\tsmudge = touch ${ran}\n\tprocess = touch ${ran}\n\trequired = true\n`);
  const r = c.run(['checkout', 'o', 'o/r', '1', head, 'main'], repo.pull(head), { GIT_CONFIG_GLOBAL: config });
  assert.equal(r.code, 0, r.err);
  assert.equal(readFileSync(join(r.json().tree, 'a.bin'), 'utf8'), pointer);
  assert.ok(!existsSync(ran));
});

test('a replay checks out the base as it was at the cutoff, or at a benchmark\'s commit, and it survives a prune', () => {
  const c = cli();
  const p = prRepo(c);
  const clone = join(c.home, 'cache', 'o', 'r');
  const git = (...a: string[]) => spawnSync('git', a, { cwd: clone, encoding: 'utf8' }).stdout.trim();
  const then = git('rev-parse', 'origin/main');
  const before = new Date(Date.now() + 60_000).toISOString();
  process.env.GIT_COMMITTER_DATE = new Date(Date.now() + 120_000).toISOString();
  p.commit('main', 'a rule written after the review', { 'AGENTS.md': 'the answer\n' });
  delete process.env.GIT_COMMITTER_DATE;
  const replay = (base: string, ...more: string[]) => c.run(['checkout', 'o', 'o/r', '1', p.first, base, '--replay', ...more], {});
  const old = replay('main', '--before', before);
  assert.equal(old.code, 0, old.err);
  assert.equal(git('rev-parse', old.json().baseRef), then);
  assert.deepEqual(old.json().baseConventions, []);
  assert.deepEqual(old.json().files.map((f: { path: string }) => f.path), ['a.ts', 'x.md']);
  git('fetch', '-q', '--prune', 'origin');
  assert.equal(git('rev-parse', old.json().baseRef), then);
  assert.equal(git('rev-parse', replay(then).json().baseRef), then);
  assert.deepEqual(replay('main').json().baseConventions, ['AGENTS.md'], 'with no cutoff, the base of today');
});

test('a replay\'s context holds none of what came after the cutoff, and a live review names the knowledge base file', () => {
  const c = cli();
  const p = prRepo(c);
  writeFileSync(join(c.orgDir, 'profile.json'), JSON.stringify({ org: 'o', ghAccount: 'me', postingMode: 'post', knowledgeGraph: { mcp: 'kb' } }));
  mkdirSync(join(c.orgDir, 'rules'));
  writeFileSync(join(c.orgDir, 'rules', 'seed.md'), '- [scope: a.ts] LEAK-memory (source: r#1 comment)\n- [scope: a.ts] KEPT-rule (source: r#2 comment)\n');
  const before = '2026-01-02T00:00:00Z';
  const early = '2026-01-01T00:00:00Z';
  const late = '2026-01-03T00:00:00Z';
  const bot = { login: 'bot[bot]' };
  const routes = {
    'repos/o/r/pulls/1': { number: 1, title: 'LEAK-title', body: 'LEAK-body', state: 'open', merged_at: null, user: { login: 'dev' }, labels: [], base: { ref: 'main' }, head: { ref: 'pr', sha: p.first, repo: { default_branch: 'main' } } },
    'repos/o/r/pulls/1/files': [{ filename: 'a.ts', additions: 1, deletions: 1, patch: '@@ -1 +1 @@\n-a\n+b' }],
    'repos/o/r/pulls/1/comments': [
      { id: 5, user: bot, path: 'a.ts', line: 2, body: 'KEPT-comment said early enough', created_at: early, updated_at: early },
      { id: 6, user: bot, path: 'a.ts', line: 2, body: 'LEAK-edited later', created_at: early, updated_at: late },
      { id: 7, user: { login: 'me' }, path: 'a.ts', line: 2, body: 'LEAK-answer', created_at: early, updated_at: early },
    ],
    'repos/o/r/pulls/1/reviews': [],
    'repos/o/r/issues/1/comments': [],
    'repos/o/r/issues/1/events': [{ event: 'renamed', created_at: late, rename: { from: 'KEPT-title' } }],
    [`repos/o/r/commits/${p.first}/check-runs`]: { check_runs: [] },
    'repos/o/r/pulls': [],
    'repos/o/r': { private: true },
    graphql: { data: { repository: { pullRequest: { userContentEdits: { nodes: [{ editedAt: late, diff: 'LEAK-body' }, { editedAt: early, diff: 'KEPT-body' }] }, reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ id: 'T', isResolved: true, isOutdated: false, comments: { nodes: [{ databaseId: 5 }] } }] } } } } },
    user: { login: 'me' },
  };
  const r = c.run(['prepare', 'o', 'o/r', '1', p.first, 'main', '--replay', '--before', before, '--exclude', 'me'], routes);
  assert.equal(r.code, 0, r.err);
  const seen = readFileSync(r.json().contextFile, 'utf8') + readFileSync(r.json().prText, 'utf8');
  assert.deepEqual([...new Set(seen.match(/LEAK-\w+/g))], []);
  assert.deepEqual([...new Set(seen.match(/KEPT-\w+/g))].sort(), ['KEPT-body', 'KEPT-comment', 'KEPT-rule', 'KEPT-title']);
  assert.match(seen, /\[5\] bot\[bot\] on a\.ts:2 \(open\)/, 'resolved later says the point was right');
  assert.match(seen, /- Base: main\./);
  assert.equal(r.json().graph, undefined, 'the knowledge base knows what came later');
  const live = c.run(['prepare', 'o', 'o/r', '1', p.first, 'main'], routes);
  assert.equal(live.code, 0, live.err);
  assert.deepEqual([live.json().graph.mcp, live.json().graph.repo, live.json().graph.paths], ['kb', 'r', ['a.ts']]);
  assert.ok(readFileSync(live.json().contextFile, 'utf8').includes(live.json().graph.file));
});
