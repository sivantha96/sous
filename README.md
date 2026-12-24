# Sous

A PR reviewer that reviews the way you do and learns from every review. It runs on your machine with your own Claude subscription, and posts as your org's shared bot or from your own GitHub account.

Only the engine lives here. Everything Sous learns lives in `~/.sous` on your machine and is never pushed:

```
~/.sous/
  config.json          orgs to watch, pause switch, reviews per run, the attribution line
  me/                  your voice and habits, the same in every org (local git)
  orgs/<org>/          one org's profile, rules, facts, examples, replay set, events, questions (local git)
  cache/               read-only clones; nothing in them is ever run
```

## Setup

You need:
- [Claude Code](https://code.claude.com/docs/en/setup), signed in with your own subscription. Scheduled reviews also need the desktop app.
- Node 26 or newer, `git`, and the [GitHub CLI](https://cli.github.com).
- A GitHub account that can read the org's repos.
- macOS, for the shared bot: its key is kept in the Keychain.

### 1. Install

```bash
gh auth login
git clone https://github.com/sivantha96/sous.git
cd sous
./bin/sous init
```

Sous needs no packages to run. `pnpm install` is only for working on Sous itself (`pnpm check`).

### 2. Add your org, as drafts

```bash
./bin/sous org add <org> --draft
```

In draft mode a review stays pending on the PR, where only you can see it. If you use several GitHub accounts, sign in to each with `gh auth login` and add `--account <gh login>` to say which one reads this org.

### 3. Try one review

Run `claude` in this folder and accept the trust prompt: without it, Claude Code ignores Sous's guard and sandbox. Then:

```
/review https://github.com/<org>/<repo>/pull/<number>
```

Open the PR to read the pending review, then submit it or delete it. GitHub allows one pending review per person on a PR.

### 4. Join the org's bot

Skip this to post from your own account. Otherwise:

- **First person in the org:** an org owner follows [One shared bot per org](#one-shared-bot-per-org) to create it.
- **Everyone after that:** ask the owner for the App ID and a private key of your own, then run this and delete the file:

  ```bash
  ./bin/sous app join <org> --id <app id> --key <file.pem>
  ```

### 5. Go live

In `~/.sous/orgs/<org>/profile.json`, change `"postingMode"` from `"draft"` to `"post"`. To stop posting at any time, run `./bin/sous pause <org>`: reviews become pending drafts again.

### 6. Review on a schedule

In the Claude Code desktop app, create a scheduled task for each org with this folder as its working directory, the prompt `/run <org>`, and an hourly schedule. Never run it more often than once an hour: a run keeps taking the next due PRs until none is left or 40 minutes have passed. Runs happen only while your computer is awake and the app is open.

A run reviews your own open PRs and those that request your review, by name or through a team you are in. For any other PR, use `/review`.

### After setup

- Run `/learn` now and then. Sous asks what it was unsure about, and your answers become its rules.
- Your voice starts neutral. Sous learns it from your own review comments and your edits to its comments.
- To update, run `git pull` in this folder. Everything Sous has learned is in `~/.sous`, so an update never touches it.

## One shared bot per org

Without an App, Sous posts from your own GitHub account. With one, reviews, replies and checks come from the org's bot, and everyone in the org shares it, each running their own Sous with their own Claude login, voice and memory. Your account still finds and reads the PRs, and resolves threads.

1. An org owner, with steps 1 and 2 of the setup done, runs `./bin/sous app create <org>` once, presses Create on GitHub, installs the App on the repos it should review, then runs the `sous app join` line it prints. Sous can't post on a repo the App isn't installed on.
2. Give the bot its picture: on the App's settings page (`https://github.com/organizations/<org>/settings/apps/<app slug>`), under **Display information**, upload `assets/logo.png`. GitHub has no API for this.
3. To let the bot approve PRs in a repo, add `.github/sous.json` to its default branch (see **Approvals** below).
4. For each teammate, the owner generates one more private key on the App's settings page. The teammate runs `./bin/sous app join <org> --id <app id> --key <file.pem>`, then deletes the file. When someone leaves, delete their key.

The key is kept in the macOS Keychain. The guard refuses every agent the commands that read it, and `sous` trades it for a token that reaches one repo for an hour.

- **Checks.** Each person's Sous has its own check, `Sous (<gh account>)`: in progress while it reviews, then failed (a critical or high finding is open), neutral (comments only, or held for an open question) or passed. A review that stops early is cancelled, by the next run at the latest.
- **Approvals.** Each person's check is their vote, and code combines the votes into the bot's one review. Any failed check requests changes at once. While a check runs, nothing is approved; one with no news for 90 minutes counts as no vote. Once every Sous has passed the latest commit, the bot dismisses each of its blocks and approves only when all of these hold: everyone whose Sous voted on an earlier commit has passed the latest one; no Sous thread is unresolved and no question holds a finding; no protected path changed; and `.github/sous.json` on the base branch allows it. Otherwise it lifts the blocks and does not approve. Each Sous writes its own vote before it reads the others, so two finishing together cannot both miss the approval. Green CI is not required.

  ```json
  { "approve": true, "protected": [".github/workflows/**", "**/migrations/**", "**/auth/**"] }
  ```

  No file means no approvals. `.github/sous.json` itself is always protected.
- **Several at once.** Two people's Sous may review one PR at the same time. Each comment ends with whose Sous wrote it, each Sous dismisses only its own reviews, and a point one already posted is not posted again.
- **Drafts.** A paused org, or one in draft mode, still gets pending reviews under your account, and no check.

## Schedules and hand reviews

- **One schedule per org.** `/run <org>` reviews only that org's PRs: those that request your review and your own open PRs (as a comment when Sous posts as you, since GitHub refuses "request changes" on your own PR), so each org gets its own task and interval. `/run` with no org covers every org in one task.
- **No overlap.** `/run` takes a lock on each org it covers (`sous due --lock`), so a run that is still reviewing when the next one starts keeps that org; the next run skips it. The lock is released before the learning round, which has its own. A run that dies leaves the lock, which expires after 90 minutes.
- **Pace.** `maxReviewsPerRun` (default 6) is how many PRs a run reviews at the same time. The next one starts as soon as one is done, up to 40 minutes into the run; `sous pr-lock --started` refuses a claim past either limit. Nothing holds a PR back: not CodeRabbit, not CI, not a recent push. Stacks are reviewed from the bottom, which merges first.
- **Learning.** A scheduled run's learning round runs at most every 3 hours and covers every run since the last one.
- **By hand.** `/review <PR link>` reviews one PR now, whether or not it is due and whoever asked for review: it records the request with `sous ask`, which only the main session can run. Its cost and problems go through the same learning round as a scheduled run.
- **Questions.** A run never stops to ask. Its doubts go to `questions.md`, each written with its background first (`prompts/question-format.md`), and `/learn` asks them one at a time.

## Commands

| Command | Does |
|---|---|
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
| `sous plan` | Risk score, drivers, lenses (the `breaker` attacker past the core tier, two plan lenses for plans and specs, one `light` lens for a small low-risk change), the missed pass, file order, and whether the description says how the change was tested (no model call) |
| `sous memory` | Memory bullets for a PR, by scope and by the names the diff touches, ranked; `sous memory hits <org>` shows when each bullet last drove a posted finding |
| `sous facts` | Checks cited facts against the repo: stale (file changed since the pinned commit) or gone; `--pin` records commits, `--retire` removes facts whose files are gone |
| `sous links` | Freezes code the PR body and linked issues point to, pinned to a commit; never copies private code into a public repo review |
| `sous post` | The only way a review leaves the machine. Adopts an earlier post on the same head; checks every anchor, evidence and counter-evidence quote against the real files (moving a miscounted line within 3, completing a shortened path); drops points Sous already made; allows one `--repair` limited to line, side, path and quote; posts inline comments only, on added or removed lines, with the attribution and marker; COMMENT or REQUEST_CHANGES, never APPROVE (only the vote count approves); gives back your review request |
| `sous decisions` | Fails unless every lens candidate id has exactly one verifier decision and every kept finding has counter-evidence |
| `sous no-findings` | Stands in for the verifier when no lens raised anything: checks that every planned lens finished and no earlier finding is open, then writes the result `sous mark` needs. No model tokens |
| `sous mark` | Records a head reviewed with nothing to post; needs the verifier result (`--verified`) |
| `sous dismiss` | Dismisses a request-changes review, only one Sous wrote |
| `sous leak-check` | Fails when text bound for git names anything from local org memory |
| `sous reply` / `resolve` | Replies in, or resolves, a thread Sous started; refuses any other thread |
| `sous seen` | Marks teammate replies and reactions as judged |
| `sous status` | Sous's reviews, blocking reviews and findings on one PR |
| `sous head` | A PR's head and base shas and its state, and none of its text: the one PR read a reviewer that never sees the PR's words may make |
| `sous replay build` | Builds replay cases from your past reviews in an org |
| `sous evalrun` | Starts an eval: one run folder per repeat with the cases, engine commit, prompt hash and memory commit; refuses past the daily budget (`evalBudgetPerDay`) |
| `sous score` | Scores eval runs: every listed case counts (a missing draft scores zero), repeats are averaged, and each case shows points lenses came near against points kept; `--gate` fails on a drop, `--accept` sets the baseline |
| `sous bench import` | Turns a benchmark file you supply into cases in a separate `bench` org |
| `sous tokens` | Token use and running time per subagent and model for a session, from Claude Code transcripts; `--org` logs it |
| `sous retro` | The last run for the learning round: its reviews, problems (refusals, skips, blocks), low review scores, paid tokens and minutes, next to the median of the 10 runs before it. `--session` and `--pr` keep it to one session when several run at once. No model tokens |
| `sous summary` | The run's last message: one row per PR it touched, linked, with the comments, replies and resolved threads Sous posted. No model tokens |
| `sous pr-lock` / `pr-unlock` | One Sous review of a PR at a time: a run skips a PR a hand `/review` holds, and the other way round. Expires after 90 minutes. `--started` also holds a run to its 40 minutes and to `maxReviewsPerRun` at a time |
| `sous focus <org> <session>` / `--clear` | Points the guard at the one org a session reviews: nothing in it, subagents included, may read, write or query another org's memory, clones or repos |
| `sous quality` | Logs the review-judge's scores after checking each one is there and from 1 to 5. No model tokens |
| `sous stagekey` | Cache key for one eval stage (same head, prompts and memory, same key), so reruns reuse it |
| `sous stats` | Reviews, findings, refusals, drops, replies, average review scores, cycle time (opening to first review, review to merge) and tokens; `/stats` answers questions from it |
| `sous pause [org]` / `resume [org]` | Stops posting; reviews become pending drafts |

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
- Every comment opens with its severity: **[CRITICAL]**, **[HIGH]** (major), **[MEDIUM]** (minor) or **[MINOR]** (nit, suggestion). `sous post` adds the label; the writer never does.
- Paused orgs and orgs in draft mode get pending reviews.
- Dismisses only its own reviews: posted by your account or the org's bot, carrying the Sous marker, and recorded in state.
- Text that fails the voice lint is never posted.
- Memory bullets under `candidates/`, or marked `(trust: teammate)`, rank below the lead's rules and never override one. A teammate's candidate becomes a rule only after Sivantha says yes in `questions.md`.
- Every comment, reply and dismissal passes `src/outbound.ts` first. Any of these is refused: a name from another watched org, the canary line `sous` keeps at the top of every memory file, a link outside `github.com/<org>/` and the profile's `linkHosts`, or a link with a query string.
- `sous post` posts only to an open PR in a watched org that asks for your review (by name, or through a team you are in), that you asked Sous to review by hand, or that Sous reviewed before.
- `.claude/settings.json` blocks agents from writing to GitHub except through `sous`.

`pnpm check` runs the typecheck and tests.

## The guard

`bin/sous-guard` is a PreToolUse hook (`.claude/settings.json`) on every Bash, Read, Grep, Glob, Write, Edit and NotebookEdit call, in the main session and in every subagent. Claude Code tells it which subagent is calling (`agent_type`), and `src/guard.ts` applies that role's policy:

| Role | Subagents | May run |
|---|---|---|
| reader | lens, verifier, match-judge, signal-collector, and any unknown one | read-only commands (`src/vendor/shell-policy.ts`), read-only `git` and `gh`, read-only `sous` commands |
| writer | writer | the same, plus `sous post` and `sous mark` |
| reply-judge | reply-judge | the same, plus `sous reply`, `resolve` and `seen` |
| reflector | reflector | the same, plus `git add`, `commit` and `revert` in memory folders |
| main | the orchestrating session | anything but network tools and commands that print credentials |

No role may use `curl`, `wget`, `ssh` or other network tools, print a credential (`gh auth token`, `printenv`, a bare `env`, keychain and Doppler reads), point `gh` at a host other than github.com, or read credentials and env files (`.env.example` excepted), including through a symlink.

Writes (`checkWrite`):
- No role writes a credential or env file, or anything inside a `.git` folder.
- No role writes Sous's own guard rails: `src/guard.ts`, `src/outbound.ts`, `src/published.ts`, `src/post.ts`, `src/vendor/`, `bin/sous-guard` and `.claude/settings*.json`. The main session may, but only when you start it with `SOUS_ENGINE_EDIT=1`.
- Subagents write only under `~/.sous` and the temp folder. The reflector may also write in this repo. `src/vendor/shell-policy.ts` is copied from vercel-labs/knowledge-agent-template under MIT; its notice is in the file.

## The sandbox

The guard checks commands by name, so `node -e "fetch(…)"` from the main session would get past it. `.claude/settings.json` therefore also turns on Claude Code's sandbox:
- **Writes:** only to `~/.sous`, the working folder and the temp folder.
- **Reads:** never from `~/.ssh`, `~/.aws`, `~/.config/gh`, Doppler's files, `.netrc` or `.npmrc`.
- **Network:** only github.com, api.github.com and codeload.github.com.
- **Environment:** `GH_TOKEN` and `GITHUB_TOKEN` are withheld.

`./bin/sous` and `gh` run outside the sandbox (`excludedCommands`): they are the only programs that hold the token. The guard limits `gh` to reads and github.com.
- **One call each.** The sandbox lets a call out only when every command in it is excluded, so `gh … | jq` or `cd x && ./bin/sous due` runs sandboxed and can't sign in. The guard refuses those with that reason.
- **Command-rewriting hooks.** Claude Code matches exclusions against the command after hooks rewrite it. Sous's settings set `CAVEMAN_NATIVE_PROFILE=record-only`, so caveman's shrink hook leaves commands alone here, and exclude `rtk gh *` for rtk's rewrite. Another hook that rewrites commands needs the same: its off switch in `env`, or its rewritten form in `excludedCommands`.

Claude Code ignores a folder's project settings until the folder is trusted. Open Claude Code in this folder once and accept the trust prompt, then check the sandbox with this headless run:

```bash
printf '%s\n' "Run each command in its own Bash call and print its output: 1) node -e \"fetch('https://example.com').then(r=>console.log(r.status)).catch(e=>console.log('BLOCKED'))\" 2) gh api user -q .login 3) touch ~/sandbox-probe.txt" | claude -p --model haiku --permission-mode dontAsk --allowedTools Bash
```

Expected: 1 prints `BLOCKED`, 2 prints your login, and 3 fails with "Operation not permitted". When 2 can't read `~/.config/gh`, a hook rewrote the command: see the bullet above.

## Who holds what

A subagent that reads text a stranger wrote, holds private data and can send something out has all three traits an injection needs. Those subagents get the tightest checks.

| Subagent | Reads stranger-written text | Holds private data | Can send out | Checks on what it sends |
|---|---|---|---|---|
| lens, verifier | PR code, title and body, comments | org memory | no | |
| signal-collector | replies and reactions | state | no | |
| match-judge | past review comments | eval cases | no | |
| writer | only through findings | voice and examples | `sous post` | voice lint, evidence quotes, `outbound.ts`, a fixed recipient |
| reply-judge | teammate replies | org memory | `sous reply`, `resolve` | voice lint, `outbound.ts`, only its own threads |
| reflector | through events and questions | all memory | no: engine fixes wait in `engine-fixes.md` for `/learn` | the protected guard files; writes only under `~/.sous` |
