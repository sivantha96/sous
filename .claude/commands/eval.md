---
description: Replay past PRs and score Sous against what Sivantha said. Never posts. Usage: /eval <org> [sample size] [label]
---

Arguments: $ARGUMENTS (org, then an optional sample size, default all, then an optional label).

1. List the cases: `ls ~/.sous/orgs/<org>/replay/cases/`. With a sample size, take that many, always including the largest cases, so runs stay comparable. Cases whose name ends in `-missed` hold what other reviewers caught and Sous did not (`sous misses` adds them as they happen). Leave them out unless the label asks for them or the accepted baseline had them: a new case moves the score by itself.
2. Run `./bin/sous evalrun <org> <label> --cases <ids,comma-separated> --repeat 3`. It makes one run folder per repeat, each with `run.json` (the cases, engine commit, prompt hash, memory commit), and refuses when the day's eval budget is spent. Every case listed is scored: one that crashes or writes no draft scores zero.
3. For each run folder, and each case in it (up to 3 at a time), read the case JSON, then:
   - `./bin/sous prepare <org> <repo> <number> <head> <base> --replay --before <before> --exclude <me>` (the case's PR has usually merged since; `--replay` keeps its own head and base, plans from them, and leaves out CI, comments made after `before` and every comment by `me`: those are the answers). Run it once per case: the context is the same in every repeat. Never reuse lens or verifier output across repeats: the repeats exist to measure their variance.
   - Run the `lens` subagents as `/review` step 4 does, with the `secondPass` and `missed` passes the plan asks for, then the `verifier`. Save each lens output as `<run folder>/<case id>.lens-<lens>.json` and the verifier's as `<case id>.verified.json`, so the score can tell whether a point was lost in the lenses or in the verifier.
   - Run the `writer` in **dry mode**: it writes the draft to `<run folder>/<case id>.json` and never runs `sous post`, `sous mark` or anything that touches GitHub. Then run the `review-judge` on it as `/review` step 7 does, with `<run folder>/<case id>.check.json` as its check file, and the `writer` once more, still in dry mode, when `rewrite` is not empty.
4. For each case, run the `match-judge` subagent on the case file and its draft, writing `<run folder>/<case id>.judge.json`.
5. Run `./bin/sous tokens --org <org> --label eval` to log the run's token use.
6. Run `./bin/sous score <org> <every run folder of this eval> --label "<label>"`. It averages the repeats before comparing with the baseline and report recall, precision, the nit share, the baseline, each case's `nearByLenses` against `matched` (where points were lost), and any case that scored zero or had no draft. When a second pass ran, also say how many matched points came only from a `-b` id (its own, with no first-pass id in `merged`): that is what the pass is worth.
7. When Sivantha says the run is a fair baseline, run the same score command with `--accept`.

Scoring takes the judge's pairs first, then any finding on the same file (folders optional) within 10 lines. Changing the judge or the matcher changes the numbers, so re-score the baseline run with the new matcher and accept it before comparing.
