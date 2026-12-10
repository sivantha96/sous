import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

process.env.SOUS_HOME = mkdtempSync(join(tmpdir(), 'sous-heartbeat-'));
const { takeLock } = await import('../src/state.ts');

test("a working session's heartbeat keeps its locks past the lock time; a dead session's still expire, and nobody refreshes another's", async () => {
  const { prLockHolder, takePrLock, touchLocks } = await import('../src/state.ts');
  const t0 = new Date('2026-11-06T10:00:00Z');
  const after = (min: number) => new Date(t0.getTime() + min * 60_000);
  assert.ok(takeLock('beat', 'a', t0).ok);
  assert.ok(takePrLock('beat', 'beat/r#1', 'a', t0).ok);
  assert.deepEqual(touchLocks('beat', 'beat/r#1', 'b', after(70)), { run: false, pr: false }, "b never refreshes a's locks");
  assert.deepEqual(touchLocks('beat', 'Beat/R#1', 'a', after(80)), { run: true, pr: true });
  assert.equal(takeLock('beat', 'b', after(100)).ok, false);
  const refused = takePrLock('beat', 'beat/r#1', 'b', after(100));
  assert.deepEqual([refused.ok, !refused.ok && refused.heldBy], [false, 'a']);
  assert.equal(prLockHolder('beat', 'beat/r#1', after(100)), 'a');
  assert.equal(prLockHolder('beat', 'beat/r#1', after(171)), null, 'no heartbeat for 90 minutes: free again');
  assert.equal(prLockHolder('beat', 'beat/r#9', t0), null);
  assert.ok(takeLock('beat', 'b', after(171)).ok, 'the crash fallback is kept');
  assert.ok(takePrLock('beat', 'beat/r#1', 'b', after(171)).ok);
  assert.deepEqual(touchLocks('beat', null, 'b', after(172)), { run: true, pr: false });
  assert.deepEqual(touchLocks('none', 'none/r#1', 'a', t0), { run: false, pr: false }, 'no lock: nothing is created');
});
