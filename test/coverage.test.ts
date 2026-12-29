import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { cli } from './cli-harness.ts';
import { unopened } from '../src/coverage.ts';

test('a file counts as opened when a lens lists or cites it, however it writes the path', () => {
  const files = ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts', 'a.tsx'];
  const lenses = [
    { checked: ['/tree/a.ts', 'b.ts:12-40', 'c.ts (whole file)', 3] },
    { candidates: [{ path: 'x.ts', evidence: [{ path: 'd.ts' }] }] },
  ];
  assert.deepEqual(unopened(files, lenses, '/tree'), ['e.ts', 'a.tsx']);
});

test('sous coverage names the files nobody opened, and no-findings refuses until one more lens read them', () => {
  const c = cli();
  const head = 'a'.repeat(40);
  const drafts = join(c.orgDir, 'drafts');
  const tree = join(c.home, 'cache', 'o', 'r', '.worktrees', '1-aaaaaaaaaaaa');
  for (const d of [drafts, tree]) mkdirSync(d, { recursive: true });
  const put = (name: string, v: unknown) => writeFileSync(join(drafts, `r-1-aaaaaaaaaaaa.${name}.json`), JSON.stringify(v));
  const run = (cmd: string) => c.run([cmd, 'o', 'o/r', '1', head]);
  assert.match(run('coverage').err, /nothing to check/);
  for (const f of ['a.ts', 'b.ts']) writeFileSync(join(tree, f), '');
  // gone.ts is deleted by the PR, so nobody can open it.
  put('reviewed', ['a.ts', 'b.ts', 'gone.ts']);
  put('plan', { risk: 5, lenses: ['correctness', 'pr-hygiene'] });
  put('lens-correctness', { lens: 'correctness', checked: ['a.ts'], candidates: [] });
  put('lens-pr-hygiene', { lens: 'pr-hygiene', checked: [], candidates: [] });
  assert.deepEqual(run('coverage').json(), { filesRead: 2, unopened: ['b.ts'] });
  assert.match(run('no-findings').err, /no lens opened 1 changed file/);
  put('lens-unopened', { lens: 'unopened', checked: ['b.ts'], candidates: [{ id: 'unopened-1' }] });
  assert.match(run('no-findings').err, /unopened raised 1/);
  put('lens-unopened', { lens: 'unopened', checked: ['b.ts'], candidates: [] });
  assert.deepEqual(run('coverage').json(), { filesRead: 3, unopened: [] });
  assert.equal(run('no-findings').code, 0);
});
