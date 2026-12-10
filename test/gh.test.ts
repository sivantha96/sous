import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withRetry, type Gh } from '../src/gh.ts';

const flaky = (fails: number, message = 'dial tcp 1.2.3.4:443: i/o timeout'): Gh & { calls: number } => {
  const gh = (async () => {
    gh.calls++;
    if (gh.calls <= fails) throw new Error(message);
    return 'ok';
  }) as unknown as Gh & { calls: number };
  gh.calls = 0;
  return gh;
};

test('a read that hits a network timeout is retried; a write or another error is not', async () => {
  const read = flaky(2);
  assert.equal(await withRetry(read, [0, 0])(['api', 'repos/o/r/pulls/1']), 'ok');
  assert.equal(read.calls, 3);

  const down = flaky(5);
  await assert.rejects(withRetry(down, [0, 0])(['api', 'x']), /i\/o timeout/);
  assert.equal(down.calls, 3);

  for (const [args, stdin] of [[['api', '-X', 'POST', 'x'], undefined], [['api', 'x', '--input', '-'], '{}'], [['api', 'graphql', '-f', 'query=mutation{x}'], undefined]] as const) {
    const write = flaky(1);
    await assert.rejects(withRetry(write, [0])([...args], stdin));
    assert.equal(write.calls, 1);
  }

  const busy = flaky(1, 'gh: HTTP 503');
  assert.equal(await withRetry(busy, [0, 0])(['api', 'x']), 'ok');
  const broken = flaky(1, 'gh: HTTP 500');
  await assert.rejects(withRetry(broken, [0])(['api', 'x']), /500/);
  assert.equal(broken.calls, 1);

  const notFound = flaky(1, 'HTTP 404');
  await assert.rejects(withRetry(notFound, [0])(['api', 'x']), /404/);
  assert.equal(notFound.calls, 1);
});

test('a dropped local socket, a timed-out read and a failed connect are retried for a read, never for a write', async () => {
  for (const message of ["read tcp 1.2.3.4:5->6.7.8.9:443: read: can't assign requested address", 'read: operation timed out', 'error connecting to api.github.com']) {
    assert.equal(await withRetry(flaky(1, message), [0, 0])(['api', 'x']), 'ok');
    const write = flaky(1, message);
    await assert.rejects(withRetry(write, [0])(['api', '-X', 'POST', 'x']));
    assert.equal(write.calls, 1);
  }
});

test('a gh call with no reply is killed at the time limit and fails as an i/o timeout, which a read retries', async () => {
  const { ghRunner } = await import('../src/gh.ts');
  const { chmodSync, mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'sous-gh-'));
  const stalled = join(dir, 'stalled');
  writeFileSync(stalled, '#!/bin/sh\nsleep 30\n');
  chmodSync(stalled, 0o755);
  const started = Date.now();
  await assert.rejects(ghRunner(process.env, 100, stalled)(['api', 'repos/o/r/pulls/1']), /^Error: gh api repos\/o\/r\/pulls\/1: i\/o timeout \(no reply in 0\.1 s\)$/);
  assert.ok(Date.now() - started < 5000);
  const quick = join(dir, 'quick');
  writeFileSync(quick, '#!/bin/sh\necho ok\n');
  chmodSync(quick, 0o755);
  assert.equal(await ghRunner(process.env, 5000, quick)(['api', 'x']), 'ok\n');
  const timedOut = flaky(1, 'gh api x: i/o timeout (no reply in 120 s)');
  assert.equal(await withRetry(timedOut, [0])(['api', 'x']), 'ok');
  const write = flaky(1, 'gh api -X POST: i/o timeout (no reply in 120 s)');
  await assert.rejects(withRetry(write, [0])(['api', '-X', 'POST', 'x']));
  assert.equal(write.calls, 1);
});
