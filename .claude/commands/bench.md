---
description: Check Sous's general bug-finding on a public benchmark slice. Usage: /bench <benchmark.json>
---

A replay of your own reviews measures how well Sous fits you. A public benchmark measures whether it finds real bugs at all, independent of you. Run this occasionally, not on every change.

1. You supply the benchmark file: public PRs with their golden comments, as `[{ repo, number, head, base, comments: [{ path, line, body }] }]`, or the `dataset.json` of [AACR-Bench](https://huggingface.co/datasets/Alibaba-Aone/aacr-bench) (Apache-2.0) as it is. Sous never downloads benchmark data itself.
2. Run `./bin/sous bench import <benchmark.json>`. The cases land in a separate `bench` org folder, apart from any real org's memory. From AACR-Bench it leaves out comments marked wrong and those about maintainability and style. Many of the rest were written by a model and then checked by people, so read the numbers as a trend.
3. Run `/eval bench 5 "<label>"` against those cases: 5 cases, three times each, is the whole daily eval budget (`evalBudgetPerDay`). Use only the base voice and lenses; never load an org's memory for a benchmark.
4. Report recall and precision beside the org's own replay scores. Never gate rule changes on the benchmark.
