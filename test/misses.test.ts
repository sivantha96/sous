import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { accepted, missed, withMisses, type Raised, type Reviewed } from '../src/misses.ts';
import { cli } from './cli-harness.ts';

const HEAD = 'a'.repeat(40);
const raised = (id: number, more: Partial<Raised> = {}): Raised => ({ id, user: { login: 'bot[bot]' }, body: 'the retry drops the key', path: 'a.ts', original_line: 20, original_commit_id: HEAD, created_at: '2026-01-02T00:00:00Z', ...more });
const answer = (to: number, body: string, login = 'author'): Raised => raised(to + 1000, { in_reply_to_id: to, user: { login }, body });
const review = (more: Partial<Reviewed> = {}): Map<string, Reviewed> => new Map([[HEAD, { at: '2026-01-01T00:00:00Z', context: 'no ids', candidates: [], posted: [], ...more }]]);
const find = (comments: Raised[], r = review()) => missed(comments, r, 'author', () => false);

test('a yes is a fix, and a no that mentions one is not', () => {
  for (const s of ['Fixed in 1a2b3c4', 'done', 'Good catch, added a guard', 'see 1a2b3c4d']) assert.ok(accepted(s), s);
  for (const s of ["won't fix", 'Not changed, by design', 'already fixed on main', 'this is a false positive', 'why?', 'defaced']) assert.ok(!accepted(s), s);
});

test('a miss is a point the author fixed that Sous never saw and never made', () => {
  const said = [raised(1), answer(1, 'fixed')];
  assert.deepEqual(find(said).map((m) => [m.commentId, m.by, m.lostAt, m.source]), [[1, 'bot[bot]', 'lens', 'missed']]);
  assert.equal(find(said, review({ candidates: [{ path: 'a.ts', line: 21, body: '' }] }))[0]!.lostAt, 'verifier');
  assert.deepEqual(find(said, review({ posted: [{ path: 'a.ts', line: 21, body: '' }] })), [], 'Sous made it');
  assert.deepEqual(find(said, review({ context: 'open: [1] bot' })), [], 'the lenses were told it was raised');
  assert.deepEqual(find(said, review({ context: null, at: '2026-01-03T00:00:00Z' })), [], 'raised before the review, context gone');
  assert.deepEqual(find([raised(1)]), [], 'no answer');
  assert.deepEqual(find([raised(1), answer(1, 'fixed', 'someone')]), [], 'not the author');
  assert.deepEqual(find([raised(1, { original_commit_id: 'b'.repeat(40) }), answer(1, 'fixed')]), [], 'a commit Sous did not review');
  assert.equal(find([...said, raised(2, { original_line: 21 }), answer(2, 'fixed')]).length, 1, 'two bots, one point');
});

test('a later round adds to a case, once, and keeps its earliest time', () => {
  const base = { id: 'x', org: 'o', repo: 'o/r', number: 1, head: HEAD, base: 'main', me: 'me' };
  const [m] = find([raised(1), answer(1, 'fixed')]);
  const first = withMisses(null, base, [m!], '2026-01-02');
  const again = withMisses(first, base, [m!, { ...m!, line: 90 }], '2026-01-05');
  assert.deepEqual([again.before, again.gold.map((g) => g.line)], ['2026-01-02', [20, 90]]);
});

test('sous misses saves a case the replay can run, tells each miss once, and skips one whose file never changed', () => {
  const c = cli();
  mkdirSync(join(c.orgDir, 'drafts'));
  spawnSync('git', ['init', '-q', '-b', 'main', c.home]);
  for (const [k, v] of [['user.name', 't'], ['user.email', 't@t']]) spawnSync('git', ['-C', c.home, 'config', k!, v!]);
  writeFileSync(join(c.orgDir, 'events.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), type: 'reviewed', pr: 'o/r#1', head: HEAD })}\n`);
  writeFileSync(join(c.orgDir, 'drafts', `r-1-${HEAD.slice(0, 12)}.context.md`), 'nothing raised');
  const now = 'c'.repeat(40);
  const routes = {
    user: { login: 'me' },
    'repos/o/r/pulls/1/comments': [raised(1), answer(1, 'fixed'), raised(2, { path: 'same.ts' }), answer(2, 'fixed')],
    'repos/o/r/pulls/1': { user: { login: 'author' }, head: { sha: now }, base: { ref: 'main' } },
    [`repos/o/r/contents/a.ts?ref=${HEAD}`]: { sha: '1' },
    [`repos/o/r/contents/a.ts?ref=${now}`]: { sha: '2' },
    'repos/o/r/contents/same.ts': { sha: '3' },
  };
  const r = c.run(['misses', 'o'], routes);
  assert.equal(r.code, 0, r.err);
  const id = `r-1-${HEAD.slice(0, 12)}-missed`;
  assert.deepEqual([r.json().misses.map((m: { commentId: number }) => m.commentId), r.json().cases], [[1], [id]]);
  const file = join(c.orgDir, 'replay', 'cases', `${id}.json`);
  assert.ok(existsSync(file));
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).gold.map((g: { source: string }) => g.source), ['missed']);
  assert.deepEqual(c.run(['misses', 'o'], routes).json().misses, [], 'told once');
});
