import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { cli } from './cli-harness.ts';

const HEAD = 'a'.repeat(40);
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

test('reask posts the CodeRabbit trigger once per commit and says why when it does not', () => {
  const c = cli();
  writeFileSync(join(c.home, 'config.json'), JSON.stringify({ orgs: ['o'] }));
  const profile = join(c.orgDir, 'profile.json');
  const off = c.run(['reask', 'o', 'o/r', '1'], {});
  assert.deepEqual([off.json().asked, off.json().why, off.calls.length], [false, 'this org has no CodeRabbit', 0]);
  writeFileSync(profile, JSON.stringify({ org: 'o', ghAccount: 'me', postingMode: 'post', coderabbit: { login: 'coderabbitai[bot]', checkName: 'CodeRabbit' } }));
  const routes = (noticeMin: number) => ({
    'repos/o/r/pulls/1': { state: 'open', head: { sha: HEAD } },
    'repos/o/r/issues/1/comments': [{ user: { login: 'coderabbitai[bot]' }, body: 'Rate limited by CodeRabbit. Next included review available in 12 minutes.', created_at: ago(noticeMin) }],
    'repos/o/r/pulls/1/reviews': [],
    [`repos/o/r/commits/${HEAD}`]: { commit: { committer: { date: ago(120) } } },
    'POST repos/o/r/issues/1/comments': { id: 9 },
  });
  const early = c.run(['reask', 'o', 'o/r', '1'], routes(5));
  assert.equal(early.json().asked, false);
  assert.match(early.json().why, /^the limit lifts at /);
  assert.ok(!early.calls.some((a) => a.includes('POST')));
  const asked = c.run(['reask', 'o', 'o/r', '1'], routes(20));
  assert.equal(asked.code, 0, asked.err);
  assert.deepEqual(asked.json(), { pr: 'o/r#1', asked: true, head: HEAD });
  assert.equal(asked.calls.filter((a) => a.includes('POST')).length, 1);
  assert.deepEqual(c.events().map((e) => [e.type, e.pr]), [['reasked', 'o/r#1']]);
  assert.equal(JSON.parse(readFileSync(join(c.orgDir, 'reasked.json'), 'utf8'))['o/r#1'], HEAD);
  const again = c.run(['reask', 'o', 'o/r', '1'], routes(20));
  assert.deepEqual([again.json().asked, again.json().why, again.calls.some((a) => a.includes('POST'))], [false, 'already asked for this commit', false]);
  // Draft mode never posts as you.
  writeFileSync(profile, JSON.stringify({ org: 'o', ghAccount: 'me', postingMode: 'draft', coderabbit: { login: 'coderabbitai[bot]', checkName: 'CodeRabbit' } }));
  const draft = cli();
  assert.ok(existsSync(draft.orgDir));
  assert.equal(c.run(['reask', 'o', 'o/r', '2'], routes(20)).json().why, 'posting is paused or in draft mode');
});

test("prtext drops a bot's collapsed boilerplate and keeps a person's details block", () => {
  const c = cli();
  const block = '<details><summary>Prompt for AI Agents</summary>do this</details>';
  const r = c.run(['prtext', 'o', 'o/r', '1'], {
    'repos/o/r/pulls/1': { title: 'Add a thing', body: 'Why.', labels: [] },
    'repos/o/r/issues/1/comments': [
      { user: { login: 'coderabbitai[bot]' }, body: `One finding in a.ts.\n${block}`, created_at: '2026-01-01T00:00:00Z' },
      { user: { login: 'sam' }, body: `logs:\n${block}`, created_at: '2026-01-01T00:00:00Z' },
    ],
    'repos/o/r/pulls/1/reviews': [],
    'repos/o/r/pulls/1/comments': [],
  });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /coderabbitai\[bot\]: One finding in a\.ts\.\n/);
  assert.match(r.out, /sam: logs:\n  <details><summary>Prompt for AI Agents<\/summary>do this<\/details>/);
  assert.match(r.out, /Bot boilerplate removed: 1 collapsed block\(s\)\./);
});
