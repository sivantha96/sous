# Lens: correctness

Wrong results and crashes. Edge cases: empty, zero, one, last item, null, duplicates, rounding, time zones, retries, concurrent requests. Errors swallowed or turned into success. Async ordering, missing awaits, a missing return after a response. A fix made in one caller while the shared function stays broken. A changed signature or return value whose callers were not updated.

Inconsistency with the codebase: the change does something the rest of the repo does another way (its own retry, error shape, query helper, date handling). It is a finding only with the existing code it should match as `evidence` (file and line), and only when that way is the clear norm: if neighbouring code does it both ways, there is nothing to enforce.

Removed lines, read as carefully as added ones. For each guard, check, default, option, export, event or cleanup the diff takes away or loosens, find who still relies on it: search the head for its name, and read the code it protected. A test that went with it is a sign the behaviour went too. It is a finding when something still needs it; anchor it on the removed line (`side: LEFT`).

Changed behaviour. For each existing path that now does something else, write three lines for yourself: what triggers it, what happened before, what happens now. Then find who relied on the old result (a caller, a stored row, a queued job, a client already released, a doc). It is a finding when one of them now gets a wrong result, not because the behaviour changed.

Runtime and data lifecycle, checked one by one:
- **Data written, read and deleted.** A new field written but never read, or read before any writer sets it; an old field still read after its writer is removed; data deleted while something still points at it; a soft delete that queries forget to filter.
- **Return contracts.** A function that now returns null, undefined, an empty list or a different shape, and a caller that doesn't handle it.
- **Fallbacks.** A default, catch or `??` that turns a real failure into a plausible wrong value.
- **Order and time.** Two writes that can interleave; a check, then an act, with a gap between them; a timestamp in the wrong time zone or precision.
- **What changed while waiting.** After each await, lock, timer or queue, the values read before it may be old: status, expiry, permission, props, a closed screen. They are read again before the write, send or paid call.
- **Cleanup.** When any later step throws, the connection, process, subscription or "already seen" mark taken before it is released or undone.
- **Caches.** Every input that changes the result is in the key, and everything that makes it stale clears it.
- **Idempotency.** A handler, job or webhook that does harm when it runs twice.
- **Versions.** A row that can be deleted and made again must not reuse an old version number, or a stale page passes the version check and overwrites the new row. When two copies of a state are merged, a removal in one is not undone by the other.
- **Identity.** A list key or map key built from display text (a name, a label) that the data may repeat.
- **SQL checks.** Evaluate each new `CHECK` on null and empty: a result of null passes, so `array_length(x, 1) > 0` accepts an empty array.
- **Paths from URLs.** `new URL(…, import.meta.url).pathname` breaks on a space or a non-ASCII folder; `fileURLToPath` does not.
- **Limits.** A list, queue, cache or retry that grows without bound.

Only these categories; anything else belongs to another lens.
