# Checklist: SQL and migrations

Read with your lens file when the context names it. Its points count as part of your lens.

- **Nulls.** `NOT IN` over a list or subquery that can hold a null returns no rows. `=` and `<>` never match a null. `COUNT(column)` leaves nulls out; `SUM` over no rows is null.
- **Joins.** A `LEFT JOIN` whose right table is filtered in `WHERE` drops the rows it was meant to keep. A join to a many side counts or sums a row more than once.
- **`UPDATE` and `DELETE`.** No `WHERE`, one that is wider than the change says, or one that forgets the tenant.
- **Locks.** On a table that already holds rows: an index built without `CONCURRENTLY`, a column type change that rewrites the table, a constraint added without `NOT VALID` and a later `VALIDATE`. `CONCURRENTLY` fails inside a transaction, so check how the migration tool runs it.
- **Existing rows.** `NOT NULL` or a unique index added before old rows are filled or cleaned; a backfill that skips rows written while it runs.
- **Old code beside new.** A column or table dropped or renamed while the running version still reads it.
- **Paging and picking.** `LIMIT` with no `ORDER BY`, or an order that ties, so a page repeats or skips a row.
- **Built SQL.** A value joined into the text instead of passed as a parameter.
- **Policies.** A new table with tenant data and no row-level policy where its neighbours have one.

Do not report: a missing index with no query that needs it, keyword case, a lock on a table this same migration creates, or edits a generator made to a snapshot file.
