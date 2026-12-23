import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchArgs, prefetchBase } from '../src/checkout.ts';

test('checkout fetches every branch, pruned, so stacked parents and siblings are current', () => {
  assert.deepEqual(fetchArgs(7), ['fetch', '-q', '--prune', 'origin', 'pull/7/head', '+refs/heads/*:refs/remotes/origin/*']);
});

test('checkout downloads the base copies agents read in one fetch, with the token, and one by one when the server refuses', async () => {
  const at = async (refuse: boolean) => {
    const calls: { args: string[]; token?: string }[] = [];
    const run = async (_: string, args: string[], opts: { env?: NodeJS.ProcessEnv }) => {
      calls.push({ args, token: opts.env?.GH_TOKEN });
      if (refuse && args.includes('fetch')) throw new Error('not our ref');
      return { stdout: args[0] === 'ls-tree' ? '100644 blob aaa1\tAGENTS.md\n100644 blob bbb2\t.claude/agents/x.md\n' : '' };
    };
    await prefetchBase(run, '/clone', 'main', ['AGENTS.md', '.claude'], { GH_TOKEN: 't' });
    return calls;
  };
  const one = await at(false);
  assert.deepEqual(one[0]!.args, ['ls-tree', '-r', 'origin/main', '--', 'AGENTS.md', '.claude']);
  assert.equal(one.length, 2);
  assert.deepEqual([one[1]!.args.slice(-3), one[1]!.token], [['origin', 'aaa1', 'bbb2'], 't']);
  assert.deepEqual((await at(true)).slice(2).map((c) => [c.args.join(' '), c.token]), [
    ['cat-file -p origin/main:AGENTS.md', 't'],
    ['cat-file -p origin/main:.claude/agents/x.md', 't'],
  ]);
});

test("an incremental review reads only files whose own patch changed; a base merge that moves lines changes none", async () => {
  const { changedPatches } = await import('../src/checkout.ts');
  const d = (file: string, at: number, line: string) => `diff --git a/${file} b/${file}\nindex 111..222 100644\n--- a/${file}\n+++ b/${file}\n@@ -${at},1 +${at},1 @@\n-old\n+${line}\n`;
  const before = d('a.ts', 1, 'new') + d('b.ts', 5, 'x');
  const after = d('a.ts', 40, 'new') + d('b.ts', 5, 'y') + d('c.ts', 1, 'z');
  assert.deepEqual(changedPatches(before, after), { changed: ['b.ts', 'c.ts'], unchanged: ['a.ts'] });
});

test('nested convention files load only for the subtree a change touches', async () => {
  const { conventionsFor } = await import('../src/checkout.ts');
  assert.deepEqual(conventionsFor(['AGENTS.md', 'apps/web/AGENTS.md', 'infra/AGENTS.md', 'apps/web/lib/x/AGENTS.md', 'apps/web/lib/x/a.ts'], ['apps/web/lib/x/a.ts']), ['AGENTS.md', 'apps/web/AGENTS.md', 'apps/web/lib/x/AGENTS.md']);
  assert.deepEqual(conventionsFor(['AGENTS.md', 'apps/AGENTS.md'], ['appsx/b.ts']), ['AGENTS.md']);
});

test('generated globs come from linguist-generated and negated CodeRabbit path filters', async () => {
  const { generatedGlobs } = await import('../src/checkout.ts');
  const { matchesGlob } = await import('node:path');
  const globs = generatedGlobs('pnpm-lock.yaml linguist-generated=true\n*.ts text\n', 'reviews:\n  path_filters:\n    - "!infra/vendors/sdks/**"\n    - "src/**"\n');
  assert.deepEqual(globs, ['**/pnpm-lock.yaml', 'infra/vendors/sdks/**']);
  assert.ok(matchesGlob('infra/vendors/sdks/sentry/bin/a.js', globs[1]!));
});

test("a file whose patch changed only because main edited its base side is not new work; a file new to the PR's diff always is", async () => {
  const { changedPatches } = await import('../src/checkout.ts');
  const d = (file: string, context: string) => `diff --git a/${file} b/${file}\nindex 111..222 100644\n--- a/${file}\n+++ b/${file}\n@@ -1,2 +1,2 @@\n ${context}\n-old\n+new\n`;
  const before = d('a.ts', 'as main had it');
  const after = d('a.ts', 'as main has it now') + d('late.ts', 'x');
  assert.deepEqual(changedPatches(before, after, new Set()).changed, ['late.ts']);
  assert.deepEqual(changedPatches(before, after, new Set(['a.ts'])).changed, ['a.ts', 'late.ts']);
  assert.deepEqual(changedPatches(before, after).changed, ['a.ts', 'late.ts']);
});

test('two fetches in one clone never overlap, and one that loses a ref lock is tried once more', async () => {
  const { fetchLocked } = await import('../src/checkout.ts');
  const { mkdtempSync, mkdirSync, existsSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const clone = mkdtempSync(join(tmpdir(), 'sous-fetch-'));
  mkdirSync(join(clone, '.git'));
  let running = 0;
  let most = 0;
  const slow = async () => {
    most = Math.max(most, ++running);
    await new Promise((r) => setTimeout(r, 30));
    running--;
  };
  await Promise.all([fetchLocked(slow, clone, { pollMs: 5 }), fetchLocked(slow, clone, { pollMs: 5 })]);
  assert.equal(most, 1);
  assert.ok(!existsSync(join(clone, '.git', 'sous-fetch.lock')));
  let calls = 0;
  const flaky = async () => {
    if (calls++ === 0) throw Object.assign(new Error('Command failed'), { stderr: "error: cannot lock ref 'refs/remotes/origin/main': is at abc but expected def" });
  };
  await fetchLocked(flaky, clone, { retryMs: 0 });
  assert.equal(calls, 2);
  await assert.rejects(fetchLocked(async () => Promise.reject(new Error('could not read from remote')), clone), /could not read/);
  assert.ok(!existsSync(join(clone, '.git', 'sous-fetch.lock')), 'a failed fetch frees the lock');
});
