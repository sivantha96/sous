# Checklist: GitHub Actions workflows

Read with your lens file when the context names it. Its points count as part of your lens.

- **Untrusted code with secrets.** `pull_request_target`, `workflow_run` or `issue_comment` that checks out or runs the PR's code while a secret or a write token is in reach.
- **Script injection.** `${{ … }}` with a value an outsider writes (a title, body, branch name, comment or commit message) inside a `run:` block or a script. Passed through `env:` and quoted, it is safe.
- **Token rights.** A job that writes (contents, packages, id-token, pull-requests) with no `permissions`, or with more than its steps use.
- **Third-party actions.** An action from outside GitHub and this org, used in a job that holds a secret or a write token, and pinned to a tag or branch instead of a full commit SHA.
- **A check that can't fail.** `continue-on-error`, `|| true`, a pipe without `pipefail`, or an `if:` or `paths:` filter that skips a required check on the change it guards.
- **`needs` and `if`.** A job that runs after a failed or skipped one because of `always()`; a deploy that no longer waits for the tests.
- **Concurrency.** `cancel-in-progress` on a deploy or a migration, or one group name shared by jobs that must not cancel each other.
- **Caches and artifacts.** A cache a PR can write and a release job reads; an artifact that holds a secret or an env file.

Do not report: a tag pin on GitHub's own `actions/*`, step names and order, a missing `timeout-minutes` with no job that can hang, or what the repo's other workflows already do the same way.
