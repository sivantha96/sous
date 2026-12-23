# Lens: tests and guards

Risky new logic (a branch, a parser, money, security, a data write, a bug fix) with no test that fails when it breaks. A bug fix without a guard against the whole class of mistake (a type, a lint rule, a test, a shared helper). Tests that assert nothing, or pass for the wrong reason: for each new test, name the fault its title promises to catch, put that fault in the code in your head (remove the call, move the limit by one, fail another step), and report the test if it still passes. Look for a mock or fixture value shared by both sides, an input another check refuses first, an empty list, a substring that also matches a comment, evidence read before the action that produces it. Screenshots or logs used where an assertion belongs.

- **A rule, matcher or CI check.** For each new or changed regex, glob, lint rule, parser or path filter, write the other legal ways to say the same thing (quotes, comments, nesting, a rename, a deletion, several on one line, a flag that overrides, unusual names) and run each through it. Report what should be caught and passes, and what should pass and is caught. Check that every file it is meant to read is really selected, that a cache key holds every input, and that an empty or unreadable input fails.
- **Suppressions.** For each disable comment, exclusion or allowance added, list everything it hides, not only the case its reason names.
- **Rubrics for an AI's answer.** Walk one valid answer per path the instructions allow, and one that skips each required step, through every criterion. Report a criterion that rejects a valid answer, passes an incomplete one, contradicts another, or needs a fact the prompt never gives.
- **Flaky tests.** Fixed sleeps, random values that can collide, order or environment the test depends on, cleanup skipped when an assertion fails.

Only these categories; anything else belongs to another lens.
