---
name: context-guard
description: Check how full the current chat's context window is and, when it is getting full, write a handoff summary for a fresh chat. Use when the user asks "how full is my context", "should I start a new chat", "context check", "write a handoff", or when a [context-guard] note says the context is filling up.
---

# context-guard

Long sessions degrade: as the context window fills, earlier details get less attention and auto-compact eventually summarizes them away. This skill tells the user where they stand and makes moving to a new chat painless.

## 1. Measure

Run the bundled script from the user's current working directory:

```
node "<this skill's folder>/../../scripts/context-guard.js" --report
```

(If installed standalone, the script sits next to this file: `node "<this skill's folder>/context-guard.js" --report`.)

It prints the percentage, tokens used / window size, and a status. If it finds no transcript, say so and suggest the user run `/context` instead.

## 2. Advise

- **Under 60%**: healthy, keep going.
- **60–80%**: fine, but a topic switch deserves a new chat.
- **80–90%**: finish the current task, then move to a new chat.
- **90%+**: start a new chat now.

Keep it to two or three lines.

## 3. Handoff (when 80%+ or when asked)

Offer, and on yes write, a handoff block the user can paste as the first message of the new chat:

```
## Handoff from previous chat
**Goal:** <what we're trying to achieve, one line>
**Done so far:** <bullets: decisions made, files changed with paths>
**Current state:** <what works, what's broken, last error if any>
**Next steps:** <ordered bullets>
**Key facts to keep:** <names, versions, constraints, user preferences stated in this chat>
```

Rules for the handoff: concrete file paths and commands over prose; include decisions *and why*; leave out dead ends unless they explain a constraint; aim for under 40 lines. If the project uses git, mention the branch and whether work is committed.
