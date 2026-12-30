# Commands

[Back to the README](../README.md)

Run each as `./bin/sous <command>` from this repo. You need only a few by hand: `init`, `org add`, `app`, `pause` and `resume`. The rest are what the review runs.

| Command | Does |
|---|---|
| `sous init` | Creates `~/.sous`, where everything Sous learns is kept |
| `sous org add <org>` | Watches an org and marks the open PRs you already reviewed as seen. `--draft` keeps reviews pending; `--account` picks the GitHub account |
| `sous due` | Finds PRs due in every org (or one with `--org`), and lists them in the order to review: replies, pushes, then new PRs, each stack from the bottom. No model tokens. A PR is due when it is new, was pushed, has replies on Sous's threads, or was re-requested by someone else after Sous's last review with no push (`REREQUESTED`). An org whose gh account can't sign in is listed as `blocked`; a PR that errors is listed as skipped, and the rest still run. With `--lock <session>`, an org another run holds is listed as `locked` |
| `sous app` | `create` registers the org's shared GitHub App; `join` stores your key for it in the Keychain and checks the installation. A person runs both |
| `sous ask` | Records a hand review, so `sous post` may post on a PR that never asked for you. Main session only |
| `sous unlock` | Releases the run lock `sous due --lock` took, when the given session holds it; `--learn` releases the learning round's lock |
| `sous learn-lock` | Claims an org's learning round, which runs after the run lock is free so it never holds up the next run. `--every <hours>` refuses it when the last one began less than that long ago |
| `sous headcheck` | Whether a PR still sits at the head a review read, and which of its files a push changed since. A push never stops a review: `sous post` comments on the head that was read (or the new one after a force push) and leaves the changed files to the next run |
| `sous checkout` | Read-only worktree of a PR head, without `.claude/`, `.mcp.json` and other AI-config paths (their changes are reviewed from the diff, their base copies read with `git show`). Also lists added lines that carry invisible or bidi characters (`hiddenCharacters`) |
| `sous prtext` | The PR's title, body, reviews and comments with HTML comments and invisible characters removed, for the lenses' `.pr-text.md`. The guard keeps the verifier and writer from reading that file |
| `sous owners` | Changed paths whose CODEOWNERS owners (from the base branch, last match wins) nobody asked to review |
| `sous skills` | The installed Claude Code skills the org profile lists (`skills`: name and paths) that match the PR's paths, with each SKILL.md |
| `sous prepare` | Everything a review needs before its first subagent, in one call: checkout, plan, linked code, the PR's words and the context file the lenses read (points already raised, CI, base-branch rules, matching decisions and memory, sibling PRs, who uses what changed). No model tokens |
| `sous noise` | Prints which paths are lockfiles or generated output |
| `sous plan` | Risk score, drivers, lenses (the `breaker` attacker past the core tier, two plan lenses for plans and specs, one `light` lens for a small low-risk change or, with `--one-reader`, for a push between two full panels), the missed pass, the lenses a risky PR runs twice (`secondPass`), file order, and whether the description says how the change was tested (no model call) |
| `sous memory` | Memory bullets for a PR, by scope, by the changed files they cite and by the names the diff touches, ranked; `sous memory hits <org>` shows when each bullet last drove a posted finding |
| `sous facts` | Checks cited facts against the repo: stale (file changed since the pinned commit) or gone; `--pin` records commits, `--retire` removes facts whose files are gone |
| `sous links` | Freezes code the PR body and linked issues point to, pinned to a commit; never copies private code into a public repo review |
| `sous post` | The only way a review leaves the machine. Adopts an earlier post on the same head; checks every anchor, evidence and counter-evidence quote against the real files (moving a miscounted line within 3, completing a shortened path); drops points Sous already made; allows one `--repair` limited to line, side, path and quote; refuses a draft the review-judge has not checked; posts inline comments only, on added or removed lines, with the attribution and marker; COMMENT or REQUEST_CHANGES, never APPROVE (only the vote count approves); gives back your review request |
| `sous decisions` | Fails unless every lens candidate id has exactly one verifier decision, every kept finding has counter-evidence, and every sentence a finding quotes from the PR's description is really there |
| `sous no-findings` | Stands in for the verifier when no lens raised anything: checks that every planned lens finished and no earlier finding is open, then writes the result `sous mark` needs. No model tokens |
| `sous coverage` | The changed files no lens says it opened, for one more lens (`unopened`) to read, and the number that were. No model tokens |
| `sous mark` | Records a head reviewed with nothing to post; needs the verifier result (`--verified`) |
| `sous dismiss` | Dismisses a request-changes review, only one Sous wrote |
| `sous leak-check` | Fails when text bound for git names anything from local org memory |
| `sous reply` / `resolve` | Replies in, or resolves, a thread Sous started; refuses any other thread |
| `sous seen` | Marks teammate replies and reactions as judged |
| `sous status` | Sous's reviews, blocking reviews and findings on one PR |
| `sous head` | A PR's head and base shas and its state, and none of its text: the one PR read a reviewer that never sees the PR's words may make |
| `sous replay build` | Builds replay cases from your past reviews in an org |
| `sous misses <org>` | Points another reviewer raised on a commit Sous reviewed, that Sous did not make and the author fixed. Prints each once for the learning round, with whether the lenses or the verifier lost it, and saves it as a replay case. `--days` sets how far back it looks (7). No model tokens |
| `sous evalrun` | Starts an eval: one run folder per repeat with the cases, engine commit, prompt hash and memory commit; refuses past the daily budget (`evalBudgetPerDay`), and without `--yes`, naming the tokens it would take, so you agree first |
| `sous evalleft` | Eval runs that were cut off, what each case still needs and about what finishing costs; `stale` when the prompts have changed since |
| `sous score` | Scores eval runs: every listed case counts (a missing draft scores zero), repeats are averaged and compared with the last accepted score of the same cases, and each case shows points lenses came near against points kept; `--gate` fails on a drop, `--accept` sets the baseline and refuses an unfinished run |
| `sous bench import` | Turns a benchmark file you supply (Sous's own shape, or AACR-Bench's `dataset.json`) into cases in a separate `bench` org |
| `sous tokens` | Token use and running time per subagent and model for a session, from Claude Code transcripts; `--org` logs it |
| `sous retro` | The last run for the learning round: its reviews, problems (refusals, skips, blocks), low review scores, paid tokens and minutes, next to the median of the 10 runs before it. `--session` and `--pr` keep it to one session when several run at once. No model tokens |
| `sous summary` | The run's last message: one row per PR it touched, linked, with the comments, replies and resolved threads Sous posted. No model tokens |
| `sous pr-lock` / `pr-unlock` | One Sous review of a PR at a time: a run skips a PR a hand `/review` holds, and the other way round. Expires after 90 minutes. `--started` also holds a run to its 40 minutes and to `maxReviewsPerRun` at a time |
| `sous focus <org> <session>` / `--clear` | Points the guard at the one org a session reviews: nothing in it, subagents included, may read, write or query another org's memory, clones or repos |
| `sous quality` | Logs the review-judge's scores after checking each one is there and from 1 to 5. No model tokens |
| `sous stagekey` | Cache key for one eval stage (same head, prompts and memory, same key), so reruns reuse it |
| `sous stats` | Reviews, findings, refusals, drops, replies, average review scores, cycle time (opening to first review, review to merge) and tokens; `/stats` answers questions from it |
| `sous pause [org]` / `resume [org]` | Stops posting; reviews become pending drafts |
