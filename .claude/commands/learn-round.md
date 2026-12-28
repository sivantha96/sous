---
description: The learning round for one org after a run. Usage: /learn-round <org> <run start time> [owner/repo#n ...]
---

The PRs after the start time are the ones this session reviewed: a hand `/review` passes its one PR. Other sessions may be reviewing other PRs at the same time, so this round looks only at its own. With no PRs given (a scheduled run), it covers every PR since the last such round began, and runs at most every 3 hours.

0. Run `./bin/sous learn-lock <org> ${CLAUDE_SESSION_ID}`, adding `--every 3` when no PRs were given. On exit 3 the round is not due yet (`notDue`) or another session is still learning in this org: stop here with one line; the next round reads these signals too. When it prints a `since` that is not null, use that time as the start time in every step below. Release it with `./bin/sous unlock <org> ${CLAUDE_SESSION_ID} --learn` as this round's last command, even when a step failed.

1. When a review was posted since the start time (by this session, when PRs were given), run the `review-judge` subagent with the org, the start time, the PRs (if given) and the file to write: `~/.sous/tmp/scores-<org>-${CLAUDE_SESSION_ID}.json`. When it writes that file, run `./bin/sous quality <org> <that file>` to log the scores; a review already scored is skipped.
2. Run `./bin/sous retro <org> <start time>`, adding `--session ${CLAUDE_SESSION_ID}` and `--pr <owner/repo#n>` for each PR when PRs were given: the reviews, problems, low review scores, cost and time, and the medians of recent runs, per run and per review.
3. Run the `signal-collector` subagent for the org. Then run `./bin/sous misses <org>` with a Bash timeout of 600000 ms: the points other reviewers caught on a commit Sous reviewed, that Sous did not make and the author fixed. It prints each one once and saves it as a replay case.
4. If the collector replies "no signals", `misses` is empty, the retro has no problems (its `repeats` don't count) and no low scores, and its cost is within 1.5 times the median (per review, `paidTokensPerReview` against `medianPaidTokensPerReview`, when the run posted a review; or there is no median yet), stop with one line: the reviews, the paid tokens and the minutes.
5. Otherwise run the `reflector` subagent for the org, and give it the retro output and the `misses` list.
