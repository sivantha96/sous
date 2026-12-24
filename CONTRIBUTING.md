# Contributing

Bug reports, ideas and pull requests are welcome. For anything larger than a small fix, open an issue first so we can agree on the approach.

## Set up

You need Node 26 or newer and [pnpm](https://pnpm.io).

```bash
git clone https://github.com/sivantha96/sous.git
cd sous
pnpm install
pnpm check
```

`pnpm check` runs the typecheck and tests. The tests use a temporary folder and a fake `gh`, so they never touch your `~/.sous` or GitHub.

## Make a change

1. Branch from `main`.
2. Keep the pull request to one thing. Add a test for new behaviour, and for a bug, a test that fails without the fix.
3. Run `pnpm check`.
4. Use a [Conventional Commits](https://www.conventionalcommits.org) title, such as `fix: a dismissed block clears its check`.

## House rules

- **No runtime dependencies.** Node runs the TypeScript directly, so use only syntax it can strip: no enums or parameter properties.
- **Code decides, the model suggests.** Anything that posts, blocks or approves is checked by code.
- **Nothing private in the repo.** No org, repo or people names from your own reviews. If you use Sous, run `./bin/sous leak-check --diff main` before you push.
- **Guard files are locked.** Claude Code can't edit the files listed under [The guard](docs/security.md#the-guard) unless you start it with `SOUS_ENGINE_EDIT=1`. Say in the pull request why the change is safe.
- **Prompt changes need evidence.** For `prompts/` and `.claude/`, say which review went wrong, and give the `/eval` scores before and after if you can.

By contributing, you agree that your work is licensed under the [MIT License](LICENSE) and that you will follow the [Code of Conduct](CODE_OF_CONDUCT.md).
