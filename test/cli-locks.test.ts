import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { cli } from './cli-harness.ts';

const HEAD = 'a'.repeat(40);

test("headcheck --session refreshes the session's own locks and nobody else's", () => {
  const c = cli();
  const routes = { 'repos/o/r/pulls/1': { state: 'open', base: { ref: 'main' }, head: { sha: 'a'.repeat(40) } } };
  mkdirSync(join(c.orgDir, 'locks'));
  const lock = join(c.orgDir, 'locks', 'o-r-1.lock');
  const old = '2026-01-01T00:00:00.000Z';
  writeFileSync(lock, JSON.stringify({ session: 's1', at: old }));
  writeFileSync(join(c.orgDir, 'run.lock'), JSON.stringify({ session: 's1', at: old }));
  const other = c.run(['headcheck', 'o', 'o/r', '1', 'a'.repeat(40), 'lens', '--session', 's2'], routes);
  assert.equal(other.code, 0, other.err);
  assert.equal(JSON.parse(readFileSync(lock, 'utf8')).at, old);
  const own = c.run(['headcheck', 'o', 'o/r', '1', 'a'.repeat(40), '--session', 's1', 'lens'], routes);
  assert.equal(own.code, 0, own.err);
  assert.deepEqual(own.json().moved, false);
  assert.notEqual(JSON.parse(readFileSync(lock, 'utf8')).at, old);
  assert.notEqual(JSON.parse(readFileSync(join(c.orgDir, 'run.lock'), 'utf8')).at, old);
});

test('pr-lock with a head defers a PR pushed since due and frees the lock; with no head it never reads the PR', () => {
  const c = cli();
  const lock = join(c.orgDir, 'locks', 'o-r-1.lock');
  const pushed = c.run(['pr-lock', 'o', 'o/r', '1', 's1', 'aaa'], { 'repos/o/r/pulls/1': { head: { sha: 'bbb' } }, 'repos/o/r/commits/aaa': { sha: 'aaa' } });
  assert.equal(pushed.code, 4);
  assert.deepEqual(pushed.json(), { pr: 'o/r#1', deferred: true, now: 'bbb' });
  assert.deepEqual(c.events().map((e) => [e.type, e.pr, e.why]), [['deferred', 'o/r#1', 'pushed since due']]);
  assert.throws(() => statSync(lock));
  const same = c.run(['pr-lock', 'o', 'o/r', '1', 's1', 'aaa'], { 'repos/o/r/pulls/1': { head: { sha: 'aaa111' } } });
  assert.deepEqual([same.code, same.json().ok], [0, true]);
  // Held by another session: refused as before, and the PR is not read.
  const held = c.run(['pr-lock', 'o', 'o/r', '1', 's2', 'aaa'], {});
  assert.deepEqual([held.code, held.json().heldBy, held.calls.length], [3, 's1', 0]);
  const plain = c.run(['pr-lock', 'o', 'o/r', '2', 's1'], {});
  assert.deepEqual([plain.code, plain.calls.length], [0, 0]);
});

test("plan leaves a PR's drafts alone while another live session holds its lock, and moves them aside otherwise", () => {
  const c = cli();
  const drafts = join(c.orgDir, 'drafts');
  mkdirSync(drafts);
  mkdirSync(join(c.orgDir, 'locks'));
  const draft = join(drafts, 'r-1-aaaaaaaaaaaa.verified.json');
  writeFileSync(draft, '{}');
  writeFileSync(join(c.orgDir, 'locks', 'o-r-1.lock'), JSON.stringify({ session: 's1', at: new Date().toISOString() }));
  const routes = { 'repos/o/r/pulls/1': { body: '', base: { ref: 'main' }, head: { sha: 'a'.repeat(40), repo: { default_branch: 'main' } } }, 'repos/o/r/pulls/1/files': [] };
  assert.equal(c.run(['plan', 'o', 'o/r', '1', '--session', 's2'], routes).code, 0);
  assert.ok(statSync(draft), "the holder's drafts stay");
  assert.equal(c.run(['plan', 'o', 'o/r', '1', '--session', 's1'], routes).code, 0);
  assert.throws(() => statSync(draft), 'the holder itself starts clean');
  assert.equal(readdirSync(drafts).filter((f) => f.startsWith('stale-')).length, 1);
});

test('pr-lock names a head that is no commit as a typo: no deferral, no lock left', () => {
  const c = cli();
  const r = c.run(['pr-lock', 'o', 'o/r', '1', 's1', 'aaa0'], { 'repos/o/r/pulls/1': { head: { sha: 'aaa1' } } });
  assert.equal(r.code, 1);
  assert.match(r.err, /aaa0 is not a commit in o\/r/);
  assert.equal(c.events().length, 0);
  assert.throws(() => statSync(join(c.orgDir, 'locks', 'o-r-1.lock')));
});
