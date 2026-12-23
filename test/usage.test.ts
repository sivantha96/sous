import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeUsage, usageByModel } from '../src/usage.ts';

test('usage sums per model and counts a streamed reply once', () => {
  const line = (id: string, model: string, out: number) => JSON.stringify({ message: { id, model, usage: { input_tokens: 2, output_tokens: out, cache_read_input_tokens: 100, cache_creation_input_tokens: 10 } } });
  const u = usageByModel([line('m1', 'claude-haiku-5-5', 5), line('m1', 'claude-haiku-5-5', 5), line('m2', 'claude-opus-5-5', 50), '{"type":"user"}', 'not json'].join('\n'));
  assert.deepEqual(u['claude-haiku-5-5'], { input: 2, output: 5, cacheRead: 100, cacheWrite: 10, calls: 1 });
  assert.equal(u['claude-opus-5-5']!.output, 50);
  assert.equal(mergeUsage({}, u)['claude-opus-5-5']!.calls, 1);
});

test('subagent logs include the ones a Workflow ran', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { subagentLogs } = await import('../src/usage.ts');
  const dir = mkdtempSync(join(tmpdir(), 'sous-usage-'));
  mkdirSync(join(dir, 'workflows', 'wf_1'), { recursive: true });
  for (const f of ['agent-a.jsonl', 'agent-a.meta.json', 'workflows/wf_1/agent-b.jsonl', 'workflows/wf_1/agent-b.meta.json']) writeFileSync(join(dir, f), '');
  assert.deepEqual(subagentLogs(dir).map((p) => p.slice(dir.length + 1)).sort(), ['agent-a.jsonl', 'workflows/wf_1/agent-b.jsonl']);
  assert.deepEqual(subagentLogs(join(dir, 'missing')), []);
});

test('an agent ran from its first to its last timestamp; lines without one are skipped', async () => {
  const { spanSeconds } = await import('../src/usage.ts');
  const at = (t: string) => JSON.stringify({ type: 'assistant', timestamp: t });
  assert.equal(spanSeconds([at('2026-11-05T10:00:00Z'), '{"type":"session-owner"}', 'not json', at('2026-11-05T10:02:30Z')].join('\n')), 150);
  assert.equal(spanSeconds(at('2026-11-05T10:00:00Z')), 0);
  const inherited = JSON.stringify({ type: 'attachment', timestamp: '2026-11-05T09:00:00Z' });
  assert.equal(spanSeconds([inherited, at('2026-11-05T10:00:00Z'), at('2026-11-05T10:01:00Z')].join('\n')), 60, "a subagent's first line carries the session's start");
});

test('a floor costs only what came after it, so a second review in one session is counted alone', async () => {
  const { spanSeconds, usageByModel } = await import('../src/usage.ts');
  const reply = (id: string, t: string) => JSON.stringify({ timestamp: t, message: { id, model: 'claude-opus-5-5', usage: { input_tokens: 10, output_tokens: 1 } } });
  const log = [reply('a', '2026-11-05T10:00:00Z'), reply('b', '2026-11-05T10:05:00Z'), reply('c', '2026-11-05T14:00:00Z'), reply('d', '2026-11-05T14:10:00Z')].join('\n');
  const floor = Date.parse('2026-11-05T14:00:00Z');
  assert.equal(spanSeconds(log, floor), 600);
  assert.equal(usageByModel(log, floor)['claude-opus-5-5']!.input, usageByModel(log)['claude-opus-5-5']!.input / 2);
});

test('transcripts sit under the config dir, one folder per working directory', async () => {
  const { projectsDir } = await import('../src/usage.ts');
  assert.equal(projectsDir('/h/me/sous', '/h/me/.claude-work'), '/h/me/.claude-work/projects/-h-me-sous');
});

test('time with every transcript idle is sleep: it is left out of each span it falls inside, and a busy subagent means no sleep', async () => {
  const { gapSeconds, sleepGaps, spanSeconds } = await import('../src/usage.ts');
  const at = (min: number) => JSON.stringify({ timestamp: new Date(Date.UTC(2026, 11, 1, 10, min)).toISOString() });
  const main = [at(0), at(5), at(125), at(130)].join('\n');
  const before = [at(1), at(4)].join('\n');
  const across = [at(3), at(126)].join('\n');
  const gaps = sleepGaps([main, before, across]);
  assert.equal(gapSeconds(gaps), 120 * 60);
  assert.equal(spanSeconds(main, undefined, gaps), 10 * 60);
  assert.equal(spanSeconds(before, undefined, gaps), 3 * 60, 'a span the sleep is outside of keeps its length');
  assert.equal(spanSeconds(across, undefined, gaps), 3 * 60);
  assert.equal(spanSeconds(main), 130 * 60);
  // A subagent working through the main session's wait: nothing slept.
  const busy = Array.from({ length: 13 }, (_, i) => at(5 + i * 10)).join('\n');
  assert.deepEqual(sleepGaps([main, busy]), []);
  // A step of 12 minutes is a long command, not sleep.
  assert.deepEqual(sleepGaps([[at(0), at(12)].join('\n')]), []);
  assert.equal(gapSeconds(sleepGaps([[at(0), at(13)].join('\n')])), 13 * 60);
});
