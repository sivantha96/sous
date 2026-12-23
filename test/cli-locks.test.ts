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

test('pr-lock holds a run to its time and to the PRs it may have going; a hand review has neither limit', () => {
  const c = cli();
  writeFileSync(join(c.home, 'config.json'), JSON.stringify({ orgs: ['o'], maxReviewsPerRun: 2 }));
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  const claim = (n: number, ...more: string[]) => c.run(['pr-lock', 'o', 'o/r', String(n), 's1', ...more]);
  const late = claim(1, '--started', ago(41));
  assert.equal(late.code, 5);
  assert.match(late.json().stop, /^41 minutes into the run/);
  assert.deepEqual([claim(1, '--started', ago(5)).code, claim(2, '--started', ago(5)).code], [0, 0]);
  const full = claim(3, '--started', ago(5));
  assert.equal(full.code, 6);
  assert.match(full.json().full, /^2 reviews are going/);
  assert.equal(claim(2, '--started', ago(5)).code, 0, 'a PR it already holds is not a third');
  assert.equal(c.run(['pr-lock', 'o', 'o/r', '4', 's2', '--started', ago(5)]).code, 0, "another session's PRs don't count");
  assert.equal(c.run(['pr-lock', 'o', 'o/r', '1', 's2']).code, 3);
  c.run(['pr-unlock', 'o', 'o/r', '1', 's1']);
  const next = claim(3, '--started', ago(5));
  assert.deepEqual([next.code, next.calls.length], [0, 0]);
  assert.equal(claim(5).code, 0);
  assert.equal(claim(6, '--started', 'soon').code, 1);
});

test('a scheduled learning round runs at most every so many hours and covers from the last one; a hand one always runs', () => {
  const c = cli();
  const first = c.run(['learn-lock', 'o', 's1', '--every', '3']);
  assert.deepEqual([first.code, first.json().since], [0, null]);
  c.run(['unlock', 'o', 's1', '--learn']);
  const soon = c.run(['learn-lock', 'o', 's2', '--every', '3']);
  assert.equal(soon.code, 3);
  assert.match(soon.json().notDue, /^the last round began at /);
  const hand = c.run(['learn-lock', 'o', 's2']);
  assert.deepEqual([hand.code, 'since' in hand.json()], [0, false]);
  const file = join(c.orgDir, 'learn-round.json');
  const old = new Date(Date.now() - 4 * 3_600_000).toISOString();
  writeFileSync(file, JSON.stringify({ at: old }));
  assert.equal(c.run(['learn-lock', 'o', 's3', '--every', '3']).code, 3, 's2 is still learning');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).at, old, 'a refused round is not recorded');
  c.run(['unlock', 'o', 's2', '--learn']);
  const due = c.run(['learn-lock', 'o', 's3', '--every', '3']);
  assert.deepEqual([due.code, due.json().since], [0, old]);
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
