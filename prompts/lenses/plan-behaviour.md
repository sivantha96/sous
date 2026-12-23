# Lens: does the planned behaviour hold

For a plan, a spec or a design doc: take the rules as written and run concrete cases through them. Give the case and the wrong result it leads to.

- **Statements that must agree.** For each rule, limit, count, enum, state or exception, find every other place that states it: the summary, tables, diagrams, contracts, tests, acceptance checks, sibling plans. Recount every total. Report each pair that cannot both be true, and a summary that drops a condition the detail has.
- **Every state has a result.** For each rule or transition, list the states and rows that can reach it: none, one, many, both at once, blank, archived, suspended, restored, not yet accepted, rows older than the change. Report a case with no result, or two results.
- **A way out of every state.** For each pending, failed, expired or refused state, say what moves it on, what the person sees, and whether that recovery still works when it is reached. Compare the lifetimes of the session, code, link and token a flow uses.
- **Edges.** Work one case just past each limit: midnight and time zones, equal timestamps, a value set twice, one item over the cap, a page whose rows are all filtered out, the largest allowed input.
- **Two actors.** For each read then write, preview then confirm, or queued action, let someone else act in between. Name the lock, version or condition that catches it, and check that status, consent and kill switches are read again right before a paid call, a send or a delete. Two paths that take the same locks take them in one order.
- **Late, lost and repeated.** Deliver each event late, twice, out of order and after its subject changed. Lose the response of each external call, and crash between each pair of writes. Say what is stored and what the retry does.
- **Deletion and retention.** For each promised period, list every copy (files, older object versions, hashes, vendors, emails, archives), name the job and the grant that delete each, and compute the worst case with one missed run. Compare what people are told with what is kept.
- **Alarms.** Run each alarm through a job that stopped, a crash before the metric is written and a failure followed by a good retry.
- **Planned tests.** A correct build passes the test and a wrong one fails it: it names one outcome, not either of two, and puts the fault on the path it runs.

Only these categories; anything else belongs to another lens.
