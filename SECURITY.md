# Security policy

## What context-guard can access

context-guard runs automatically on every prompt you send, so here is exactly what it does:

- **Reads** the end (up to 4 MB) of the current session's transcript, and Claude Code's settings files (`~/.claude/settings.json` and the project's `.claude/settings*.json`), only to get a token count and a window size.
- **Writes** one small file, `claude-context-guard-<session-id>.json`, in your OS temp folder. It contains only the last warning level, e.g. `{"warned":80}`.
- **Never** makes network requests, runs other programs, or changes your files or settings.
- **Has no dependencies**, so its only code is `scripts/context-guard.js`, which you can read in a few minutes.

## Reporting a vulnerability

Please **don't open a public issue** for security problems. Use GitHub's private reporting instead: go to the repository's **Security** tab and click **Report a vulnerability**.

Include what you found, how to reproduce it, and its impact. You'll get a reply as soon as possible. Once there's a fix, you'll be credited in the release notes unless you'd rather not be.

## Supported versions

Only the latest release gets security fixes.
