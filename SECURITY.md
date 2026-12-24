# Security policy

Sous reads code written by strangers and can post to GitHub, so security reports are very welcome.

## Report a problem

**Do not open a public issue.** Use [Report a vulnerability](https://github.com/sivantha96/sous/security/advisories/new), which only the maintainer can see. Include what an attacker could do, the steps to reproduce it, and the commit you tested.

Never include a real token, private key or code from a private repo.

## What matters most

- Text in a pull request that makes Sous post, approve or run something it shouldn't
- A way past the guard or the sandbox
- One org's memory, or any private code, reaching another org or a public place
- A GitHub token or App key being exposed

[docs/security.md](docs/security.md) explains how Sous defends against these.

## Supported versions

Only the latest commit on `main` gets fixes. Run `git pull` to update.
