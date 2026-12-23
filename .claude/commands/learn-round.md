---
description: The learning round for one org after a run. Usage: /learn-round <org> <run start time> [owner/repo#n ...]
---

The PRs after the start time are the ones this session reviewed: a hand `/review` passes its one PR. Other sessions may be reviewing other PRs at the same time, so this round looks only at its own. With no PRs given, it covers every PR since the start time.

0. Run `./bin/sous learn-lock <org> ${CLAUDE_SESSION_ID}`. On exit 3 another session is still learning in this org: stop here with one line; the next round reads these signals too. Release it with `./bin/sous unlock <org> ${CLAUDE_SESSION_ID} --learn` as this round's last command, even when a step failed.

1. When this session posted a review, run the `review-judge` subagent with the org, the run start time, the PRs (if given) and the file to write: `~/.sous/tmp/scores-<org>-${CLAUDE_SESSION_ID}.json`. When it writes that file, run `./bin/sous quality <org> <that file>` to log the scores; a review already scored is skipped.
2. Run `./bin/sous retro <org> <run start time> --session ${CLAUDE_SESSION_ID}`, adding `--pr <owner/repo#n>` for each PR given: this session's reviews, problems, low review scores, cost and time, and the medians of recent runs, per run and per review.
3. Run the `signal-collector` subagent for the org.
4. If it replies "no signals", the retro has no problems (its `repeats` don't count) and no low scores, and its cost is within 1.5 times the median (per review, `paidTokensPerReview` against `medianPaidTokensPerReview`, when the run posted a review; or there is no median yet), stop with one line: the reviews, the paid tokens and the minutes.
5. Otherwise run the `reflector` subagent for the org, and give it the retro output.
