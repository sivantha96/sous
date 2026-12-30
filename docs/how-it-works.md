# How Sous works

[Back to the README](../README.md)

## Where memory lives

Only the engine lives here. Everything Sous learns lives in `~/.sous` on your machine and is never pushed:

```
~/.sous/
  config.json          orgs to watch, pause switch, reviews per run, the attribution line
  me/                  your voice and habits, the same in every org (local git)
  orgs/<org>/          one org's profile, rules, facts, examples, replay set, events, questions (local git)
  cache/               read-only clones; nothing in them is ever run
```

## Schedules and hand reviews

- **One schedule per org.** `/run <org>` reviews only that org's PRs: those that request your review and your own open PRs (as a comment when Sous posts as you, since GitHub refuses "request changes" on your own PR), so each org gets its own task and interval. `/run` with no org covers every org in one task.
- **No overlap.** `/run` takes a lock on each org it covers (`sous due --lock`), so a run that is still reviewing when the next one starts keeps that org; the next run skips it. The lock is released before the learning round, which has its own. A run that dies leaves the lock, which expires after 90 minutes.
- **Pace.** `maxReviewsPerRun` (default 6) is how many PRs a run reviews at the same time. The next one starts as soon as one is done, up to 40 minutes into the run; `sous pr-lock --started` refuses a claim past either limit. Nothing holds a PR back: not CodeRabbit, not CI, not a recent push. Stacks are reviewed from the bottom, which merges first.
- **Pushes.** Every push is reviewed on the next run. The full panel of lenses reads a PR at most about every 3 hours (`PANEL_GAP_MINUTES` in `src/state.ts`); one lens reads the pushes in between. It can call the full panel in early, and so can asking for your review again. The next panel reads everything since the last one, even when nothing was pushed since, and Sous holds its approval until then.
- **Learning.** A scheduled run's learning round runs at most every 3 hours and covers every run since the last one.
- **What lenses see besides code.** `sous prepare` saves the end of up to 3 failed GitHub Actions logs and up to 5 images from the PR description. Only the lenses may open them: a PR's author controls both.
- **By hand.** `/review <PR link>` reviews one PR now, whether or not it is due and whoever asked for review: it records the request with `sous ask`, which only the main session can run. Its cost and problems go through the same learning round as a scheduled run.
- **Questions.** A run never stops to ask. Its doubts go to `questions.md`, each written with its background first (`prompts/question-format.md`), and `/learn` asks them one at a time.

## Subagents

| Subagent | Model | Job |
|---|---|---|
| `lens` | Sonnet | One lens from `prompts/lenses/`, run in parallel |
| `verifier` | Opus | Re-reads every candidate at the head; drops what it can't prove |
| `writer` | Opus | Writes the review in your voice and runs `sous post` |
| `signal-collector` | Haiku | What changed since the last learning round |
| `match-judge` | Haiku | In `/eval`, pairs your points with Sous findings that make the same point anywhere |
| `reply-judge` | Sonnet, Opus for hard cases | Weighs teammates' replies and reactions, on a push too: checks a claimed fix and confirms it with a reply before resolving, follows up once on what still fails, withdraws, or asks you |
| `review-judge` | Sonnet | Scores each posted review on grounded, clear, actionable and worth a human's time, so the learning round sees weak ones |
| `reflector` | Opus | Reviews the run (problems, tokens and time against recent runs) and the signals: memory edits behind the replay gate, engine fixes for `/learn` to turn into PRs on your yes, questions for you. Skipped when a run had no signals, no problems and a normal cost |

## Rules this code enforces

- A review never approves: `APPROVE` is not a value the review type can hold, and `postReview` refuses it at run time. The only approval comes from `settle` in `src/approvals.ts`, decided from every person's check by code, never by the model.
- Requests changes for any critical or major finding; minors and nits only comment.
- Every comment opens with a severity badge, CRITICAL, HIGH (major), MEDIUM (minor) or MINOR (nit, suggestion), and a short title, and its fix is folded. The review body stays empty unless there is a point about the PR itself or part of it was not read. `src/comment.ts` draws all of it from the images in `assets/severity/`; the writer only supplies words.
- A draft with findings posts only after the review-judge has read it. It sends back a comment that is unclear, or that says more than its quotes show, for one rewrite. It can't drop one.
- A one-click suggestion replaces exactly the lines it quotes from the diff, 10 at most, and adds no link, secret or invisible character. Otherwise `sous post` refuses it.
- Paused orgs and orgs in draft mode get pending reviews.
- Dismisses only its own reviews: posted by your account or the org's bot, carrying the Sous marker, and recorded in state.
- Text that fails the voice lint is never posted.
- Memory bullets under `candidates/`, or marked `(trust: teammate)`, rank below the lead's rules and never override one. A teammate's candidate becomes a rule only after you say yes in `questions.md`.
- Every comment, reply and dismissal passes `src/outbound.ts` first. Any of these is refused: a name from another watched org, the canary line `sous` keeps at the top of every memory file, a link outside `github.com/<org>/` and the profile's `linkHosts`, or a link with a query string.
- `sous post` posts only to an open PR in a watched org that asks for your review (by name, or through a team you are in), that you asked Sous to review by hand, or that Sous reviewed before.
- `.claude/settings.json` blocks agents from writing to GitHub except through `sous`.
