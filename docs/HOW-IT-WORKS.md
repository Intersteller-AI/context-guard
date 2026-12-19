# How context-guard works

This is the full technical guide: what happens on every message, where the numbers come from, and why it's built the way it is. If you want to contribute, read this first.

- [The big picture](#the-big-picture)
- [Project layout](#project-layout)
- [Step by step: one message](#step-by-step-one-message)
- [Where the token count comes from](#where-the-token-count-comes-from)
- [How the window size is detected](#how-the-window-size-is-detected)
- [Warning once per level](#warning-once-per-level)
- [Talking to the user and to Claude](#talking-to-the-user-and-to-claude)
- [The skill and handoff summaries](#the-skill-and-handoff-summaries)
- [Carry-over to a new chat](#carry-over-to-a-new-chat)
- [Safety guarantees](#safety-guarantees)
- [Design decisions](#design-decisions)
- [Testing](#testing)

---

## The big picture

context-guard has two parts:

| Part | Kind | Runs when | Job |
|---|---|---|---|
| `context-guard.js --hook prompt` | **Hook** (`UserPromptSubmit`) | Before every message you send | Measure usage, warn at thresholds, ask Claude to save a handoff at the top level |
| `context-guard.js --hook pre-compact` | **Hook** (`PreCompact`) | Just before compaction | Save a mechanical snapshot of the session |
| `context-guard.js --hook session-start` | **Hook** (`SessionStart`) | When a new chat starts (or after `/clear`) | Offer the newest handoff or snapshot for this project |
| `skills/context-guard/SKILL.md` | **Skill** (instructions Claude loads when relevant) | "how full is my context?", "handoff", "continue" | Report usage, write handoffs, continue from them |

Why both hooks and a skill? A skill only runs when Claude decides to use it, so it **cannot** watch every message. Hooks run whatever Claude decides. Watching and saving snapshots need hooks. Writing a good handoff needs judgement, so Claude writes it, guided by the skill and the hook's note.

## Project layout

```
context-guard/
├── .claude-plugin/
│   ├── plugin.json          # plugin manifest (name, version, license)
│   └── marketplace.json     # makes the repo installable with /plugin marketplace add
├── hooks/
│   └── hooks.json           # registers the UserPromptSubmit hook when installed as a plugin
├── scripts/
│   └── context-guard.js     # the whole engine: one file, zero dependencies
├── skills/
│   └── context-guard/
│       └── SKILL.md         # the on-demand check + handoff skill
├── tests/
│   └── run-tests.js         # end-to-end tests (npm test)
└── docs/
    └── HOW-IT-WORKS.md      # this file
```

## Step by step: one message

1. **You press Enter.** Claude Code fires the `UserPromptSubmit` hook *before* sending your message to the model.
2. **Claude Code runs** `node context-guard.js` and pipes in JSON on stdin:
   ```json
   { "session_id": "4f50…", "transcript_path": "C:/Users/you/.claude/projects/…/4f50….jsonl",
     "cwd": "C:/code/my-project", "prompt": "…" }
   ```
3. **The script reads the end of the transcript** (the last 4 MB at most; transcripts can be huge) and walks backwards to the most recent assistant reply from the main conversation.
4. **It adds up the tokens** in that reply's usage block (see the next section).
5. **It works out the window size** from an env var, your Claude Code settings, or a default.
6. **It computes the percentage** and compares it with the thresholds (60/80/90 by default).
7. **If no new threshold has been crossed**, it exits silently with code 0. This is what happens almost every time.
8. **If a new threshold was crossed**, it records that in a small state file and prints JSON telling Claude Code to show you a warning and give Claude a note.
9. **Your message is sent as normal.** The hook never blocks it.

## Where the token count comes from

Claude Code writes every session to a JSON Lines file under `~/.claude/projects/<project>/<session-id>.jsonl`. Each assistant reply is one line, and it includes the API's own usage report:

```json
{
  "type": "assistant",
  "isSidechain": false,
  "message": {
    "model": "claude-opus-5-5",
    "usage": {
      "input_tokens": 2,
      "cache_creation_input_tokens": 532,
      "cache_read_input_tokens": 88724,
      "output_tokens": 284
    }
  }
}
```

The context the model was looking at for that reply is:

```
input_tokens + cache_creation_input_tokens + cache_read_input_tokens
```

Most of a long conversation is served from the prompt cache, so `input_tokens` alone is tiny. You have to add all three. `output_tokens` isn't included because that's what Claude wrote, and it becomes part of the *next* request's input.

Entries that are skipped:
- `isSidechain: true`: subagent conversations, which have their own separate context.
- Entries with zero tokens: synthetic or error entries.
- A half-line at the start of the 4 MB tail: it fails to parse and is skipped.

**Why this is better than estimating:** counting characters and dividing by 4 can be off by a lot, and it misses the system prompt, tool definitions and loaded skills, which are often 50k tokens or more. The usage block is the API's own figure, so it includes everything.

## How the window size is detected

The percentage needs a denominator. context-guard uses Claude Code's **`autoCompactWindow`** setting when there is one, because that's the budget auto-compact works against, which is exactly the "100%" you care about.

Lookup order, first match wins:

1. `CONTEXT_GUARD_WINDOW` environment variable.
2. Settings files, in Claude Code's own precedence order:
   1. `<project>/.claude/settings.local.json`
   2. `<project>/.claude/settings.json`
   3. `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR/settings.json`)

   In each file, `modelSettings.<model>.autoCompactWindow` wins over the top-level `autoCompactWindow`.
3. Fallback: 200,000, or 1,000,000 once usage passes 200k (only a 1M session can get that far).

**Model matching:** a key matches the model ID exactly, or as a prefix followed by `-`. The longest matching key wins.

| Model in transcript | Settings keys | Used |
|---|---|---|
| `claude-opus-5-5` | `claude-opus-5-5` | ✅ exact |
| `claude-opus-5-5-20260101` | `claude-opus-5-5` | ✅ dated version |
| `claude-opus-5-5` | `claude-opus-5`, `claude-opus-5-5` | ✅ the longer one |
| `claude-opus-50` | `claude-opus-5` | ❌ not a match |

Values below 100,000, `"auto"`, or anything that isn't a number are ignored. A settings file that is missing or broken is skipped.

## Warning once per level

Warning on every message after 60% would be noise, and people would learn to ignore it. So the script remembers the highest level it has warned about, in `<temp>/claude-context-guard-<session_id>.json`:

```json
{ "warned": 80 }
```

- It warns only when usage crosses a level **higher** than the stored one.
- If usage drops **below the lowest level** (after `/compact` or `/clear`), it resets to `0`, so the warnings work again for the rest of the session.
- One file per session, so parallel chats don't interfere with each other.

### Compact nudges (by size)

Added in v1.5. In a 1M window the first percent warning comes at 600k tokens, but every reply re-sends the whole chat, so a chat gets expensive long before that. So the same state file also keeps `nudged`: how many multiples of `CONTEXT_GUARD_COMPACT_AT` (200k by default) the chat has passed. Each time it passes a new one (200k, 400k), the user sees a one-line note and Claude is asked to end its reply with a ready-to-paste `/compact keep: …` command, filled in from the conversation (goal, decisions, files, open problems, next steps). Claude never runs it: only the user can. Nudges stop where the first percent warning starts, so in a 200k window, where 60% comes first, there are none. When the chat shrinks (after `/compact`), `nudged` drops with it, so the nudges work again.

Why `/compact` and not a new chat: it keeps the user in the same chat (no pile of chats, nothing to carry over by hand), while the next reply re-reads a summary instead of the whole history.

## Talking to the user and to Claude

When it warns, the script prints one JSON object:

```json
{
  "systemMessage": "⚠ context-guard: Context 82% full (820k/1000k tokens). Wrap up …",
  "hookSpecificOutput": {
    "hookEventName": "UserPromptSubmit",
    "additionalContext": "[context-guard] The conversation context is 82% full … end your reply with one short line …"
  }
}
```

- `systemMessage` is shown **to you** in the Claude Code interface.
- `additionalContext` is given **to Claude** along with your message. Claude still answers your actual question first, then adds a one-line reminder and offers a handoff. That way you see the warning even if you missed the system message, and Claude is ready to help you move.

The note is phrased so Claude doesn't drop your request to talk about context. Your work comes first.

## The skill and handoff summaries

`SKILL.md` tells Claude to:

1. **Measure:** run `context-guard.js --report`, which finds the newest transcript for the current folder and prints usage, model, window and status.
2. **Advise:** two or three lines based on the same 60/80/90 levels.
3. **Hand off:** at 80% or above, or whenever asked, write a block for the new chat:

```markdown
## Handoff from previous chat
**Goal:** …
**Done so far:** … (decisions + file paths)
**Current state:** … (what works, what's broken, last error)
**Next steps:** …
**Key facts to keep:** … (names, versions, constraints, preferences)
```

A good handoff is short (under 40 lines), concrete (paths and commands, not prose), and records *why* decisions were made, so the new chat doesn't reopen them.

## Carry-over to a new chat

Added in v1.1. The goal is that moving to a new chat costs one word ("continue") instead of copying and pasting.

### Where files live

```
~/.claude/context-guard-data/handoffs/<project-key>/
├── handoff.md     # written by Claude: the good summary
├── snapshot.md    # written by the PreCompact hook: a mechanical record
└── offered.json   # {"file": "…/handoff.md", "mtimeMs": 1764913200000}
```

`<project-key>` is the project folder with every non-alphanumeric character turned into `-`, the same scheme Claude Code uses for `~/.claude/projects/`. Inside a git worktree, the project folder is the matching place in the **main checkout**: the worktree's `.git` file names its git dir, and that dir's `commondir` file names the main repository. So every worktree of a repo shares one handoff. That matters because the Claude desktop app starts each chat in a fresh worktree (since v1.1.1). The files sit **outside the project on purpose**: they can contain prompts and paths, so they must never be committed by accident.

Both `.md` files start with a marker line naming the session that wrote them:

```
<!-- context-guard session: 4f507ebc-6fe3-4f48-9885-3b1ce05fbb3b -->
```

### Who writes what

- **`handoff.md`**: when the prompt hook crosses the top threshold, its note to Claude includes the exact path and the marker line. Claude answers your message, writes the file, and tells you it's saved. The skill does the same when you say "handoff" at any time.
- **`snapshot.md`**: a hook can't call the model, so the `PreCompact` hook builds a plain record from the transcript tail (up to 8 MB):
  - your last 8 real requests. Tool results, skill text (`isMeta`), slash commands and subagent messages are skipped.
  - files changed by `Write`, `Edit`, `MultiEdit` and `NotebookEdit`, ordered by last change and shown relative to the project.
  - Claude's last reply, clipped to 1,500 characters.

### When a new chat starts

The `SessionStart` hook offers a file only when **all** of these hold:

1. The session started fresh (`source` is `startup` or `clear`), not resumed or just compacted.
2. A handoff or snapshot exists for this project. The newer of the two wins.
3. It's under 72 hours old (`CONTEXT_GUARD_HANDOFF_MAX_AGE_HOURS`).
4. Its marker names a **different** session.
5. That exact file version hasn't been offered before (checked against `offered.json`). A newer handoff is offered again.

The hook then shows you a line with the goal, which is the handoff's `## Goal`, or for a snapshot the last request with some substance. It also gives Claude a note: mention the handoff in one line, ask whether to continue, and if you say yes, read the file. For a snapshot, Claude checks the details with you first.

Set `CONTEXT_GUARD_HANDOFF=0` to turn all of this off and keep only the warnings.

## Token breakdown (`--breakdown`)

Added in v1.2. It answers "why is this chat using so many tokens?" from the transcript alone.

**Exact numbers** come from the usage block of each Claude call: the context at the first reply (what the chat starts with), the context now, and the total sent. One call is often written as several transcript lines that repeat the same usage, so calls are counted once per `message.id`.

**The split of the starting context** comes from records Claude Code writes into the transcript as `attachment` entries:

| Record | What it gives |
|---|---|
| `prompt_snapshot` | The system prompt and every tool definition sent. Tools named `mcp__<server>__…` are grouped by server |
| `skill_listing` | The skill list. `plugin:skill` names are grouped by plugin |
| `agent_listing_delta` | The agent list, grouped the same way |
| `mcp_instructions_delta` | Each MCP server's instructions |
| `deferred_tools_delta` | Names of tools loaded on demand |
| `hook_additional_context` | Text that hooks added (for example at session start) |

These are Claude Code's internal records, not a documented format. Any that are missing are skipped, and with none at all the report shows only the totals. Sizes are characters ÷ 3.5, which is close enough to rank sources. Connectors added in claude.ai are named by an ID, so the report guesses a readable name from their tool names (`notion-search`, `notion-fetch` → notion) or the first words of their instructions.

**During the chat** it sizes every tool result (images count as about 1,600 tokens) and labels it with the tool and its target (file path, command). A tool result that is an error mentioning a hook counts as a **blocked call**, and its cost is the context of the next call, because the retry re-sends everything.

**Subagents** run in their own context. Their transcripts sit in `<session-id>/subagents/`, and their totals are shown separately.

The tips are simple rules: re-sent setup (starting context × calls), connectors with tools of 3k+ tokens, plugins listing 40+ skills and agents, 2+ blocked calls, and single outputs of 8k+ tokens.

### Chats ranking (`--sessions`)

Added in v1.4. It looks at every transcript under `~/.claude/projects/` changed in the last 7 days (`--days <n>`, up to 90; at most the 300 newest), and for each one adds up the tokens of every Claude call (counted once per `message.id`, plus its subagents). To stay fast it parses only reply, title and first user lines. The title is the chat's name in the app (`custom-title`), a CLI `summary`, or the first message. The project is the folder name, with worktrees mapped to the main checkout. The "why" line says whether re-reading the setup (setup × replies) or the growing conversation made up most of it.

**Why and how to fix it.** The 3 biggest chats, and the current one, are read in full. Their total is split into parts: the setup (its size × replies); each kind of tool output (files read, command output, screenshots and browser pages, web pages, searches, each connector's results, subagent reports); what Claude wrote (replies, tool inputs such as code it writes, and reasoning); your messages; and subagents' own chats. Each piece's cost is its size times the replies after it, up to the next compaction (a drop of more than 30% in context between two replies). Sizes are characters ÷ 3.5, so the tool-output parts are scaled down if they'd claim more than is left after the setup, and whatever is left over is shown as "Other". Fixes are ranked by what they would have saved: new chats every ~100 replies (simulated by restarting the context at the setup every 100 calls), halving the biggest kind of output, the turn-off-able setup × replies, and the context hooks' blocked retries re-sent.

### Page (`--html`)

Added in v1.3, rewritten in plain words in v1.4. It has four parts: the chats ranking above; this chat's cost as setup plus conversation; the setup by **source** (a connector's tools, tool names and instructions add up to one row, and so do a plugin's skills and agents; everything but the built-in tools, your own skills and the app's `ccd_*` tools is marked as something you can turn off; the 10 biggest get rows, the rest one row, plus one for what the records don't explain); and a short list of what to do.

The page is written to `breakdown.html` in the project's carry-over folder, or to `--out <file>`. It's one file with no scripts: every value is written into the HTML, with transcript text escaped, so it reads the same in the Claude app's preview (which doesn't run scripts) as in a browser. A Content-Security-Policy of `default-src 'none'` blocks any network access.

## Safety guarantees

These are deliberate, and pull requests must keep them:

- **Never blocks your prompt.** Every error is caught and the script still exits 0. A broken install degrades to silence.
- **Writes only its own files:** a tiny state file in the OS temp folder, and handoffs, snapshots and the token page under `~/.claude/context-guard-data/` (the page goes elsewhere only if you pass `--out`). It never touches your project or your settings.
- **No network access.** It uses only Node's built-in `fs`, `os` and `path`.
- **No dependencies**, so nothing to audit and no supply-chain risk.
- **Bounded work:** it reads at most 4 MB per message, so it's fast even with huge transcripts. Only `--breakdown`, which you run on purpose, reads more: the whole transcript up to 64 MB, then the first and last 16 MB.

## Design decisions

| Decision | Why | Rejected alternative |
|---|---|---|
| `UserPromptSubmit` hook | Runs before your next message, which is the moment the advice is useful | `Stop` hook: it fires after Claude replies, when you may already have walked away |
| Use the transcript's usage block | Exact, and includes system prompt, tools and skills | Estimating from characters: inaccurate, and misses hidden context |
| Window from `autoCompactWindow` | Matches when auto-compact actually happens | Hard-coding 200k: very wrong for 1M users |
| Warn once per level | People ignore warnings that repeat | Warning on every message |
| Tell Claude too | You can't miss it, and Claude offers the handoff | Showing it only in the interface |
| Don't auto-start a new chat | It's your decision, and the hook can't do it safely anyway | Forcing a `/clear` |
| Handoffs outside the project | They may contain prompts, so they must never land in git | `.claude/handoff.md` in the repo |
| Claude writes the handoff, the hook only snapshots | Only the model can summarize well, and hooks can't call it | Summarizing in the hook |
| Offer each handoff once, for 72 h | An offer that repeats or is stale is noise | Offering on every new chat |
| Node.js, single file | Most Claude Code users have Node, and it works the same on Windows, macOS and Linux | Bash (breaks on Windows), Python (often missing on Windows) |
| GPL-3.0 | Improvements stay open for everyone | MIT (allows closed forks) |

## Testing

```bash
npm test        # or: node tests/run-tests.js
```

The suite runs the real script as a separate process, with fake transcripts and a fake config directory (`CLAUDE_CONFIG_DIR`), so it never touches your real settings. It covers:

- warning levels and the message for each level
- warning only once per level, and re-arming after a compact
- window detection: per-model, dated IDs, longest key, project overrides, `"auto"`, broken JSON, env override
- ignoring subagent (sidechain) entries
- carry-over: the handoff note at 90%, snapshot contents and filtering, offering once, same-session, stale and resume cases, choosing the newer file, and the CLI modes
- bad input never failing (garbage stdin, missing transcript)

CI runs it on Windows, macOS and Linux with Node 18, 20 and 22.
