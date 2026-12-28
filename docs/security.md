# Security

[Back to the README](../README.md)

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

## What a PR can't reach

- **Hidden text:** HTML comments, characters that display as nothing, image alt text, link titles and HTML attributes are removed from PR text. Invisible characters in the diff are reported to the security lens.
- **Git LFS:** its filter is off in Sous's clones, so a PR's `.lfsconfig` can't choose a server to download from.
- **Images:** downloaded only over HTTPS from `private-user-images.githubusercontent.com`, with no redirect, no token, a size limit and a check that the file is an image.
- **CI logs:** credentials in the known formats are removed before a log is saved.
- **Votes:** a check counts only on the PR it links to, so two PRs on one commit never share a vote.

## Who holds what

A subagent that reads text a stranger wrote, holds private data and can send something out has all three traits an injection needs. Those subagents get the tightest checks.

| Subagent | Reads stranger-written text | Holds private data | Can send out | Checks on what it sends |
|---|---|---|---|---|
| lens, verifier | PR code, title and body, comments; for lenses also screenshots and CI logs | org memory | no | |
| signal-collector | replies and reactions | state | no | |
| match-judge | past review comments | eval cases | no | |
| writer | only through findings | voice and examples | `sous post` | voice lint, evidence quotes, `outbound.ts`, a fixed recipient |
| reply-judge | teammate replies | org memory | `sous reply`, `resolve` | voice lint, `outbound.ts`, only its own threads |
| reflector | through events and questions | all memory | no: engine fixes wait in `engine-fixes.md` for `/learn` | the protected guard files; writes only under `~/.sous` |
