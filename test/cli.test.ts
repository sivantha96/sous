import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { patchId, pushScope } from '../src/due.ts';
import { emptyPr } from '../src/state.ts';
import { cli } from './cli-harness.ts';

const withPr = (c: ReturnType<typeof cli>, pr = emptyPr('a'.repeat(40))) => writeFileSync(join(c.orgDir, 'state.json'), JSON.stringify({ prs: { 'o/r#1': pr } }));

test('candidates lists one line per candidate and names an empty lens; decisions refuses two files with one lens name', () => {
  const c = cli();
  const a = join(c.home, 'a.json');
  const b = join(c.home, 'b.json');
  const v = join(c.home, 'v.json');
  writeFileSync(a, JSON.stringify({ lens: 'breaker', candidates: [{ id: 'breaker-1', severity: 'major', path: 'x.ts', line: 3, claim: 'Throws on empty input. More.' }] }));
  writeFileSync(b, JSON.stringify({ lens: 'breaker', candidates: [] }));
  writeFileSync(v, JSON.stringify({ kept: [], dropped: [{ id: 'breaker-1' }] }));
  assert.deepEqual(c.run(['candidates', a, b]).out.trim().split('\n'), ['breaker breaker-1 major x.ts:3 Throws on empty input.', 'breaker: none']);
  const r = c.run(['decisions', v, a, b]);
  assert.equal(r.code, 1);
  assert.deepEqual(r.json().duplicateLens, ['breaker']);
});

test('decisions names a lens file that is not valid JSON, and ids decided twice', () => {
  const c = cli();
  const good = join(c.home, 'good.json');
  const bad = join(c.home, 'bad.json');
  const verified = join(c.home, 'verified.json');
  writeFileSync(good, JSON.stringify({ candidates: [{ id: 'a' }, { id: 'b' }] }));
  writeFileSync(bad, '{"candidates": [{"id": "c", "evidence": "says "hi""}]}');
  writeFileSync(verified, JSON.stringify({ kept: [{ id: 'a', merged: ['b'], counterEvidence: [{}] }], dropped: [{ id: 'b' }] }));
  const r = c.run(['decisions', verified, good, bad]);
  assert.equal(r.code, 1);
  assert.deepEqual(r.json().invalidJson, [bad]);
  assert.deepEqual(r.json().decidedTwice, ['b']);
  assert.deepEqual(r.json().missing, ['b']);
});

test('decisions lists kept evidence that cites a file outside the repo, such as the context file', () => {
  const c = cli();
  const lens = join(c.home, 'lens.json');
  const verified = join(c.home, 'verified.json');
  writeFileSync(lens, JSON.stringify({ candidates: [{ id: 'a' }] }));
  writeFileSync(verified, JSON.stringify({ kept: [{ id: 'a', evidence: [{ path: '/x/.sous/orgs/o/drafts/r-1-abc.context.md' }], counterEvidence: [{ path: 'src/a.ts' }] }], dropped: [] }));
  const r = c.run(['decisions', verified, lens]);
  assert.equal(r.code, 1);
  assert.deepEqual(r.json().outsideRepo, ['a /x/.sous/orgs/o/drafts/r-1-abc.context.md']);
  assert.deepEqual(r.json().missing, ['a']);
});

test('memory commit commits the folder unsigned even when signing is on, and makes no empty commit', () => {
  const c = cli();
  const git = (...a: string[]) => spawnSync('git', a, { cwd: c.orgDir, encoding: 'utf8' });
  git('init', '-q');
  git('config', 'commit.gpgsign', 'true');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  writeFileSync(join(c.orgDir, 'rules.md'), '- a rule\n');
  assert.equal(c.run(['memory', 'commit', 'o', 'learned x']).code, 0);
  assert.equal(git('log', '--format=%s').stdout.trim(), 'learned x');
  assert.equal(c.run(['memory', 'commit', 'o', 'nothing']).code, 0);
  assert.equal(git('rev-list', '--count', 'HEAD').stdout.trim(), '1');
});

test("plan moves an earlier review's drafts of the same PR aside, and leaves other PRs and folders alone", () => {
  const c = cli();
  const drafts = join(c.orgDir, 'drafts');
  mkdirSync(join(drafts, 'r-1-links'), { recursive: true });
  for (const f of ['r-1-abcdef123456.verified.json', 'r-1-abcdef123456.lens-correctness.json', 'r-1-abcdef123456.diff', 'r-10-abcdef123456.json']) writeFileSync(join(drafts, f), '{}');
  const r = c.run(['plan', 'o', 'o/r', '1'], { 'repos/o/r/pulls/1': { body: '', base: { ref: 'main' }, head: { repo: { default_branch: 'main' } } }, 'repos/o/r/pulls/1/files': [] });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().staleDraftsMoved, 2);
  assert.deepEqual(readdirSync(drafts).filter((f) => !f.startsWith('stale-')).sort(), ['r-1-abcdef123456.diff', 'r-1-links', 'r-10-abcdef123456.json']);
});

test('prtext --json lists reviews with empty bodies and replies with their thread, hidden text removed', () => {
  const c = cli();
  const r = c.run(['prtext', 'o', 'o/r', '1', '--json'], {
    'repos/o/r/pulls/1': { title: 't', body: '', labels: [] },
    'repos/o/r/issues/1/comments': [],
    'repos/o/r/pulls/1/reviews': [{ id: 3, user: { login: 'me' }, state: 'DISMISSED', body: '' }],
    'repos/o/r/pulls/1/comments': [{ id: 5, in_reply_to_id: 4, user: { login: 'a' }, body: 'fi​xed', path: 'a.ts', line: 1 }],
  });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().reviews[0].state, 'DISMISSED');
  assert.deepEqual([r.json().inline[0].inReplyTo, r.json().inline[0].body], [4, 'fixed']);
});

test('seen takes reply ids comma- or space-separated, and refuses a non-number', () => {
  for (const ids of [['1', '2', '3'], ['1,2,3']]) {
    const c = cli();
    withPr(c);
    const r = c.run(['seen', 'o', 'o/r', '1', '--replies', ...ids], { 'repos/o/r/pulls/1/comments': [] });
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(c.events().at(-1).replies, [1, 2, 3]);
  }
  const c = cli();
  withPr(c);
  assert.notEqual(c.run(['seen', 'o', 'o/r', '1', '--replies', '1,x']).code, 0);
});

test("status shows the PR's current head and, apart, the head Sous last reviewed", () => {
  const c = cli();
  withPr(c, emptyPr('aaa'));
  const r = c.run(['status', 'o', 'o/r', '1'], {
    'repos/o/r/pulls/1': { head: { sha: 'bbb' } },
    'repos/o/r/pulls/1/reviews': [],
    'repos/o/r/pulls/1/comments': [],
    graphql: { data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } },
  });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().head, 'bbb');
  assert.equal(r.json().reviewedHead, 'aaa');
});

test('threads lists each thread with whether it is resolved or outdated', () => {
  const c = cli();
  const r = c.run(['threads', 'o', 'o/r', '1'], {
    graphql: { data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ id: 'T1', isResolved: true, isOutdated: false, comments: { nodes: [{ databaseId: 7 }] } }] } } } } },
  });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json(), [{ id: 'T1', isResolved: true, isOutdated: false, firstCommentId: 7 }]);
});

test('facts --retire keeps a fact that is gone from main but holds at its pinned branch commit, and leaves the file alone', () => {
  const c = cli();
  mkdirSync(join(c.orgDir, 'system'));
  const file = join(c.orgDir, 'system', 'seed.md');
  const text = '- the seed lists every app (cite: o/r:apps.ts@abc1234def56)\n';
  writeFileSync(file, text);
  const before = statSync(file).mtimeMs;
  const r = c.run(['facts', 'o', '--retire'], { 'repos/o/r/commits': [], 'repos/o/r/contents/apps.ts?ref=abc1234def56': {} });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json().notCurrent.map((x: { state: string }) => x.state), ['branch']);
  assert.equal(readFileSync(file, 'utf8'), text);
  assert.equal(statSync(file).mtimeMs, before, 'an unchanged file is not rewritten');
});

const HEAD = 'a'.repeat(40);
const withDraft = (c: ReturnType<typeof cli>) => {
  writeFileSync(join(c.home, 'config.json'), JSON.stringify({ orgs: ['o'] }));
  withPr(c);
  const file = join(c.home, 'draft.json');
  writeFileSync(file, JSON.stringify({ org: 'o', repo: 'o/r', number: 1, head: HEAD, event: 'COMMENT', summary: '', findings: [] }));
  return file;
};

test("post never adopts GitHub's wrapper review around a Sous thread reply as a lost post", () => {
  const c = cli();
  const r = c.run(['post', withDraft(c)], {
    'repos/o/r/pulls/1/reviews': [{ id: 5, user: { login: 'me' }, commit_id: HEAD, state: 'COMMENTED' }],
    'repos/o/r/pulls/1/reviews/5/comments': [{ id: 50, in_reply_to_id: 4, body: `ok <!-- sous:${HEAD.slice(0, 12)} -->` }],
    user: { login: 'me' },
  });
  assert.notEqual(r.code, 0);
  assert.equal(c.events().filter((e) => e.type === 'adopted').length, 0);
});

test('post refuses at once when your own pending review blocks posting', () => {
  const c = cli();
  const r = c.run(['post', withDraft(c)], { 'repos/o/r/pulls/1/reviews': [{ id: 7, user: { login: 'me' }, commit_id: 'b'.repeat(40), state: 'PENDING' }], user: { login: 'me' } });
  assert.notEqual(r.code, 0);
  assert.match(r.err, /pending review 7/);
});

test('headcheck exits 0 on the same head, and on a new one too, with a moved event', () => {
  const c = cli();
  const [a, b] = ['a'.repeat(40), 'b'.repeat(40)];
  const same = c.run(['headcheck', 'o', 'o/r', '1', a, 'verifier'], { 'repos/o/r/pulls/1': { state: 'open', base: { ref: 'main' }, head: { sha: a } } });
  assert.equal(same.code, 0, same.err);
  assert.deepEqual(same.json(), { moved: false });
  assert.equal(c.events().length, 0);
  const moved = c.run(['headcheck', 'o', 'o/r', '1', a, 'verifier'], { 'repos/o/r/pulls/1': { state: 'open', base: { ref: 'main' }, head: { sha: b } } });
  assert.equal(moved.code, 0, 'a push never stops a review');
  assert.deepEqual(moved.json(), { moved: true, now: b }, 'with no clone it says only that the PR moved');
  assert.deepEqual([c.events().at(-1).type, c.events().at(-1).now, c.events().at(-1).stage], ['moved', b, 'verifier']);
});

test('headcheck compares the first 12 characters, so a head mistyped after them is no move; a closed PR logs a moved event', () => {
  const c = cli();
  const live = 'b9f92dc4b6afbfc9' + '0'.repeat(24);
  const routes = { 'repos/o/r/pulls/1': { state: 'open', base: { ref: 'main' }, head: { sha: live } } };
  const typo = c.run(['headcheck', 'o', 'o/r', '1', 'b9f92dc4b6af9c8a' + '0'.repeat(24), 'lens'], routes);
  assert.equal(typo.code, 0, typo.err);
  assert.match(typo.json().note, /12-character head/);
  assert.equal(c.run(['headcheck', 'o', 'o/r', '1', 'b9f92dc4b6af', 'lens'], routes).code, 0);
  assert.equal(c.events().length, 0);
  const short = c.run(['headcheck', 'o', 'o/r', '1', 'b9f', 'lens'], routes);
  assert.equal(short.code, 1);
  assert.match(short.err, /12 characters or more/);
  const closed = c.run(['headcheck', 'o', 'o/r', '1', live, 'lens'], { 'repos/o/r/pulls/1': { state: 'closed', base: { ref: 'main' }, head: { sha: live } } });
  assert.equal(closed.code, 4);
  assert.deepEqual([c.events().at(-1).type, c.events().at(-1).state, c.events().at(-1).stage], ['moved', 'closed', 'lens']);
});

test('reply refuses when Sous already has the last word in the thread', () => {
  const c = cli();
  writeFileSync(join(c.home, 'config.json'), JSON.stringify({ orgs: ['o'] }));
  withPr(c, { ...emptyPr(HEAD), commentIds: [1], replyIds: [2] });
  const text = join(c.home, 'r.txt');
  writeFileSync(text, 'fixed in abc, thanks');
  const r = c.run(['reply', 'o', 'o/r', '1', '1', text], {
    'repos/o/r/pulls/1': { head: { sha: HEAD } },
    'repos/o/r/pulls/1/comments': [{ id: 1, body: 'x', path: 'a', line: 1, user: null }, { id: 2, in_reply_to_id: 1, body: 'y', path: 'a', line: 1, user: null }],
  });
  assert.notEqual(r.code, 0);
  assert.match(r.err, /last word/);
  assert.ok(!r.calls.some((a) => a.includes('POST')));
});

test('mark records the patch and the merge base, so a later push that leaves the patch alone is skipped', () => {
  const c = cli();
  const head = 'b'.repeat(40);
  withPr(c);
  const verified = join(c.home, 'verifier.json');
  writeFileSync(verified, JSON.stringify({ kept: [], dropped: [] }));
  const files = [{ filename: 'a.ts', patch: '@@ -1 +1 @@\n-x\n+y' }];
  const r = c.run(['mark', 'o', 'o/r', '1', head, '--verified', verified], {
    'repos/o/r/pulls/1': { head: { sha: head }, base: { ref: 'main' } },
    'repos/o/r/pulls/1/files': files,
    [`repos/o/r/compare/main...${head}`]: { merge_base_commit: { sha: 'c'.repeat(40) } },
  });
  assert.equal(r.code, 0, r.err);
  const seen = JSON.parse(readFileSync(join(c.orgDir, 'state.json'), 'utf8')).prs['o/r#1'];
  assert.equal(seen.mergeBase, 'c'.repeat(40));
  assert.equal(seen.patchId, patchId(files));
  assert.equal(pushScope(seen, { compareStatus: 'diverged', mergeBase: 'd'.repeat(40), patchId: patchId(files) }), 'skip');
  assert.equal(pushScope(seen, { compareStatus: 'ahead', mergeBase: 'c'.repeat(40), patchId: 'other' }), 'incremental');
});

/** A cached clone for o/r: `main` with a.ts and b.ts, and a PR head that changes a.ts only. Returns the head sha. */
const cloneWithPr = (c: ReturnType<typeof cli>): string => {
  const dir = join(c.home, 'cache', 'o', 'r');
  mkdirSync(dir, { recursive: true });
  const git = (...a: string[]) => spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: dir, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'a.ts'), 'one\n');
  writeFileSync(join(dir, 'b.ts'), 'two\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('checkout', '-q', '-b', 'pr');
  writeFileSync(join(dir, 'a.ts'), 'one changed\n');
  git('commit', '-qam', 'head');
  return git('rev-parse', 'HEAD').stdout.trim();
};
const planRoutes = (head: string, files: unknown[]) => ({ 'repos/o/r/pulls/1': { body: '', base: { ref: 'main' }, head: { sha: head, repo: { default_branch: 'main' } } }, 'repos/o/r/pulls/1/files': files });

test('plan leaves out files the base tip already has, names files GitHub serves no patch for, and logs a too-large PR as skipped', () => {
  const c = cli();
  const head = cloneWithPr(c);
  const files = [
    { filename: 'a.ts', status: 'modified', additions: 1, deletions: 1, patch: '@@' },
    { filename: 'b.ts', status: 'modified', additions: 30, deletions: 0, patch: '@@' },
    { filename: 'big.json', status: 'added', additions: 867, deletions: 0 },
    { filename: 'moved.ts', status: 'renamed', additions: 0, deletions: 0 },
  ];
  const r = c.run(['plan', 'o', 'o/r', '1'], planRoutes(head, files));
  assert.equal(r.code, 0, r.err);
  // b.ts is in GitHub's list (a squash-merged parent's file) but the head has the base tip's copy.
  assert.deepEqual(r.json().alreadyOnBase, ['b.ts', 'big.json', 'moved.ts']);
  assert.deepEqual(r.json().order, ['a.ts']);
  assert.deepEqual(r.json().noPatch, ['big.json']);
  assert.equal(r.json().tooLarge, false);
  assert.deepEqual(c.events(), []);
  const huge = cli();
  const big = huge.run(['plan', 'o', 'o/r', '1'], planRoutes('f'.repeat(40), [{ filename: 'vendor/lib.js', status: 'added', additions: 30_000, deletions: 0, patch: '@@' }]));
  assert.equal(big.json().tooLarge, true);
  assert.equal(big.json().alreadyOnBase, undefined, "no clone: GitHub's list is kept");
  assert.deepEqual(huge.events().map((e) => [e.type, e.pr, e.why.slice(0, 10)]), [['skipped', 'o/r#1', 'too large:']]);
});

test("plan records the files past the cap, and the PR's next incremental plan carries the ones still in its diff", () => {
  const c = cli();
  const file = (i: number) => ({ filename: `src/f${String(i).padStart(2, '0')}.ts`, status: 'modified', additions: 100 - i, deletions: 0, patch: '@@' });
  const all = Array.from({ length: 42 }, (_, i) => file(i));
  const [a, b, d] = ['a', 'b', 'd'].map((x) => x.repeat(40)) as [string, string, string];
  const first = c.run(['plan', 'o', 'o/r', '1'], planRoutes(a, all));
  assert.deepEqual(first.json().capped, ['src/f40.ts', 'src/f41.ts']);
  // The next push changes f00 only; f41 was reverted out of the PR since.
  const next = c.run(['plan', 'o', 'o/r', '1', '--since', a], { ...planRoutes(b, all.slice(0, 41)), [`repos/o/r/compare/${a}...${b}`]: { files: [file(0)] } });
  assert.equal(next.code, 0, next.err);
  assert.deepEqual(next.json().order, ['src/f00.ts', 'src/f40.ts']);
  assert.deepEqual(next.json().carried, ['src/f40.ts']);
  const again = c.run(['plan', 'o', 'o/r', '1', '--since', a], { ...planRoutes(b, all.slice(0, 41)), [`repos/o/r/compare/${a}...${b}`]: { files: [file(0)] } });
  assert.deepEqual(again.json().carried, ['src/f40.ts'], 'planning the same head twice carries the same files');
  const later = c.run(['plan', 'o', 'o/r', '1', '--since', b], { ...planRoutes(d, all.slice(0, 41)), [`repos/o/r/compare/${b}...${d}`]: { files: [file(1)] } });
  assert.equal(later.json().carried, undefined, 'read once, never carried again');
});

test('due --org takes the org name in any case and uses the spelling in config', () => {
  const c = cli('Acme-Inc');
  writeFileSync(join(c.home, 'config.json'), JSON.stringify({ orgs: ['Acme-Inc'] }));
  const r = c.run(['due', '--org', 'acme-inc'], { user: { login: 'me' }, 'search/issues': [] });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().orgs[0].org, 'Acme-Inc');
  const other = c.run(['due', '--org', 'other'], {});
  assert.equal(other.code, 1);
  assert.match(other.err, /other is not a watched org/);
});

test('post takes a PR whose request for one of your teams you already answered, and still refuses one that never asked', () => {
  const c = cli();
  writeFileSync(join(c.home, 'config.json'), JSON.stringify({ orgs: ['o'] }));
  const draft = join(c.home, 'd.json');
  writeFileSync(draft, JSON.stringify({ org: 'o', repo: 'o/r', number: 1, head: 'a'.repeat(40), findings: [] }));
  const routes = (timeline: unknown[]) => ({
    user: { login: 'me' },
    'repos/o/r/pulls/1/reviews': [],
    'repos/o/r/pulls/1/files': [],
    'repos/o/r/pulls/1': { base: { ref: 'main' }, head: { sha: 'a'.repeat(40) }, state: 'open', user: { login: 'author' } },
    'repos/o/r/pulls/1/requested_reviewers': { users: [], teams: [] },
    'user/teams': [{ slug: 'platform', organization: { login: 'o' } }],
    'repos/o/r/issues/1/timeline': timeline,
  });
  assert.match(c.run(['post', draft], routes([])).err, /never asked for your review/);
  // Past the asked check: the next refusal is the missing clone.
  assert.match(c.run(['post', draft], routes([{ event: 'review_requested', requested_team: { slug: 'platform' } }])).err, /no clone at/);
});

test('decisions names a lens file that was never written apart from one that does not parse', () => {
  const c = cli();
  const good = join(c.home, 'good.json');
  const gone = join(c.home, 'gone.json');
  const verified = join(c.home, 'verified.json');
  writeFileSync(good, JSON.stringify({ candidates: [{ id: 'a' }] }));
  writeFileSync(verified, JSON.stringify({ kept: [{ id: 'a', counterEvidence: [{}] }], dropped: [] }));
  const r = c.run(['decisions', verified, good, gone]);
  assert.equal(r.code, 1);
  assert.deepEqual(r.json().missingFile, [gone]);
  assert.deepEqual(r.json().invalidJson, []);
});

test('prtext prints each comment id, and a reply names the comment it answers', () => {
  const c = cli();
  const r = c.run(['prtext', 'o', 'o/r', '1'], {
    'repos/o/r/pulls/1': { title: 'Add a thing', body: 'Why.', labels: [] },
    'repos/o/r/issues/1/comments': [],
    'repos/o/r/pulls/1/reviews': [],
    'repos/o/r/pulls/1/comments': [
      { id: 7, user: { login: 'sam' }, path: 'a.ts', line: 3, body: 'First point.', created_at: '2026-01-01T00:00:00Z' },
      { id: 8, in_reply_to_id: 7, user: { login: 'kim' }, path: 'a.ts', line: 3, body: 'Fixed.', created_at: '2026-01-01T00:01:00Z' },
    ],
  });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^- \[7\] sam on a\.ts:3: First point\.$/m);
  assert.match(r.out, /^- \[8 reply to 7\] kim on a\.ts:3: Fixed\.$/m);
});

test('reply --reopen opens a resolved Sous thread again, so a point that is still open is not folded away', () => {
  const c = cli();
  writeFileSync(join(c.home, 'config.json'), JSON.stringify({ orgs: ['o'], attribution: 'From the AI reviewer' }));
  withPr(c, { ...emptyPr(HEAD), commentIds: [1] });
  const text = join(c.home, 'r.txt');
  writeFileSync(text, 'the second path still skips the check');
  const thread = (isResolved: boolean) => ({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ id: 'T', isResolved, isOutdated: false, comments: { nodes: [{ databaseId: 1 }] } }] } } } } });
  const routes = { 'repos/o/r/pulls/1': { head: { sha: HEAD } }, 'repos/o/r/pulls/1/comments': [{ id: 1, body: 'x', path: 'a', line: 1, user: null }], 'POST repos/o/r/pulls/1/comments/1/replies': { id: 5 }, graphql: thread(true) };
  const r = c.run(['reply', 'o', 'o/r', '1', '1', text, '--reopen'], routes);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json(), { replied: 5, reopened: 1 });
  assert.ok(r.calls.some((a) => a.some((x) => x.includes('unresolveReviewThread'))));
  assert.deepEqual(c.events().map((e) => e.type), ['replied', 'reopened']);
});

test('due says a rate limit is a wait, not an account to sign in again', () => {
  const c = cli();
  writeFileSync(join(c.home, 'config.json'), JSON.stringify({ orgs: ['o'] }));
  assert.match(c.run(['due', '--org', 'o'], {}).json().orgs[0].blocked, /is not signed in/);
  assert.equal(c.events().at(-1).cause, 'sign-in');
});
