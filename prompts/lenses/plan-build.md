# Lens: can this plan be built

For a plan, a spec or a design doc: could a team build it in the order it gives, against the code and the other plans that exist? Work through each check with the documents open side by side.

- **Build order.** For each step, feature and acceptance test, list every route, screen, table, export, flag, fixture and proof it uses. Find the step that delivers each, and check it comes earlier and is named as a wait. Look for two steps that wait on each other, a test that needs a screen built later, a feature exposed before the safeguard it relies on, and an item that moved while its waits, dates or gates did not.
- **Caller and provider agree.** For each function, route, event, component or shared read the plan calls from another document or module, open the provider's own definition (the code, or the sibling plan at its head) and compare the method, arguments, required fields, nullability, variants and result. Check the payload carries every value the consumer shows, decides on or records.
- **Every value has a source.** For each value a step reads, writes, returns or keys on, point to the column, field or step that stores and produces it, on every path in. A value described only in prose has no source.
- **It fits the code that exists.** For each type, enum, schema, column or literal the plan adds or changes, search the code for strict schemas, exhaustive matches, database checks and tests that pin the old shape. Each one that needs an edit is listed in the plan.
- **Wired everywhere.** A new job, permission, env var, upload kind or route is added to every registry, dispatcher, role, cleanup list and client setting that must know it, and an existing gate or database role lets its caller through.
- **Promises delivered.** Each requirement or capability the plan claims has a step, a screen and a route that deliver it.
- **The pinned spec.** The behaviour, conditions and wording match the requirement ids the plan cites, at the spec version it pins.

Only these categories; anything else belongs to another lens.
