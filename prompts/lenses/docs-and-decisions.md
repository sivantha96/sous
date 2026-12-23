# Lens: docs and decisions

Does the change contradict a recorded decision or a doc? Did the docs that describe the changed code change in the same PR? A doc that names a file, script or workflow that no longer exists. When docs disagree with each other or with the code and the answer is an owner's decision, the finding is a question for the owner, not a fix.

- **A claim about the code.** For each sentence the change adds or edits about what the code, a setting or a tool does, open that code and compare, above all where it says "all", "only", "never" or "always". A control, channel or setting described as working today exists and is switched on.
- **A fact stated twice.** For each rule, number, list or name the change touches, search for the other places that state it (summaries, tables, diagrams, comments, runbooks, sibling docs) and compare every condition. Recount totals.
- **A procedure.** Run each runbook or guide step in your head, as written, on each platform it names: the tool's defaults, the variables and grants it needs, what the last step left behind, a first run, a partial one, a rollback. Name the step that fails or does harm.
- **The repo's own writing rules**, where the context file lists them.

Only these categories; anything else belongs to another lens.
