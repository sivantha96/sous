import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { saveFailedLogs, trimLog, type CheckRun } from '../src/ci-logs.ts';
import { decide } from '../src/guard.ts';

const T = '2026-12-25T10:00:00.1234567Z ';

test('a log ends at its last error, with no timestamps, colours, hidden text or credentials', () => {
  const key = ['-----BEGIN RSA PRIVATE KEY-----', ...Array.from({ length: 200 }, () => 'Q'.repeat(64)), '-----END RSA PRIVATE KEY-----'];
  const lines = ['old', ...Array.from({ length: 300 }, (_, i) => `line ${i}`), ...key, `\x1b[31mghp_${'A'.repeat(36)}\x1b[0m`, 'a\u200Bb', '##[error]exit 1', 'cleanup'];
  const out = trimLog(lines.map((l) => T + l).join('\r\n')).split('\n');
  assert.equal(out.length, 150);
  assert.deepEqual(out.slice(-4), ['[redacted]', '[redacted]', 'ab', '##[error]exit 1']);
});

test('only failed Actions jobs are read, at most three, into files the verifier and writer may not open', async () => {
  const run = (id: number, conclusion: string | null, slug = 'github-actions'): CheckRun => ({ id, name: `job ${id}`, status: 'completed', conclusion, app: { slug } });
  const asked: string[] = [];
  const gh = async (args: string[]) => {
    asked.push(args[1]!);
    if (args[1]!.includes('/3/')) throw new Error('HTTP 410');
    return 'boom';
  };
  const prText = join(mkdtempSync(join(tmpdir(), 'sous-ci-')), 'r-1-abc.pr-text.md');
  const saved = await saveFailedLogs(gh, 'o/r', [run(1, 'success'), run(2, 'failure'), run(9, 'failure', 'sous-o'), run(3, 'failure'), run(4, 'timed_out'), run(5, 'failure')], prText);
  assert.deepEqual(asked, [2, 3, 4].map((id) => `repos/o/r/actions/jobs/${id}/logs`));
  assert.deepEqual(saved.map((s) => [s.name, basename(s.file)]), [['job 2', 'r-1-abc.ci-2.pr-text.md'], ['job 4', 'r-1-abc.ci-4.pr-text.md']]);
  assert.equal(readFileSync(saved[0]!.file, 'utf8'), 'boom\n');
  for (const [agent, ok] of [['lens', true], ['verifier', false], ['writer', false]] as const) assert.equal(decide({ tool_name: 'Read', tool_input: { file_path: saved[0]!.file }, agent_type: agent }).ok, ok, agent);
});
