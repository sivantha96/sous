import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gate, unansweredBotComment, type CodeRabbitSignal } from '../src/gate.ts';

const t0 = new Date('2026-11-04T10:00:00Z');
const at = (min: number) => new Date(t0.getTime() + min * 60_000);
const run = (signal: CodeRabbitSignal, opts: { pushedMin?: number; runMin?: number; nowMin: number; enabled?: boolean }) =>
  gate({ enabled: opts.enabled ?? true, signal, pushedAt: at(opts.pushedMin ?? -20), runStartedAt: at(opts.runMin ?? opts.nowMin), now: at(opts.nowMin) });

const reviewing: CodeRabbitSignal = { check: { status: 'in_progress', conclusion: null }, rateLimited: false };
const none: CodeRabbitSignal = { check: null, rateLimited: false };

test('org without CodeRabbit reviews at once', () => {
  assert.deepEqual(run(none, { nowMin: 0, enabled: false }), { action: 'review' });
});

test('CodeRabbit still reviewing: wait, then defer after 15 minutes in one run', () => {
  assert.equal(run(reviewing, { nowMin: 5 }).action, 'wait');
  assert.equal(run(reviewing, { runMin: 5, nowMin: 14 }).action, 'wait');
  assert.equal(run(reviewing, { runMin: 5, nowMin: 18 }).action, 'defer');
});

test('CodeRabbit finished: review', () => {
  assert.deepEqual(run({ check: { status: 'completed', conclusion: 'success' }, rateLimited: false }, { nowMin: 6 }), { action: 'review' });
});

test('rate limited (completed neutral): review with a note', () => {
  const r = run({ check: { status: 'completed', conclusion: 'neutral' }, rateLimited: true }, { nowMin: 2 });
  assert.equal(r.action, 'review');
  assert.match((r as { note: string }).note, /rate limited/);
});

test('never started: wait inside the 30-minute grace, then review with a note', () => {
  assert.equal(run(none, { pushedMin: 0, nowMin: 20 }).action, 'wait');
  const r = run(none, { pushedMin: 0, nowMin: 31 });
  assert.equal(r.action, 'review');
  assert.match((r as { note: string }).note, /did not run/);
});

test('the gate follows a push during the wait and gates the new head', async () => {
  const { pollGate } = await import('../src/gate.ts');
  const heads = ['a', 'b'];
  const checksRead: string[] = [];
  const gh = async (args: string[]): Promise<string> => {
    const path = args.find((x) => x.startsWith('repos/')) ?? '';
    if (/^repos\/o\/r\/commits\/\w+$/.test(path)) return JSON.stringify({ commit: { committer: { date: new Date(Date.now() - 3_600_000).toISOString() } } });
    if (path === 'repos/o/r/pulls/1') return JSON.stringify({ head: { sha: heads.length > 1 ? heads.shift() : heads[0] } });
    const check = /^repos\/o\/r\/commits\/(\w+)\/check-runs/.exec(path);
    if (check) {
      checksRead.push(check[1]!);
      return JSON.stringify({ check_runs: [{ name: 'CodeRabbit', status: check[1] === 'a' ? 'in_progress' : 'completed', conclusion: check[1] === 'a' ? null : 'success', started_at: '2026-01-01T00:00:00Z' }] });
    }
    if (path.startsWith('repos/o/r/issues/1/comments')) return '[]';
    if (path.startsWith('repos/o/r/pulls/1/comments')) return '[[]]';
    throw new Error(`unexpected ${path}`);
  };
  const profile = { org: 'o', ghAccount: 'me', postingMode: 'post' as const, coderabbit: { login: 'coderabbitai[bot]', checkName: 'CodeRabbit' }, knowledgeGraph: null, ruleSources: [], postSuggestions: false, linkHosts: [], skills: [] };
  const r = await pollGate(gh, profile, 'o/r', 1, 'a', new Date(), { sleep: async () => undefined, budgetMs: 60 * 60_000 });
  assert.equal(r.head, 'b');
  assert.equal(r.action, 'review');
  assert.deepEqual(checksRead, ['a', 'b']);
});

test('a head pushed under 15 minutes ago waits to settle, with or without CodeRabbit, then defers', () => {
  const done: CodeRabbitSignal = { check: { status: 'completed', conclusion: 'success' }, rateLimited: false };
  assert.equal(run(done, { pushedMin: 0, nowMin: 6 }).action, 'wait');
  assert.equal(run(none, { pushedMin: 0, nowMin: 6, enabled: false }).action, 'wait');
  assert.deepEqual(run(none, { pushedMin: 0, nowMin: 16, enabled: false }), { action: 'review' });
  assert.deepEqual(run(done, { pushedMin: 10, runMin: 0, nowMin: 14 }), { action: 'defer', reason: 'the author pushed under 15 minutes ago' });
});

test("a bot's unanswered comment on the head holds the review for 30 minutes, then it starts anyway", () => {
  const input = (unansweredAt: Date | null) => gate({ enabled: false, signal: none, pushedAt: at(-60), runStartedAt: at(0), now: at(0), unansweredAt });
  assert.equal(input(at(-10)).action, 'wait');
  assert.equal(input(at(-31)).action, 'review');
  assert.equal(input(null).action, 'review');
  const bot = { id: 1, user: { login: 'b[bot]', type: 'Bot' }, original_commit_id: 'h', created_at: at(-5).toISOString() };
  assert.deepEqual(unansweredBotComment([bot], 'h', 'author'), at(-5));
  assert.equal(unansweredBotComment([bot, { id: 2, in_reply_to_id: 1, user: { login: 'author', type: 'User' } }], 'h', 'author'), null, 'answered');
  assert.equal(unansweredBotComment([{ ...bot, original_commit_id: 'old' }], 'h', 'author'), null, 'an older commit');
  assert.equal(unansweredBotComment([{ ...bot, user: { login: 'sam', type: 'User' } }], 'h', 'author'), null, 'a person');
});
