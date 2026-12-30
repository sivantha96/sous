import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

process.env.SOUS_HOME = mkdtempSync(join(tmpdir(), 'sous-state-'));
const { emptyPr, loadState, saveState } = await import('../src/state.ts');

test('two copies saved in turn keep both changes: a stale copy never wipes a newer save', () => {
  const seed = loadState('o');
  seed.prs['o/r#1'] = { ...emptyPr('h1'), commentIds: [10] };
  seed.prs['o/r#2'] = emptyPr('h2');
  saveState('o', seed);

  const posting = loadState('o');
  const seeing = loadState('o');
  seeing.prs['o/r#1']!.handled.push(20);
  saveState('o', seeing);
  posting.prs['o/r#1'] = { ...posting.prs['o/r#1']!, head: 'h1b', commentIds: [10, 11] };
  posting.prs['o/r#2']!.head = 'h2b';
  saveState('o', posting);

  const now = loadState('o');
  assert.deepEqual(now.prs['o/r#1']!.handled, [20], 'the earlier save survives');
  assert.deepEqual(now.prs['o/r#1']!.commentIds, [10, 11]);
  assert.equal(now.prs['o/r#1']!.head, 'h1b');
  assert.equal(now.prs['o/r#2']!.head, 'h2b');
});

test('a copy that left a PR alone does not write it back', () => {
  const a = loadState('p');
  a.prs['p/r#1'] = emptyPr('x');
  saveState('p', a);
  const stale = loadState('p');
  const fresh = loadState('p');
  fresh.prs['p/r#1']!.head = 'y';
  saveState('p', fresh);
  stale.prs['p/r#9'] = emptyPr('z');
  saveState('p', stale);
  assert.equal(loadState('p').prs['p/r#1']!.head, 'y');
});

test('a bare repo name gets the org as its owner; a full name is kept', async () => {
  const { repoArg } = await import('../src/state.ts');
  assert.equal(repoArg('acme', 'api'), 'acme/api');
  assert.equal(repoArg('acme', 'acme/api'), 'acme/api');
  assert.equal(repoArg('a', 'other/x'), 'other/x');
});

test('a push only one reader read stays owed until a panel reads from where the last one stopped', async () => {
  const { afterReview } = await import('../src/state.ts');
  const now = new Date('2026-01-01T03:00:00Z');
  const panelAt = '2026-01-01T00:00:00Z';
  const reader = (since: string) => ({ since, oneReader: true, panel: false });
  const panel = (since?: string) => ({ ...(since ? { since } : {}), oneReader: false, panel: true });
  const owed = afterReview({ panelAt }, reader('h0'), now);
  assert.deepEqual(owed, { panelAt, owed: { since: 'h0' } });
  assert.deepEqual(afterReview(owed, reader('h1'), now), owed, 'a second push keeps the first start');
  assert.deepEqual(afterReview(owed, panel('h0'), now), { panelAt: now.toISOString(), owed: undefined });
  assert.deepEqual(afterReview(owed, panel(), now).owed, undefined, 'a review of the whole PR settles it');
  assert.deepEqual(afterReview(owed, panel('h1'), now).owed, { since: 'h0' }, 'a panel called in for one push leaves the earlier ones owed');
  assert.deepEqual(afterReview({ panelAt }, { since: 'h0', oneReader: false, panel: false }, now), { panelAt, owed: undefined }, 'a small push owes nothing');
});
