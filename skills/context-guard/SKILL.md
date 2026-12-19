---
name: context-guard
description: Check how full the current chat's context window is, show what is using the tokens (tools, connectors, plugins, skills, hooks, files read), save a handoff so a new chat can continue the work, or continue from a saved handoff. Use when the user asks "how full is my context", "should I start a new chat", "context check", "what's using my tokens" / "why is this chat using so many tokens" / "token breakdown" / "which plugin uses the most tokens", "which chat / session is eating my tokens", "show my token usage visually", "compact" / "what should I keep if I compact" / "make this chat smaller", "handoff" / "write a handoff" / "save a handoff", "continue" / "continue from last session" / "where did we leave off", or when a [context-guard] note says the context is filling up or that a handoff exists.
---

# context-guard

Long sessions degrade: as the context window fills, earlier details get less attention, and auto-compact eventually summarizes them away. This skill tells the user where they stand, and keeps the chat small without losing the thread: by compacting it in place, or by moving the work to a fresh chat.

The script is at `<this skill's folder>/../../scripts/context-guard.js` (plugin install), or next to this file as `context-guard.js` (standalone install). Run it from the user's current working directory.

## 1. Measure

```
node "<script>" --report
```

It prints the percentage, tokens used / window size, where the window size came from, a status, and whether a handoff is saved for this project. If no transcript is found, say so and suggest `/context`.

Advise in two or three lines:
- **under 60%**: healthy, keep going. If the chat is over about 200k tokens, every reply re-reads all of it, so suggest compacting it (section 5).
- **60–80%**: fine. Same task: suggest compacting (section 5). New topic: a new chat.
- **80–90%**: finish the current task, save a handoff, then move to a new chat.
- **90%+**: save a handoff and start a new chat now.

## 2. Explain where the tokens go ("what's using my tokens")

```
node "<script>" --breakdown
```

It reads this chat's transcript and prints: the context at the first reply and now, how many Claude calls were made, the total tokens sent, what the chat starts with (tool definitions by connector, system prompt, skill and agent lists by plugin, MCP instructions, hook text), the biggest tool outputs, tool calls blocked by hooks, and tips.

Show the user the key lines, then explain in plain words, in this order:
1. **The biggest cost**: usually the starting context times the number of calls, because every call re-sends everything.
2. **The two or three biggest things they can change**, naming them (a connector, a plugin, a hook, a large file read) with the estimated tokens.
3. **One concrete step for each** (turn off a connector in this project, disable a plugin, loosen a hook, read part of a file).

Sizes are estimates. Don't change settings, plugins or connectors yourself. Suggest it and let the user decide.

**Which chats use the most** ("which session is eating my tokens"): run `node "<script>" --sessions` (add `--days <n>` for another range; 7 by default). It ranks every chat in all projects by tokens used, with one line on why each cost what it did. For the biggest chats it also prints why (the parts of the total) and how to fix it (each fix with what it would have saved). Name the top chats, the biggest part of each, and the one or two fixes that save the most, in plain words.

**Visual view** ("show it visually", "chart"): run `node "<script>" --breakdown --html`. The last line gives the saved page's path. Show the user the file (open or send it with whatever file or preview tool you have; otherwise give the full path). The page is in plain words: which chats used the most, why this chat costs what it does, what is in the setup, and what to do. Keep your reply short: the top chat, and the one or two things they can change.

When explaining, use plain words: "Claude re-reads the whole chat before every reply", "setup" (not "starting context"), "replies" (not "calls"). Avoid "context window", "cache" and "tool definitions" unless the user uses them.

## 3. Save a handoff ("handoff", or at 80%+)

1. Get the path: `node "<script>" --handoff-path`. It prints the file path and creates its folder. The file lives in the user's Claude config folder, never in the project, so it can't be committed by accident.
2. Write that file, replacing any old one. The first line must be the session marker, then the sections:

```markdown
<!-- context-guard session: <this session's id, if a [context-guard] note gave it; otherwise omit this line> -->
## Goal
<what we're trying to achieve, one line>
## Done so far
- <decisions made, and why>
- <files changed, with paths>
## Current state
<what works, what's broken, last error if any>
## Next steps
1. <ordered, concrete>
## Key facts to keep
- <names, versions, constraints, preferences the user stated in this chat>
```

Rules: under 40 lines; concrete file paths and commands over prose; record decisions *and why*; leave out dead ends unless they explain a constraint; if the project uses git, mention the branch and whether work is committed.

3. Tell the user in one line that it's saved, and that their next new chat in this project will offer to continue from it.

## 4. Continue ("continue", or when a [context-guard] note says a handoff exists)

1. If the note gave a file path, read it. Otherwise run `node "<script>" --report` and read the file listed under `Handoff:`.
2. Summarize it in two or three lines: goal, where things stand, the next step.
3. Ask the user to confirm, then carry on from the next steps.

If the file is an **auto-saved snapshot** (it says "Session snapshot"), it's a mechanical record saved before compaction, not a summary. Check its details with the user, and with the actual files, before relying on it.

## 5. Compact in place ("compact", or when a [context-guard] note says the chat is big)

The cheapest way to keep working on the same task: `/compact` replaces the history with a summary, in this same chat, and Claude Code follows a note on what to keep. Only the user can run it, so write the command for them.

1. One short line: the chat is about N k tokens, every reply re-reads all of it, and compacting keeps them here while cutting that.
2. Then, alone in a code block, the command filled in from this conversation:

```
/compact keep: <the goal>; <decisions made, and why>; <files changed>; <what is broken or open>; <next steps>
```

Rules: under 60 words; concrete names, paths, numbers and commands; nothing generic ("the project", "recent work"). Don't run it yourself, and don't start a new chat. Suggest a new chat instead only when the user is switching to a different task.
