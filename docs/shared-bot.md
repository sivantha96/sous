# One shared bot per org

[Back to the README](../README.md)

Without an App, Sous posts from your own GitHub account. With one, reviews, replies and checks come from the org's bot, and everyone in the org shares it, each running their own Sous with their own Claude login, voice and memory. Your account still finds and reads the PRs, and resolves threads.

## Set it up

1. An org owner, with steps 1 and 2 of the [quick start](../README.md#quick-start) done, runs `./bin/sous app create <org>` once, presses Create on GitHub, installs the App on the repos it should review, then runs the `sous app join` line it prints. Sous can't post on a repo the App isn't installed on.
2. Give the bot its picture: on the App's settings page (`https://github.com/organizations/<org>/settings/apps/<app slug>`), under **Display information**, upload [`assets/logo.png`](../assets/logo.png). GitHub has no API for this.
3. To let the bot approve PRs in a repo, add `.github/sous.json` to its default branch (see **Approvals** below).
4. For each teammate, the owner generates one more private key on the App's settings page. The teammate runs `./bin/sous app join <org> --id <app id> --key <file.pem>`, then deletes the file. When someone leaves, delete their key.

The key is kept in the macOS Keychain. The guard refuses every agent the commands that read it, and `sous` trades it for a token that reaches one repo for an hour.

## How it behaves

- **Checks.** Each person's Sous has its own check, `Sous (<gh account>)`: in progress while it reviews, then failed (a critical or high finding is open), neutral (comments only, or held for an open question or for the full panel's turn) or passed. A review that stops early is cancelled, by the next run at the latest.
- **Approvals.** Each person's check is their vote, and code combines the votes into the bot's one review. Any failed check requests changes at once. While a check runs, nothing is approved; one with no news for 90 minutes counts as no vote. Once every Sous has passed the latest commit, the bot dismisses each of its blocks and approves only when all of these hold: everyone whose Sous voted on an earlier commit has passed the latest one; no Sous thread is unresolved and no question holds a finding; no protected path changed; and `.github/sous.json` on the base branch allows it. Otherwise it lifts the blocks and does not approve. Each Sous writes its own vote before it reads the others, so two finishing together cannot both miss the approval. Green CI is not required.

  ```json
  { "approve": true, "protected": [".github/workflows/**", "**/migrations/**", "**/auth/**"] }
  ```

  No file means no approvals. `.github/sous.json` itself is always protected.
- **Several at once.** Two people's Sous may review one PR at the same time. Each comment ends with whose Sous wrote it, each Sous dismisses only its own reviews, and a point one already posted is not posted again.
- **Drafts.** A paused org, or one in draft mode, still gets pending reviews under your account, and no check.
