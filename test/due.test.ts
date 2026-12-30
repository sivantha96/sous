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
  const item = (reason: DueItem['reason'], number: number, threads: unknown[] = []) => ({ reason, number, threads, depth: 0 }) as DueItem;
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
  const profile = { org: 'o', ghAccount: 'me', postingMode: 'post' as const, knowledgeGraph: null, ruleSources: [], postSuggestions: false, linkHosts: [], skills: [] };
  const r = await findDue(gh, profile, { prs: {} }, 'me');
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
    if (path.startsWith('repos/o/r/pulls/1/reviews') || path.startsWith('repos/o/r/pulls/1/comments')) return '[[]]';
    if (path.startsWith('repos/o/r/pulls/1/files')) return JSON.stringify([files]);
    if (path === 'repos/o/r/compare/h0...h1') return JSON.stringify({ status: 'diverged' });
    if (path === 'repos/o/r/compare/main...h1') return JSON.stringify({ merge_base_commit: { sha: 'm2' } });
    throw new Error(`unexpected ${path}`);
  };
  const profile = { org: 'o', ghAccount: 'me', postingMode: 'post' as const, knowledgeGraph: null, ruleSources: [], postSuggestions: false, linkHosts: [], skills: [] };
  const r = await findDue(gh, profile, { prs: { 'o/r#1': seen } }, 'me');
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
  const profile = { org: 'o', ghAccount: 'me', postingMode: 'post' as const, knowledgeGraph: null, ruleSources: [], postSuggestions: false, linkHosts: [], skills: [] };
  const r = await findDue(gh, profile, { prs: {} }, 'me');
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

const profileO = { org: 'o', ghAccount: 'me', postingMode: 'post' as const, knowledgeGraph: null, ruleSources: [], postSuggestions: false, linkHosts: [], skills: [] };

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
    return JSON.stringify([[]]);
  };
  const none = await findDue(ghWith([]), profileO, { prs: {} }, 'me');
  assert.deepEqual(none.due, []);
  assert.match(none.skipped[0]!.why, /^not asked:/);
  const team = await findDue(ghWith([{ event: 'review_requested', requested_team: { slug: 'platform' } }]), profileO, { prs: {} }, 'me');
  assert.deepEqual(team.skipped, []);
  assert.equal(team.due[0]!.reason, 'NEW');
});

test('a pushed PR prints the merge base Sous recorded and the one now', async () => {
  const { findDue, patchId } = await import('../src/due.ts');
  const seen = { ...emptyPr('h0'), reviewedAt: '2026-01-01T00:00:00Z', mergeBase: 'm1', patchId: patchId([{ filename: 'a.ts', patch: '+old' }]) };
  const api = async (args: string[]): Promise<string> => {
    const path = args.find((a) => a.startsWith('search/') || a.startsWith('repos/')) ?? '';
    if (path.startsWith('search/')) return JSON.stringify([[{ number: 1, repository_url: 'https://api.github.com/repos/o/r' }]]);
    if (path === 'repos/o/r/pulls/1') return JSON.stringify({ number: 1, title: 't', draft: false, user: { login: 'a', type: 'User' }, head: { sha: 'h1' }, base: { ref: 'main' } });
    if (path.startsWith('repos/o/r/pulls/1/files')) return JSON.stringify([[{ filename: 'a.ts', patch: '+new' }]]);
    if (path === 'repos/o/r/compare/h0...h1') return JSON.stringify({ status: 'ahead' });
    if (path === 'repos/o/r/compare/main...h1') return JSON.stringify({ merge_base_commit: { sha: 'm2' } });
    return JSON.stringify([[]]);
  };
  const r = await findDue(api, profileO, { prs: { 'o/r#1': seen } }, 'me');
  assert.deepEqual([r.due[0]!.scope, r.due[0]!.seenMergeBase, r.due[0]!.mergeBase], ['incremental', 'm1', 'm2']);
});

test('a stack is reviewed from the bottom, then the oldest PR first; a waiting author still comes before both', async () => {
  const { stackDepth, takeOrder } = await import('../src/due.ts');
  const open = new Map([['o/r a', 'main'], ['o/r b', 'a'], ['o/r c', 'b'], ['o/r x', 'y'], ['o/r y', 'x']]);
  assert.deepEqual(['main', 'a', 'b', 'c'].map((base) => stackDepth(open, 'o/r', base)), [0, 1, 2, 3]);
  assert.equal(stackDepth(open, 'o/other', 'b'), 0, 'another repo');
  assert.equal(stackDepth(open, 'o/r', 'x'), 2, 'a loop ends');
  const item = (number: number, depth: number, reason: DueItem['reason'] = 'NEW') => ({ org: 'o', repo: 'o/r', reason, number, depth, threads: [] as unknown[] }) as DueItem;
  const due = [item(9, 2), item(8, 1), item(7, 0), item(3, 0), item(5, 3, 'PUSHED')].sort(byPriority);
  assert.deepEqual(due.map((d) => d.number), [5, 3, 7, 8, 9]);
  assert.deepEqual(takeOrder([{ due }, { due: [item(1, 0)] }], new Set(['o/r#7'])).map((d) => d.number), [5, 3, 8, 9, 1], 'org by org, without what the run had');
});

test('your thread replies never read as your review of the head; an inline review of yours still does', async () => {
  const { replyOnlyReviews, yourLatestHead } = await import('../src/due.ts');
  const wrappers = replyOnlyReviews([{ pull_request_review_id: 7, in_reply_to_id: 1 }, { pull_request_review_id: 8 }, { pull_request_review_id: 8, in_reply_to_id: 2 }]);
  assert.deepEqual(wrappers, [7]);
  const mine = (id: number) => [{ id, user: { login: 'me' }, commit_id: 'h', body: '', submitted_at: '2026-11-01' }];
  assert.equal(yourLatestHead(mine(7), 'me', wrappers), null);
  assert.equal(yourLatestHead(mine(8), 'me', wrappers), 'h');
});

test('between two full panels one reader takes each push; then the panel reads everything since the last one, push or not', async () => {
  const { findDue, patchId } = await import('../src/due.ts');
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  const run = async (pr: object, head = 'h2', asked = false) => {
    const api = async (args: string[]): Promise<string> => {
      const path = args.find((a) => a.startsWith('search/') || a.startsWith('repos/')) ?? '';
      if (path.startsWith('search/')) return JSON.stringify([[{ number: 1, repository_url: 'https://api.github.com/repos/o/r' }]]);
      if (path === 'repos/o/r/pulls/1') return JSON.stringify({ number: 1, title: 't', draft: false, user: { login: 'a', type: 'User' }, head: { sha: head }, base: { ref: 'main' } });
      if (path.startsWith('repos/o/r/pulls/1/files')) return JSON.stringify([[{ filename: 'a.ts', patch: head === 'h1' ? '+same' : '+new' }]]);
      if (path.startsWith('repos/o/r/issues/1/timeline')) return JSON.stringify([asked ? [{ event: 'review_requested', created_at: ago(1), actor: { login: 'a' }, requested_reviewer: { login: 'me' } }] : []]);
      if (path.includes('/compare/main')) return JSON.stringify({ merge_base_commit: { sha: 'm1' } });
      if (path.includes('/compare/')) return JSON.stringify({ status: head === 'h1' ? 'identical' : 'ahead' });
      return JSON.stringify([[]]);
    };
    const seen = { ...emptyPr('h1'), reviewedAt: ago(30), mergeBase: 'm1', patchId: patchId([{ filename: 'a.ts', patch: '+same' }]), ...pr };
    const d = (await findDue(api, profileO, { prs: { 'o/r#1': seen } }, 'me')).due[0];
    return d && [d.reason, d.scope, d.since, d.oneReader];
  };
  const owed = { since: 'h0' };
  assert.deepEqual(await run({}), ['PUSHED', 'incremental', 'h1', undefined], 'no panel on record: the panel');
  assert.deepEqual(await run({ panelAt: ago(60) }), ['PUSHED', 'incremental', 'h1', true]);
  assert.deepEqual(await run({ panelAt: ago(60), owed }), ['PUSHED', 'incremental', 'h1', true], 'only the new push');
  assert.deepEqual(await run({ panelAt: ago(60) }, 'h2', true), ['PUSHED', 'incremental', 'h1', undefined], 'asked again: the panel now');
  assert.deepEqual(await run({ panelAt: ago(200), owed }), ['PUSHED', 'incremental', 'h0', undefined], 'everything since the last panel');
  assert.deepEqual(await run({ panelAt: ago(200), owed }, 'h1'), ['PUSHED', 'incremental', 'h0', undefined], 'with no new push too');
  assert.equal(await run({ panelAt: ago(60), owed }, 'h1'), undefined, 'not before its time');
  assert.equal(await run({ panelAt: ago(200) }, 'h1'), undefined, 'nothing owed, nothing pushed');
});
