---
name: context-guard
description: Check how full the current chat's context window is, save a handoff so a new chat can continue the work, or continue from a saved handoff. Use when the user asks "how full is my context", "should I start a new chat", "context check", "handoff" / "write a handoff" / "save a handoff", "continue" / "continue from last session" / "where did we leave off", or when a [context-guard] note says the context is filling up or that a handoff exists.
---

# context-guard

Long sessions degrade: as the context window fills, earlier details get less attention, and auto-compact eventually summarizes them away. This skill tells the user where they stand and moves their work to a fresh chat without losing the thread.

The script is at `<this skill's folder>/../../scripts/context-guard.js` (plugin install), or next to this file as `context-guard.js` (standalone install). Run it from the user's current working directory.

## 1. Measure

```
node "<script>" --report
```

It prints the percentage, tokens used / window size, where the window size came from, a status, and whether a handoff is saved for this project. If no transcript is found, say so and suggest `/context`.

Advise in two or three lines:
- **under 60%**: healthy, keep going.
- **60–80%**: fine, but a topic switch deserves a new chat.
- **80–90%**: finish the current task, save a handoff, then move to a new chat.
- **90%+**: save a handoff and start a new chat now.

## 2. Save a handoff ("handoff", or at 80%+)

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

## 3. Continue ("continue", or when a [context-guard] note says a handoff exists)

1. If the note gave a file path, read it. Otherwise run `node "<script>" --report` and read the file listed under `Handoff:`.
2. Summarize it in two or three lines: goal, where things stand, the next step.
3. Ask the user to confirm, then carry on from the next steps.

If the file is an **auto-saved snapshot** (it says "Session snapshot"), it's a mechanical record saved before compaction, not a summary. Check its details with the user, and with the actual files, before relying on it.
