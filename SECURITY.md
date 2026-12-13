# Security policy

## What context-guard can access

context-guard runs automatically on every prompt you send, so here is exactly what it does:

- **Reads** the end (up to 4 MB) of the current session's transcript, and Claude Code's settings files (`~/.claude/settings.json` and the project's `.claude/settings*.json`), only to get a token count and a window size.
- **Reads the whole transcript** (up to 64 MB) only when you ask for a token breakdown (`--breakdown`, or "what's using my tokens"), plus the transcripts of that chat's subagents. It prints the result and writes nothing, unless you add `--html`. Then it also saves `breakdown.html` in the carry-over folder below, or where `--out` says. That page is self-contained, with a Content-Security-Policy that blocks all network access. It contains the source sizes and tool labels (file paths, commands) from your transcript, and the chats ranking below.
- **Reads your recent transcripts** (all projects, the last 7 days by default) only when you ask which chats use the most (`--sessions`) or for the page (`--html`). It keeps only each chat's title, project folder name and token totals, and writes nothing except that page.
- **Writes** one small file, `claude-context-guard-<session-id>.json`, in your OS temp folder. It contains only the last warning level, e.g. `{"warned":80}`.
- **Writes carry-over files** to `~/.claude/context-guard-data/handoffs/<project>/` (change it with `CONTEXT_GUARD_DATA_DIR`, or turn it off with `CONTEXT_GUARD_HANDOFF=0`):
  - `snapshot.md`, before compaction. It holds your recent requests, changed file paths and Claude's last reply, taken from the transcript Claude Code already stores locally.
  - `handoff.md`, written by Claude when asked or at the top warning level.
  - `offered.json`, which remembers which handoff was already offered.

  These files sit outside your project, so they can't be committed by accident. Treat them like your transcripts: they may contain anything you typed.
- **Never** makes network requests, runs other programs, or changes your files or settings.
- **Has no dependencies**, so its only code is `scripts/context-guard.js`, which you can read in a few minutes.

## Reporting a vulnerability

Please **don't open a public issue** for security problems. Use GitHub's private reporting instead: go to the repository's **Security** tab and click **Report a vulnerability**.

Include what you found, how to reproduce it, and its impact. You'll get a reply as soon as possible. Once there's a fix, you'll be credited in the release notes unless you'd rather not be.

## Supported versions

Only the latest release gets security fixes.
