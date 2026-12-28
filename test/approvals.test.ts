import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ballotsOf, decide, HELD_TITLE, settle, type Ballot, type Tally } from '../src/approvals.ts';
import type { Gh } from '../src/gh.ts';
import { marker } from '../src/post.ts';

const HEAD = 'b'.repeat(40);
const OLD = 'a'.repeat(40);
const BOT = 'sous-o[bot]';
const policy = { approve: true, protected: ['.github/workflows/**', '**/migrations/**', '**/auth/**'] };
const pass = (login: string, sha = HEAD): Ballot => ({ login, sha, state: 'pass' });
const tally = (over: Partial<Tally> = {}): Tally => ({ head: HEAD, ballots: [pass('ana'), pass('bo')], policy, changed: ['src/a.ts'], openThreads: 0, ...over });

test('approval is decided by code, from every vote', () => {
  assert.equal(decide(tally()).act, 'approve');
  assert.equal(decide(tally({ ballots: [pass('ana'), { login: 'bo', sha: HEAD, state: 'block' }] })).act, 'blocked');
  assert.equal(decide(tally({ ballots: [pass('ana'), { login: 'bo', sha: HEAD, state: 'running' }] })).act, 'wait');
  assert.equal(decide(tally({ ballots: [] })).act, 'wait');
  // Everyone passed, but something rules approval out: lift the blocks, approve nothing.
  for (const [over, why] of [
    [{ policy: null }, /does not allow/],
    [{ policy: { approve: false, protected: [] } }, /does not allow/],
    [{ openThreads: 2 }, /2 Sous threads/],
    [{ ballots: [pass('ana'), { login: 'bo', sha: HEAD, state: 'held' }] }, /open question/],
    [{ changed: ['src/auth/login.ts'] }, /protected path changed: src\/auth\/login\.ts/],
    [{ changed: ['db/migrations/001.sql'] }, /protected/],
    [{ changed: ['.github/workflows/ci.yml'] }, /protected/],
    // The policy file guards itself, listed or not.
    [{ changed: ['.github/sous.json'], policy: { approve: true, protected: [] } }, /protected/],
  ] as [Partial<Tally>, RegExp][]) {
    const o = decide(tally(over));
    assert.equal(o.act, 'dismiss', JSON.stringify(over));
    assert.match(o.why, why);
  }
});

test('a vote on an earlier commit holds approval until that person passes the latest', () => {
  const stale = decide(tally({ ballots: [pass('ana'), pass('bo', OLD)] }));
  assert.deepEqual(stale, { act: 'wait', why: 'bo reviewed an earlier commit and not the latest' });
  assert.equal(decide(tally({ ballots: [pass('ana'), { login: 'bo', sha: OLD, state: 'block' }, pass('bo')] })).act, 'approve');
  // Only votes on an earlier commit: the review of the latest is not done.
  assert.equal(decide(tally({ ballots: [pass('ana', OLD)] })).act, 'wait');
});

test('ballots come from each person\'s latest check; a dead or cancelled one is no vote', () => {
  const now = Date.parse('2026-12-24T12:00:00Z');
  const run = (id: number, name: string, status: string, conclusion: string | null, extra: object = {}) => ({ id, name, head_sha: HEAD, status, conclusion, started_at: '2026-12-24T11:59:00Z', ...extra });
  const got = ballotsOf(
    [
      run(1, 'Sous (ana)', 'completed', 'failure'),
      run(2, 'Sous (ana)', 'completed', 'success'),
      run(3, 'Sous (bo)', 'completed', 'neutral', { output: { title: HELD_TITLE } }),
      run(4, 'Sous (cy)', 'completed', 'neutral', { output: { title: '2 comments' } }),
      run(5, 'Sous (dee)', 'in_progress', null, { started_at: '2026-12-24T09:00:00Z', external_id: '2026-12-24T10:29:00Z' }),
      run(6, 'Sous (eve)', 'in_progress', null, { started_at: '2026-12-24T09:00:00Z', external_id: '2026-12-24T11:00:00Z' }),
      run(7, 'Sous (fay)', 'completed', 'cancelled'),
      run(8, 'CI', 'completed', 'failure'),
    ],
    1,
    now,
  );
  assert.deepEqual(
    got.map((b) => [b.login, b.state]),
    [
      ['ana', 'pass'],
      ['bo', 'held'],
      ['cy', 'pass'],
      ['eve', 'running'],
    ],
  );
});

/** A GitHub that keeps checks and reviews, enough for `settle`. */
function fakeGitHub(opts: { commits?: string[]; author?: string } = {}) {
  const checks: { id: number; name: string; head_sha: string; status: string; conclusion: string | null; started_at: string; external_id: string; details_url: string }[] = [];
  const reviews: { id: number; user: { login: string }; state: string; commit_id: string; body: string }[] = [];
  const reviewComments: Record<number, { body: string }[]> = {};
  let id = 100;
  const gh: Gh = async (args, stdin) => {
    if (args[1] === 'graphql') return JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } });
    const write = args[1] === '-X';
    const path = write ? args[3]! : args.at(-1)!;
    const page = (v: unknown) => JSON.stringify(args.includes('--slurp') ? [v] : v);
    if (write) {
      const body = JSON.parse(stdin!);
      const dismissed = /reviews\/(\d+)\/dismissals$/.exec(path);
      if (dismissed) {
        reviews.find((r) => r.id === Number(dismissed[1]))!.state = 'DISMISSED';
        return '{}';
      }
      if (path.endsWith('/reviews')) {
        reviews.push({ id: ++id, user: { login: BOT }, state: body.event === 'APPROVE' ? 'APPROVED' : 'COMMENTED', commit_id: body.commit_id, body: body.body });
        return JSON.stringify({ id });
      }
      throw new Error(`unexpected write ${path}`);
    }
    if (/pulls\/1$/.test(path)) return page({ state: 'open', user: { login: opts.author ?? 'cy' }, head: { sha: HEAD }, base: { ref: 'main' } });
    if (path.includes('/contents/.github/sous.json')) return page({ content: Buffer.from(JSON.stringify(policy)).toString('base64') });
    if (path.includes('/pulls/1/commits')) return page((opts.commits ?? [HEAD]).map((sha) => ({ sha, author: { login: opts.author ?? 'cy' }, committer: { login: 'web-flow' } })));
    const rc = /reviews\/(\d+)\/comments/.exec(path);
    if (rc) return page(reviewComments[Number(rc[1])] ?? []);
    if (path.includes('/pulls/1/reviews')) return page(reviews);
    if (path.includes('/pulls/1/files')) return page([{ filename: 'src/a.ts' }]);
    if (path.includes('/pulls/1/comments')) return page([]);
    const cr = /commits\/(\w+)\/check-runs/.exec(path);
    // As GitHub does: only the newest check of each name, unless every one is asked for.
    if (cr) return page({ check_runs: checks.filter((c) => c.head_sha === cr[1] && (path.includes('filter=all') || !checks.some((d) => d.name === c.name && d.head_sha === c.head_sha && d.id > c.id))) });
    throw new Error(`unexpected read ${path}`);
  };
  /** What `finishCheck` or `startCheck` writes: this person's check, before their Sous reads anyone's. */
  const vote = (login: string, conclusion: string | null, sha = HEAD, pr = 1) => {
    const at = new Date().toISOString();
    checks.push({ id: ++id, name: `Sous (${login})`, head_sha: sha, status: conclusion ? 'completed' : 'in_progress', conclusion, started_at: at, external_id: at, details_url: `https://github.com/o/r/pull/${pr}#pullrequestreview-7` });
  };
  const block = (sha: string) => {
    reviews.push({ id: ++id, user: { login: BOT }, state: 'CHANGES_REQUESTED', commit_id: sha, body: '' });
    reviewComments[id] = [{ body: `A bug.\n\n${marker(sha)}` }];
  };
  return { gh, checks, reviews, vote, block, settle: () => settle(gh, { gh, login: BOT }, 5, 'o/r', 1) };
}

const approvals = (f: ReturnType<typeof fakeGitHub>) => f.reviews.filter((r) => r.state === 'APPROVED').length;

test('two reviews finishing together approve once, in either order', async () => {
  for (const [first, second] of [
    ['ana', 'bo'],
    ['bo', 'ana'],
  ]) {
    // Both write, then both read: each sees both passes, the second finds the first one's approval.
    const together = fakeGitHub();
    together.vote(first!, 'success');
    together.vote(second!, 'success');
    assert.equal((await together.settle()).act, 'approve');
    assert.equal((await together.settle()).act, 'approve');
    assert.equal(approvals(together), 1);

    // One finishes while the other still runs: the first waits, the second approves.
    const apart = fakeGitHub();
    apart.vote(first!, null);
    apart.vote(second!, 'success');
    assert.equal((await apart.settle()).act, 'wait');
    assert.equal(approvals(apart), 0);
    apart.vote(first!, 'success');
    assert.equal((await apart.settle()).act, 'approve');
    assert.equal(approvals(apart), 1);
  }
});

test("a pass never clears a teammate's block; once that teammate passes, each block is dismissed", async () => {
  const f = fakeGitHub({ commits: [OLD, HEAD] });
  f.vote('ana', 'failure', OLD);
  f.block(OLD);
  f.block(OLD);
  f.vote('bo', 'success');
  assert.equal((await f.settle()).act, 'wait');
  assert.equal(f.reviews.filter((r) => r.state === 'CHANGES_REQUESTED').length, 2);

  f.vote('ana', 'success');
  assert.equal((await f.settle()).act, 'approve');
  assert.deepEqual(
    f.reviews.map((r) => r.state),
    ['DISMISSED', 'DISMISSED', 'APPROVED'],
  );
});

test("a block on a commit a force push dropped still counts its voter in", async () => {
  const f = fakeGitHub({ commits: [HEAD] });
  f.vote('ana', 'failure', OLD);
  f.block(OLD);
  f.vote('bo', 'success');
  assert.equal((await f.settle()).act, 'wait');
  assert.equal(approvals(f), 0);
});

test('a new block takes back a standing approval', async () => {
  const f = fakeGitHub();
  f.vote('ana', 'success');
  await f.settle();
  assert.equal(approvals(f), 1);
  f.vote('bo', 'failure');
  assert.equal((await f.settle()).act, 'blocked');
  assert.equal(approvals(f), 0);
});

test("the PR author's own Sous passing approves", async () => {
  const f = fakeGitHub();
  f.vote('cy', 'success');
  assert.equal((await f.settle()).act, 'approve');
  assert.equal(approvals(f), 1);
});

test('a pass on another PR with the same commit never replaces a block on this one', async () => {
  const f = fakeGitHub();
  f.vote('ana', 'failure');
  f.block(HEAD);
  f.vote('ana', 'success', HEAD, 2);
  f.vote('bo', 'success');
  assert.equal((await f.settle()).act, 'blocked');
  assert.deepEqual(f.reviews.map((r) => r.state), ['CHANGES_REQUESTED']);
  // Nor is a pass there a vote here.
  const other = fakeGitHub();
  other.vote('ana', 'success', HEAD, 2);
  assert.equal((await other.settle()).act, 'wait');
});
