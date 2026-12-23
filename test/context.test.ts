import assert from 'node:assert/strict';
import { test } from 'node:test';
import { changedNames, gist, names, relevant, trimBullet } from '../src/context.ts';

test('a comment becomes one line with its point: badges, markup, hidden text and arguments are left out', () => {
  assert.equal(gist('<!-- marker --><img alt="P2" src="x"> **Alarm has no route**  Operators never see it because ...'), 'Alarm has no route');
  assert.equal(gist('this drops the value'), 'this drops the value');
  assert.equal(gist('x'.repeat(300), 10), 'xxxxxxxxxx ...');
  assert.equal(gist(null), '');
});

test('a memory bullet keeps its rule and scope and loses its evidence trail', () => {
  assert.equal(trimBullet('- [scope: a/**] Do x (never y). (count: 2) (evidence: long (nested) trail)'), '[scope: a/**] Do x (never y).');
});

test('changed names come from removed exports and env keys only, so a new name never costs a search', () => {
  assert.deepEqual(changedNames('--- a/x.ts\n-export const oldName = 1;\n+export const newName = 1;\n-API_KEY_NAME=1\n-const local = 2;'), ['oldName', 'API_KEY_NAME']);
});

test('decisions are picked by the words few of them share', () => {
  const files = [['a.md', 'refund ledger rules'], ['b.md', 'service naming'], ['c.md', 'service ports'], ['d.md', 'service logs'], ['e.md', 'service names']].map(([path, text]) => ({ path: path!, text: text! }));
  assert.deepEqual(relevant(files, ['service', 'refund']), [{ path: 'a.md', hits: ['refund'] }]);
});

test('a long list of files is counted by folder, a short one is named', () => {
  assert.equal(names([]), 'none');
  assert.equal(names(['a/b.ts', 'c.ts']), 'a/b.ts, c.ts');
  const many = [...Array.from({ length: 30 }, (_, i) => `packages/ui/src/f${i}.ts`), ...Array.from({ length: 15 }, (_, i) => `apps/hub/src/g${i}.ts`)];
  assert.equal(names(many), '45 files: packages/ui/src (30), apps/hub/src (15)');
});
