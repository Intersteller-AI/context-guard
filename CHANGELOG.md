# Changelog

All notable changes to this project are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.5.0] - 2026-12-19

### Added
- **Suggests `/compact` before a chat gets expensive.** In a big window (1M), the first warning used to come at 60%, which is 600k tokens, after hundreds of replies that each re-read the whole chat. Now, once a chat passes 200k tokens (and again at 400k), Claude ends its reply with a ready-to-paste `/compact keep: …` note written from your chat: the goal, decisions, files, open problems and next steps. You stay in the same chat, and each reply gets much cheaper. Claude never compacts by itself. Set the size with `CONTEXT_GUARD_COMPACT_AT`, or `0` to turn it off.
- The skill can write that note any time: say "compact" or "what should I keep if I compact".

### Changed
- The 60% and 80% notes mention `/compact` as the way to keep going in the same chat; a new chat is for a new topic.

## [1.4.0] - 2026-12-14

### Added
- **"Which chat is eating my tokens?"** A new `--sessions` mode ranks your chats from the last 7 days, in all projects, by tokens used. Each line has the chat's name, project, number of replies, when it was last used, its share of the total, and one plain sentence on why it cost what it did. `--days <n>` picks another range.
- **Why each big chat cost so much, and how to fix it.** For the 3 biggest chats (and the current one), `--sessions` and the page split the total into parts that add up to it: the setup re-read on every reply, files Claude read, command output, screenshots and browser pages, connector results, what Claude wrote, your messages, subagents. Anything added to a chat is counted for every later reply, up to the next compaction. Then it lists the fixes that would have saved the most, each with an estimate: new chats every task or ~100 replies, reading parts of files, shorter command output, text instead of screenshots, turning off unused connectors and plugins in that project, and hooks that keep blocking.

### Changed
- **The token page is rewritten in plain words.** It now opens with which chats used the most, then why this chat costs so much (setup plus conversation, re-read on every reply), what is in the setup with "You can turn off" or "Always there" on each part and plain names ("Built-in browser" instead of `Claude_Browser`), and a short list of what to do. The toggles and slider are gone, so the page has no scripts at all.
- Totals of a billion tokens or more show as `B`.

## [1.3.2] - 2026-12-08

### Fixed
- **The token page was empty in the Claude app.** The app shows local HTML files without running their scripts, and the page filled in every number with a script, so only headings showed. All numbers, rows, outputs and tips are now written into the page itself. The script only adds the toggles and the slider.
- A new test checks the page with its script removed.

## [1.3.1] - 2026-12-08

### Fixed
- **Carry-over across worktrees now works when the project path has a short name or a symlink.** Git writes a worktree's main checkout in its long, real form (`C:\Users\runneradmin`, `/private/var`), while the cwd can come as a Windows 8.3 short name (`C:\Users\RUNNER~1`) or through a symlink (macOS `/var`). The two gave different handoff keys, so the next chat missed the handoff. Paths are now resolved to their real form before keying. This was also why CI failed on Windows and macOS since 1.1.1.

### Changed
- CI uses `actions/checkout@v5` and `actions/setup-node@v5` (the v4 actions run on the deprecated Node 20).

## [1.3.0] - 2026-12-08

### Added
- **Interactive token view.** Run `--breakdown --html` (or ask the skill to show your token usage visually) to save a page with:
  - the starting context as a bar, and one row per source (connector, MCP server, plugin, hook), with the ones you can turn off marked
  - toggles to untick sources and a "calls in a chat" slider that shows how many tokens you'd save
  - the biggest tool outputs, blocked calls and the same tips as the text report
- The page is one self-contained file. It loads nothing from the network, has a strict Content-Security-Policy, and follows your light or dark mode. It's saved next to your handoffs (`~/.claude/context-guard-data/handoffs/<project>/breakdown.html`), never in the project. Use `--out <file>` to save it somewhere else.
- The test suite now has 60 tests.

## [1.2.0] - 2026-12-06

### Added
- **"What's using my tokens?"** A new `--breakdown` report, also available through the skill, shows:
  - the context at the first reply and now, the number of Claude calls, and the total tokens sent, including the share re-read from cache
  - what the chat starts with: tool definitions by connector or MCP server, the system prompt, the skill and agent lists by plugin, MCP instructions, tools loaded on demand, and text added by hooks
  - the biggest tool outputs, tool calls blocked by hooks and what their retries cost, and subagents' totals
  - plain tips: re-sent setup, heavy connectors, big plugins, blocking hooks, large file reads
- Connectors that claude.ai names by ID are shown with a readable name (for example "notion (connector)").
- The 60% warning now mentions you can ask "what's using my tokens".
- The test suite now has 57 tests.

## [1.1.1] - 2026-12-06

### Fixed
- **New-chat carry-over now works in the Claude desktop app.** The app starts every chat in its own git worktree (`.claude/worktrees/<name>`), and handoffs were filed under that exact folder, so the next chat never found them. Handoffs are now filed under the main checkout, so every worktree of a repo shares one. Subfolders, worktrees kept outside the repo, submodules and non-git folders keep working as before. It reads `.git` files directly and runs no `git` process.
- The test suite now has 51 tests, including real `git worktree` cases.

## [1.1.0] - 2026-12-05

### Added
- **Carry-over to a new chat.** At the top warning level (90% by default), Claude saves a structured handoff (goal, done so far, current state, next steps, key facts) to `~/.claude/context-guard-data/handoffs/<project>/handoff.md`. Say "handoff" to save one at any time.
- **`SessionStart` hook.** When you open a new chat in the same project, it offers the newest handoff ("Say continue to pick up where you left off"). Each handoff is offered once, for up to 72 hours, and never in the session that wrote it.
- **`PreCompact` hook.** Just before compaction, it saves a mechanical snapshot of your recent requests, the files changed (shown relative to the project) and Claude's last reply, as a safety net.
- `--handoff-path` command-line mode. `--report` now shows handoff status.
- Settings: `CONTEXT_GUARD_HANDOFF=0` (warnings only), `CONTEXT_GUARD_HANDOFF_MAX_AGE_HOURS`, `CONTEXT_GUARD_DATA_DIR`.
- The skill can now save handoffs to the file and continue from them ("continue from last session").

### Changed
- Hooks pass `--hook <mode>`. The script also dispatches on `hook_event_name`, so v1.0 manual installs keep working unchanged.
- The test suite has grown to 46 end-to-end tests.

## [1.0.0] - 2026-12-03

### Added
- `UserPromptSubmit` hook that measures real context usage from the session transcript and warns at 60%, 80% and 90%.
- One warning per level, which re-arms after `/compact` or `/clear`.
- A note to Claude at each warning, so it adds a one-line reminder and offers a handoff.
- Automatic window-size detection from Claude Code's `autoCompactWindow` setting (per model, then global; local project > project > user).
- `context-guard` skill: on-demand usage report and handoff summaries.
- `--report` command-line mode.
- Configuration through `CONTEXT_GUARD_THRESHOLDS`, `CONTEXT_GUARD_WINDOW` and `CONTEXT_GUARD_DISABLE`.
- Plugin and marketplace manifests for `/plugin install`.
- End-to-end test suite, and CI on Windows, macOS and Linux.
