import assert from 'node:assert/strict';
import { test } from 'node:test';
import { byPriority, classify, isNoiseOnly, type DueItem } from '../src/due.ts';
import { emptyPr } from '../src/state.ts';

test('noise-only PRs are skipped, mixed PRs are not', () => {
  assert.equal(isNoiseOnly(['pnpm-lock.yaml', 'apps/web/__generated__/api.ts']), true);
  assert.equal(isNoiseOnly(['pnpm-lock.yaml', 'package.json']), false);
  assert.equal(isNoiseOnly([]), false);
});

test('classify: new, pushed, or already reviewed at this head', () => {
  const state = { prs: { 'o/r#1': emptyPr('aaa') } };
  assert.equal(classify(state, 'o/r', 2, 'x'), 'NEW');
  assert.equal(classify(state, 'o/r', 1, 'bbb'), 'PUSHED');
  assert.equal(classify(state, 'o/r', 1, 'aaa'), null);
});

test('replies first, then pushes, then new PRs; a push that answers Sous counts as a reply', () => {
  const item = (reason: DueItem['reason'], number: number, threads: unknown[] = []) => ({ reason, number, threads }) as DueItem;
  assert.deepEqual([item('NEW', 1), item('PUSHED', 2), item('REPLY', 3)].sort(byPriority).map((i) => i.number), [3, 2, 1]);
  assert.deepEqual([item('PUSHED', 1), item('NEW', 2), item('PUSHED', 3, [{}])].sort(byPriority).map((i) => i.number), [3, 1, 2]);
});

test('a head you reviewed yourself is not due; Sous reviews do not count as yours', async () => {
  const { yourLatestHead } = await import('../src/due.ts');
  const r = (login: string, commit_id: string, at: string, body = 'looks fine') => ({ user: { login }, commit_id, body, submitted_at: at });
  assert.equal(yourLatestHead([r('me', 'a', '2026-11-01'), r('me', 'b', '2026-11-02'), r('them', 'c', '2026-11-03')], 'me'), 'b');
  assert.equal(yourLatestHead([r('me', 'a', '2026-11-01'), r('me', 'b', '2026-11-02', 'x <!-- sous:bbbbbbbbbbbb -->')], 'me'), 'a');
  assert.equal(yourLatestHead([], 'me'), null);
});

test('patch id ignores line numbers, so a rebase that moves nothing keeps it', async () => {
  const { patchId, pushScope } = await import('../src/due.ts');
  const a = patchId([{ filename: 'a.ts', patch: '@@ -1,2 +1,2 @@\n x\n-old\n+new' }]);
  const moved = patchId([{ filename: 'a.ts', patch: '@@ -40,2 +40,2 @@\n x\n-old\n+new' }]);
  const changed = patchId([{ filename: 'a.ts', patch: '@@ -1,2 +1,2 @@\n x\n-old\n+newer' }]);
  assert.equal(a, moved);
  assert.notEqual(a, changed);
  assert.equal(pushScope({ head: 'h1', patchId: a }, { compareStatus: 'diverged', mergeBase: 'm2', patchId: moved }), 'skip');
  assert.equal(pushScope({ head: 'h1', mergeBase: 'm1', patchId: a }, { compareStatus: 'ahead', mergeBase: 'm1', patchId: changed }), 'incremental');
  assert.equal(pushScope({ head: 'h1', mergeBase: 'm1', patchId: a }, { compareStatus: 'ahead', mergeBase: 'm2', patchId: changed }), 'incremental', 'a base merge is incremental: checkout --since compares each file\'s own patch');
  assert.equal(pushScope({ head: 'h1', mergeBase: 'm1', patchId: a }, { compareStatus: 'diverged', mergeBase: 'm1', patchId: changed }), 'incremental', 'a force push is incremental: checkout compares each file patch');
  assert.equal(pushScope({ head: 'h1', patchId: a }, { compareStatus: 'diverged', mergeBase: 'm1', patchId: changed }), 'full', 'never reviewed in full: no merge base on record');
});

test('a re-request counts only when someone else asked after the last review', async () => {
  const { rerequestedAfter } = await import('../src/due.ts');
  const since = '2026-11-01T10:00:00Z';
  const ev = (actor: string, at: string) => ({ event: 'review_requested', created_at: at, actor: { login: actor }, requested_reviewer: { login: 'me' } });
  assert.equal(rerequestedAfter([ev('author', '2026-11-02T00:00:00Z')], 'me', since), true);
  assert.equal(rerequestedAfter([ev('me', '2026-11-02T00:00:00Z')], 'me', since), false, 'Sous gives the request back as you');
  assert.equal(rerequestedAfter([ev('author', '2026-10-30T00:00:00Z')], 'me', since), false);
  assert.equal(rerequestedAfter([{ ...ev('author', '2026-11-02T00:00:00Z'), requested_reviewer: { login: 'other' } }], 'me', since), false);
});

test('one PR that fails is skipped with its error; the others still run', async () => {
  const { findDue } = await import('../src/due.ts');
  const gh = async (args: string[]): Promise<string> => {
    const path = args.find((a) => a.startsWith('search/') || a.startsWith('repos/')) ?? '';
    if (path.startsWith('search/')) return JSON.stringify([[{ number: 1, repository_url: 'https://api.github.com/repos/o/r' }, { number: 2, repository_url: 'https://api.github.com/repos/o/r' }]]);
    if (path === 'repos/o/r/pulls/1') throw new Error('HTTP 502');
    if (path === 'repos/o/r/pulls/2') return JSON.stringify({ number: 2, title: 't', draft: true, user: { login: 'a', type: 'User' }, head: { sha: 'h' }, base: { ref: 'main' } });
    throw new Error(`unexpected ${path}`);
  };
  const profile = { org: 'o', ghAccount: 'me', postingMode: 'post' as const, coderabbit: null, knowledgeGraph: null, ruleSources: [], postSuggestions: false, linkHosts: [], skills: [] };
  const r = await findDue(gh, profile, { prs: {} }, 'me', new Date());
  assert.deepEqual(r.skipped, [{ pr: 'o/r#1', why: 'error: HTTP 502' }]);
  assert.deepEqual(r.due, []);
});

test('patch id counts context rows: moving the PR\'s own lines against the base changes it', async () => {
  const { patchId } = await import('../src/due.ts');
  const before = patchId([{ filename: 'a', patch: '@@ -1,2 +1,3 @@\n c\n+x\n d' }]);
  assert.notEqual(before, patchId([{ filename: 'a', patch: '@@ -1,2 +1,3 @@\n+x\n c\n d' }]));
  assert.equal(before, patchId([{ filename: 'a', patch: '@@ -10,2 +10,3 @@\n c\n+x\n d' }]));
});

test('a rebase skip carries the new merge base, so the next push can be incremental', async () => {
  const { findDue, patchId, pushScope } = await import('../src/due.ts');
  const files = [{ filename: 'a.ts', patch: '@@ -1,2 +1,2 @@\n x\n-old\n+new' }];
  const seen = { ...emptyPr('h0'), reviewedAt: '2026-01-01T00:00:00Z', mergeBase: 'm1', patchId: patchId(files) };
  const gh = async (args: string[]): Promise<string> => {
    const path = args.find((a) => a.startsWith('search/') || a.startsWith('repos/')) ?? '';
    if (path.startsWith('search/')) return JSON.stringify([[{ number: 1, repository_url: 'https://api.github.com/repos/o/r' }]]);
    if (path === 'repos/o/r/pulls/1') return JSON.stringify({ number: 1, title: 't', draft: false, user: { login: 'a', type: 'User' }, head: { sha: 'h1' }, base: { ref: 'main' } });
    if (path.startsWith('repos/o/r/pulls/1/reviews')) return '[[]]';
    if (path.startsWith('repos/o/r/pulls/1/files')) return JSON.stringify([files]);
    if (path === 'repos/o/r/compare/h0...h1') return JSON.stringify({ status: 'diverged' });
    if (path === 'repos/o/r/compare/main...h1') return JSON.stringify({ merge_base_commit: { sha: 'm2' } });
    throw new Error(`unexpected ${path}`);
  };
  const profile = { org: 'o', ghAccount: 'me', postingMode: 'post' as const, coderabbit: null, knowledgeGraph: null, ruleSources: [], postSuggestions: false, linkHosts: [], skills: [] };
  const r = await findDue(gh, profile, { prs: { 'o/r#1': seen } }, 'me', new Date());
  assert.deepEqual(r.skipped, []);
  assert.deepEqual(r.rebased, [{ pr: 'o/r#1', head: 'h1', mergeBase: 'm2' }]);
  const changed = patchId([{ filename: 'a.ts', patch: '@@ -1,2 +1,2 @@\n x\n-old\n+newer' }]);
  assert.equal(pushScope({ ...seen, head: 'h1', mergeBase: 'm2' }, { compareStatus: 'ahead', mergeBase: 'm2', patchId: changed }), 'incremental');
});

test('a head stored without a patch id is never skipped as a rebase', async () => {
  const { pushScope } = await import('../src/due.ts');
  assert.notEqual(pushScope({ head: 'h1', mergeBase: 'm1' }, { compareStatus: 'diverged', mergeBase: 'm2', patchId: 'p' }), 'skip');
});

test('your pending review skips the PR as blocked, since GitHub allows one per person and Sous posts as you', async () => {
  const { findDue } = await import('../src/due.ts');
  const gh = async (args: string[]): Promise<string> => {
    const path = args.find((a) => a.startsWith('search/') || a.startsWith('repos/')) ?? '';
    if (path.startsWith('search/')) return JSON.stringify([[{ number: 1, repository_url: 'https://api.github.com/repos/o/r' }]]);
    if (path === 'repos/o/r/pulls/1') return JSON.stringify({ number: 1, title: 't', draft: false, user: { login: 'a', type: 'User' }, head: { sha: 'h' }, base: { ref: 'main' } });
    if (path.startsWith('repos/o/r/pulls/1/reviews')) return JSON.stringify([[{ id: 9, user: { login: 'me' }, state: 'PENDING', commit_id: 'abcdef1234', body: '' }]]);
    return JSON.stringify([[]]);
  };
  const profile = { org: 'o', ghAccount: 'me', postingMode: 'post' as const, coderabbit: null, knowledgeGraph: null, ruleSources: [], postSuggestions: false, linkHosts: [], skills: [] };
  const r = await findDue(gh, profile, { prs: {} }, 'me', new Date());
  assert.deepEqual(r.due, []);
  assert.match(r.skipped[0]!.why, /^blocked: your pending review 9 \(commit abcdef12\)/);
});

test("Sous's recorded reply wrappers are not your review of the head; your own inline-only review is", async () => {
  const { yourLatestHead, pushScope } = await import('../src/due.ts');
  const r = { id: 7, user: { login: 'me' }, commit_id: 'h', body: '', submitted_at: '2026-11-01' };
  assert.equal(yourLatestHead([r], 'me', [7]), null);
  assert.equal(yourLatestHead([r], 'me'), 'h', 'an empty-body review of yours with inline comments still counts');
  // A head only baselined (no review posted, so no mergeBase) is reviewed in full on its next push.
  assert.equal(pushScope({ head: 'h1', patchId: 'a' }, { compareStatus: 'ahead', mergeBase: 'm1', patchId: 'b' }), 'full');
});

const profileO = { org: 'o', ghAccount: 'me', postingMode: 'post' as const, coderabbit: null, knowledgeGraph: null, ruleSources: [], postSuggestions: false, linkHosts: [], skills: [] };

test("a teammate's PR found only because you reviewed it is skipped unless it asked you or one of your teams", async () => {
  const { findDue } = await import('../src/due.ts');
  const ghWith = (timeline: unknown[]) => async (args: string[]): Promise<string> => {
    const path = args.find((a) => a.startsWith('search/') || a.startsWith('repos/') || a.startsWith('user')) ?? '';
    // Only the reviewed-by search finds it: the request was answered, so review-requested is empty.
    if (path.startsWith('search/')) return JSON.stringify([decodeURIComponent(path).includes(' reviewed-by:me') ? [{ number: 1, repository_url: 'https://api.github.com/repos/o/r' }] : []]);
    if (path === 'repos/o/r/pulls/1') return JSON.stringify({ number: 1, title: 't', draft: false, user: { login: 'a', type: 'User' }, head: { sha: 'h' }, base: { ref: 'main' } });
    if (path.startsWith('repos/o/r/issues/1/timeline')) return JSON.stringify([timeline]);
    if (path.startsWith('user/teams')) return JSON.stringify([[{ slug: 'platform', organization: { login: 'o' } }]]);
    if (path.startsWith('repos/o/r/pulls/1/files')) return JSON.stringify([[{ filename: 'a.ts', patch: '@@ -1 +1 @@\n-a\n+b' }]]);
    if (path === 'repos/o/r/commits/h') return JSON.stringify({ commit: { committer: { date: '2026-01-01T00:00:00Z' } } });
    return JSON.stringify([[]]);
  };
  const none = await findDue(ghWith([]), profileO, { prs: {} }, 'me', new Date());
  assert.deepEqual(none.due, []);
  assert.match(none.skipped[0]!.why, /^not asked:/);
  const team = await findDue(ghWith([{ event: 'review_requested', requested_team: { slug: 'platform' } }]), profileO, { prs: {} }, 'me', new Date());
  assert.deepEqual(team.skipped, []);
  assert.equal(team.due[0]!.reason, 'NEW');
});

test('every open PR of a stack carries the stack key, named by the bottom PR; a PR alone has none', async () => {
  const { stackOf } = await import('../src/due.ts');
  const pr = (number: number, head: string, base: string) => ({ number, head: { ref: head }, base: { ref: base } });
  const pulls = [pr(1, 'a', 'main'), pr(2, 'b', 'a'), pr(3, 'c', 'b'), pr(4, 'solo', 'main')];
  assert.deepEqual([1, 2, 3].map((n) => stackOf(pulls, n)), ['a', 'a', 'a']);
  assert.equal(stackOf(pulls, 4), null);
  assert.equal(stackOf([pr(1, 'a', 'main')], 1), null, 'its children closed');
  assert.equal(stackOf(pulls, 9), null);
});

test('a pushed PR prints the merge base Sous recorded and the one now, and its stack', async () => {
  const { findDue, patchId } = await import('../src/due.ts');
  const seen = { ...emptyPr('h0'), reviewedAt: '2026-01-01T00:00:00Z', mergeBase: 'm1', patchId: patchId([{ filename: 'a.ts', patch: '+old' }]) };
  const api = async (args: string[]): Promise<string> => {
    const path = args.find((a) => a.startsWith('search/') || a.startsWith('repos/')) ?? '';
    if (path.startsWith('search/')) return JSON.stringify([[{ number: 1, repository_url: 'https://api.github.com/repos/o/r' }]]);
    if (path === 'repos/o/r/pulls/1') return JSON.stringify({ number: 1, title: 't', draft: false, user: { login: 'a', type: 'User' }, head: { sha: 'h1' }, base: { ref: 'main' } });
    if (path.startsWith('repos/o/r/pulls/1/files')) return JSON.stringify([[{ filename: 'a.ts', patch: '+new' }]]);
    if (path.startsWith('repos/o/r/pulls?state=open')) return JSON.stringify([[{ number: 1, head: { ref: 'part-1' }, base: { ref: 'main' } }, { number: 2, head: { ref: 'part-2' }, base: { ref: 'part-1' } }]]);
    if (path === 'repos/o/r/compare/h0...h1') return JSON.stringify({ status: 'ahead' });
    if (path === 'repos/o/r/compare/main...h1') return JSON.stringify({ merge_base_commit: { sha: 'm2' } });
    if (path === 'repos/o/r/commits/h1') return JSON.stringify({ commit: { committer: { date: '2026-01-01T00:00:00Z' } } });
    return JSON.stringify([[]]);
  };
  const r = await findDue(api, profileO, { prs: { 'o/r#1': seen } }, 'me', new Date());
  assert.deepEqual([r.due[0]!.scope, r.due[0]!.seenMergeBase, r.due[0]!.mergeBase, r.due[0]!.stack], ['incremental', 'm1', 'm2', 'o/r:part-1']);
});

test("a PR waiting on CodeRabbit goes after its org's ready PRs; the cap still picks first", async () => {
  const { takeOrder } = await import('../src/due.ts');
  const d = (org: string, id: string, action: 'review' | 'wait' | 'defer') => ({ org, id, gate: action === 'wait' ? { action, recheckSeconds: 180 } : action === 'defer' ? { action, reason: 'x' } : { action } });
  const orgs = [{ org: 'A', due: [d('A', 'a-wait', 'wait'), d('A', 'a-defer', 'defer'), d('A', 'a-review', 'review')] }, { org: 'B', due: [d('B', 'b-review', 'review')] }];
  assert.deepEqual(takeOrder(orgs, 3).map((x) => x.id), ['a-review', 'a-wait', 'b-review']);
  assert.deepEqual(takeOrder(orgs, 1).map((x) => x.id), ['a-wait']);
});
