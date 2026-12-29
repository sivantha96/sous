import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { benchItems } from '../src/bench.ts';
import { buildDenylist } from '../src/leak.ts';
import { cli } from './cli-harness.ts';

const BASE = 'b'.repeat(40);
const HEAD = 'a'.repeat(40);
const row = (over: object = {}) => ({ pr_url: 'https://github.com/x/y/pull/7', pr_source_commit: BASE, pr_target_commit: HEAD, note: 'wrong unit', path: 'a.cpp', side: 'right', from_line: 3, to_line: 5, category: 'Code Defect', label: 1, ...over });

test('AACR-Bench rows become one item a PR, with its target commit as the head, and no wrong or style comments', () => {
  const rows = [row(), row({ to_line: null, note: 'second' }), row({ label: 0 }), row({ category: 'Maintainability and Readability' }), row({ side: 'left' })];
  const want = [{ repo: 'x/y', number: 7, head: HEAD, base: BASE, comments: [{ path: 'a.cpp', line: 5, body: 'wrong unit' }, { path: 'a.cpp', line: 3, body: 'second' }] }];
  assert.deepEqual(benchItems(JSON.stringify(rows)), want);
  assert.deepEqual(benchItems(rows.map((r) => JSON.stringify(r)).join('\n')), want, 'one object per line reads the same');
});

test('a benchmark item with an unsafe repo, head or base is refused', () => {
  const ok = { repo: 'x/y', number: 1, head: HEAD, base: 'main', comments: [] };
  assert.equal(benchItems(JSON.stringify([ok])).length, 1);
  for (const bad of [{ repo: '../../x' }, { repo: 'x/..' }, { head: 'main' }, { base: '--upload-pack=x' }, { number: '1' }]) assert.throws(() => benchItems(JSON.stringify([{ ...ok, ...bad }])), /not a benchmark PR/);
});

test('bench import makes an org prepare can use, and its name never blocks a comment', () => {
  const c = cli();
  writeFileSync(join(c.home, 'config.json'), JSON.stringify({ orgs: ['o'] }));
  const file = join(c.home, 'dataset.json');
  writeFileSync(file, JSON.stringify([row()]));
  const r = c.run(['bench', 'import', file]);
  assert.equal(r.code, 0, r.err);
  const org = join(c.home, 'orgs', 'bench');
  assert.equal(JSON.parse(readFileSync(join(org, 'profile.json'), 'utf8')).ghAccount, 'me');
  assert.deepEqual(readdirSync(join(org, 'replay', 'cases')), ['y-7-aaaaaaaaaaaa.json']);
  assert.ok(!buildDenylist(c.home).includes('bench'));
});
