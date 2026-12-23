import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cli } from './cli-harness.ts';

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
