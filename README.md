<p align="center">
  <img src="assets/cover.png" alt="Sous" width="100%">
</p>

<h1 align="center">Sous</h1>

<p align="center">
  <strong>A pull request reviewer that learns to review the way you do.</strong><br>
  Runs on your machine, on your own Claude subscription.
</p>

<p align="center">
  <a href="https://github.com/sivantha96/sous/actions/workflows/ci.yml"><img src="https://github.com/sivantha96/sous/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A5%2026-339933?logo=nodedotjs&logoColor=white" alt="Node 26 or newer">
  <img src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white" alt="TypeScript">
  <img src="https://img.shields.io/badge/runs%20on-Claude%20Code-D97757" alt="Runs on Claude Code">
  <img src="https://img.shields.io/badge/runtime%20dependencies-0-2ea44f" alt="No runtime dependencies">
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#how-a-review-works">How it works</a> ·
  <a href="docs/shared-bot.md">Shared bot</a> ·
  <a href="docs/commands.md">Commands</a> ·
  <a href="docs/security.md">Security</a>
</p>

---

Sous reviews the pull requests that ask for you, posts inline comments in your voice, and follows up when the author replies or pushes. Every review teaches it more about what you care about.

## Features

- **Reviews like you.** It learns your voice, habits and rules from your own comments, your edits to its comments, and your answers to its questions.
- **Shows its evidence.** Every finding is checked again against the code before it posts. One whose quotes don't match the real files is refused.
- **Works like a bot your team knows.** With a [shared GitHub App](docs/shared-bot.md), each review shows as a live check on the PR, and comments, change requests and approvals come from one bot.
- **Made for teams.** Several people can share the bot, each with their own Sous. Two can review the same PR at once without repeating each other.
- **Approves by rule.** Code decides an approval from everyone's checks and the repo's own policy. The model never does.
- **Keeps what it learns private.** Voice, rules and memory stay in `~/.sous` on your machine. This repo holds only the engine.

## How a review works

```mermaid
flowchart LR
  A["PR asks for<br>your review"] --> B["Plan<br>risk and lenses"]
  B --> C["Lenses<br>read in parallel"]
  C --> D["Verifier<br>drops what it<br>can't prove"]
  D --> E["Writer<br>in your voice"]
  E --> F["Comments<br>and check"]
  F --> G["Learning round"]
  G -. better rules .-> B
```

A small, low-risk change gets one light lens. A risky one gets the full set, then a second round that tries to break it. More in [How Sous works](docs/how-it-works.md).

## Quick start

**You need**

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

- **First person in the org:** an org owner follows [Shared bot](docs/shared-bot.md) to create it.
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

## Documentation

| Guide | What's in it |
|---|---|
| [Shared bot](docs/shared-bot.md) | Create the org's GitHub App, add teammates, turn on approvals |
| [How Sous works](docs/how-it-works.md) | Schedules, subagents, where memory lives, and the rules the code enforces |
| [Commands](docs/commands.md) | What each `sous` command does |
| [Security](docs/security.md) | The guard, the sandbox, and what each subagent may do |

## Contributing

Bug reports and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) covers setup, tests and house rules, and everyone follows the [Code of Conduct](CODE_OF_CONDUCT.md). Report security problems privately, as [SECURITY.md](SECURITY.md) explains.

## License

[MIT](LICENSE)
