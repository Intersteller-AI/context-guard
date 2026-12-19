<div align="center">

# context-guard

**Know when to start a new chat in Claude Code, before answer quality quietly drops.**

[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg)](LICENSE)
![Node 18+](https://img.shields.io/badge/node-%3E%3D18-brightgreen)
![Zero dependencies](https://img.shields.io/badge/dependencies-0-success)
![Platforms](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey)

</div>

```
⚠ context-guard: Context 91% full (910k/1000k tokens). Start a NEW chat now: answers this deep
into a long session get less reliable, and auto-compact will soon drop detail. Claude is saving
a handoff; your next chat in this project will offer to continue from it.
```

…then, in your next chat:

```
📋 context-guard: found a handoff from your last session here (5 min ago): "Ship the billing
page with Stripe checkout". Say "continue" to pick up where you left off.
```

---

## Contents

- [The problem](#the-problem)
- [Why I built this](#why-i-built-this)
- [What it does](#what-it-does)
- [Install](#install)
- [Using it](#using-it)
- [Configuration](#configuration)
- [How it works (short version)](#how-it-works-short-version)
- [FAQ](#faq)
- [Limitations](#limitations)
- [Contributing](#contributing)
- [License](#license)

Full technical guide: **[docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md)**

---

## The problem

Every Claude Code chat has a **context window**: everything Claude can "see" at once, including your messages, its replies, files it read, and command output. In a long session it fills up, and that causes two problems:

1. **Quality degrades before you hit the limit.** With a very full context, early details (a decision you made an hour ago, a constraint you mentioned once) get less attention. Answers drift, Claude repeats work, or it forgets what you agreed on.
2. **Auto-compact is a cliff, not a ramp.** When the window is nearly full, Claude Code summarizes the conversation to make room. That keeps the session alive, but a summary loses detail, and it happens whenever the limit is hit, which may be mid-task.

Claude Code *does* show usage if you run `/context`. But nobody runs `/context` every few messages, so most people only notice the problem once the answers have already got worse.

## Why I built this

I kept running into the same pattern: a long, productive session would slowly get worse. Claude would re-ask things I'd already answered or contradict an earlier decision. I'd only realize afterwards that the context had been nearly full for a while. Starting a fresh chat fixed it every time, but I never knew *when* to do it, and starting over meant re-explaining everything.

So I wanted two things:

- **A heads-up at the right moment.** No constant nagging, and no surprise when compaction hits.
- **A painless way to move to a new chat** without losing the thread.

context-guard does exactly that and nothing more.

## What it does

| | |
|---|---|
| 📏 **Measures exactly** | Reads the real token count from Claude Code's session log. No estimating. |
| 🗜️ **Suggests /compact before it gets expensive** | In a big window (1M), once a chat passes 200k tokens, Claude ends its reply with a ready-to-paste `/compact keep: …` note written from your chat. You stay in the same chat; each reply gets much cheaper. |
| 🔔 **Warns at 60 / 80 / 90%** | Once per level, so it never repeats itself. It re-arms after `/compact` or `/clear`. |
| 🧠 **Knows your window size** | Reads your Claude Code `autoCompactWindow` setting (per model), so 200k and 1M setups both work. |
| 💬 **Claude reminds you too** | At each warning, Claude adds a one-line reminder at the end of its reply. |
| 📝 **Saves a handoff for you** | At 90%, or when you say "handoff", Claude writes a structured summary (goal, what's done, next steps) to a file. |
| 🔁 **Your next chat picks it up** | Open a new chat in the same project and context-guard offers to continue from that handoff. No copy and paste. |
| 🔍 **Shows what's using your tokens** | Ask *"what's using my tokens?"* to see what your chat starts with (tools, each connector, each plugin's skills and agents, hooks), the biggest file reads, calls your hooks blocked, and what to turn off. |
| 🛟 **Safety net before compaction** | Just before auto-compact, it saves a snapshot of your recent requests, changed files and Claude's last reply, so detail survives even if you ignored every warning. |
| 🪶 **Tiny and safe** | One Node.js file and no dependencies. It makes no network calls and never blocks your prompt. Handoffs stay in your Claude config folder, never in your repo. |

## Install

**Requirements:** Claude Code (CLI, desktop app or IDE extension) and Node.js 18 or newer (`node --version`).

### Option A: as a plugin (recommended)

In Claude Code, run:

```
/plugin marketplace add Intersteller-AI/context-guard
/plugin install context-guard@context-guard
```

Then start a new session. Hooks load when a session starts.

### Option B: manual install

1. Clone the repo somewhere permanent:
   ```bash
   git clone https://github.com/Intersteller-AI/context-guard.git ~/.claude/context-guard
   ```
2. Install the skill:
   ```bash
   mkdir -p ~/.claude/skills/context-guard
   cp ~/.claude/context-guard/skills/context-guard/SKILL.md ~/.claude/skills/context-guard/
   cp ~/.claude/context-guard/scripts/context-guard.js   ~/.claude/skills/context-guard/
   ```
3. Add the three hooks to `~/.claude/settings.json`, merging them with any `hooks` you already have:
   ```json
   {
     "hooks": {
       "UserPromptSubmit": [
         { "hooks": [ { "type": "command", "timeout": 10,
           "command": "node \"/home/you/.claude/context-guard/scripts/context-guard.js\" --hook prompt" } ] }
       ],
       "PreCompact": [
         { "hooks": [ { "type": "command", "timeout": 15,
           "command": "node \"/home/you/.claude/context-guard/scripts/context-guard.js\" --hook pre-compact" } ] }
       ],
       "SessionStart": [
         { "hooks": [ { "type": "command", "timeout": 10,
           "command": "node \"/home/you/.claude/context-guard/scripts/context-guard.js\" --hook session-start" } ] }
       ]
     }
   }
   ```
   Use your real absolute path. On Windows, write it with forward slashes, e.g. `C:/Users/you/.claude/context-guard/scripts/context-guard.js`.
4. Start a new Claude Code session.

### Check it works

Run this from any project folder where you've used Claude Code:

```bash
node ~/.claude/context-guard/scripts/context-guard.js --report
```

```
Context: 22% (221,733 / 1,000,000 tokens)
Model:   claude-opus-5-5
Window:  1,000,000 tokens, from ~/.claude/settings.json (modelSettings.claude-opus-5-5)
Status:  Healthy
Handoff: none yet (would be saved to ~/.claude/context-guard-data/handoffs/<project>/handoff.md)
```

To see a real warning straight away, temporarily set `CONTEXT_GUARD_THRESHOLDS` to `"1,2,3"` (see [Configuration](#configuration)) and send a message.

## Using it

Once installed you don't need to do anything. Keep working, and:

| Usage | What happens |
|---|---|
| under 60% | Nothing. Keep going. |
| **200k tokens** (1M window), then 400k, … | Claude suggests a `/compact` with a note on what to keep, written from your chat. Paste it to keep working in the same chat for much less. |
| **60%** | Gentle note: still fine. Type `/compact` to keep going here for less; a topic switch deserves a new chat. |
| **80%** | Wrap up the current task. Say *"handoff"* whenever you're ready. |
| **90%** | Claude saves a handoff automatically and tells you to start a new chat. |

**Moving to a new chat:**

1. A handoff gets saved, either automatically at 90% or whenever you say *"handoff"*. It covers the goal, what's done and why, the current state, next steps and key facts.
2. Open a new chat **in the same project folder**. Git worktrees of the same repo count as the same project, so this also works in the Claude desktop app, which gives every chat its own worktree.
3. context-guard shows: *"found a handoff from your last session here… Say "continue""*. Say **continue** and Claude picks up from the next steps.

Each handoff is offered once, in the first new chat after it's saved, and only for 72 hours. If auto-compact happens first, the automatic snapshot is offered instead. That's a plain record of your recent requests, the files changed and Claude's last reply, so Claude checks it with you before relying on it.

You can also ask at any time: *"how full is my context?"*, or *"continue from last session"*.

**Finding out what's using your tokens:**

Ask *"what's using my tokens?"* (or run `node <path>/scripts/context-guard.js --breakdown`). You get something like this, from a real chat:

```
Context at the first reply:    87.1k  (9% of 1.0M)
Claude calls so far:              47
Tokens sent in total:           5.8M  (95% re-read from cache)

What the chat starts with (≈ estimates):
  Tool definitions (56 tools)              ≈ 46.4k  built-in 23.4k · Claude_Browser 9.3k · claude-artifacts 7.7k
  Claude Code system prompt                ≈  9.0k
  Skill list (475 skills)                  ≈  8.6k  ecc 3.2k (398 skills) · anthropic-skills 691 (15 skills)
  Agent list (78 agents)                   ≈  6.9k  ecc 5.5k (71 agents)
  Names of tools loaded on demand (296)    ≈  3.9k  notion (connector) 1.5k (78 tools)

Tool calls blocked by hooks: 8 (each retry re-sent ≈116.0k)

How to use fewer tokens:
  1. Every Claude call re-sends the whole context. This chat started at 87.1k before any work,
     so 47 calls re-sent about 4.1M of setup alone. One chat per task keeps this down.
  2. Connectors and MCP servers put their tools in every chat: Claude_Browser ≈9.3k, ...
```

**Which chat is eating my tokens?** Ask exactly that (or run `--sessions`). You get your chats from the last 7 days, in all projects, ranked by tokens used, with why each one cost what it did:

```
Which chats used the most tokens (last 7 days, all projects): 1.5B in 18 chats

 1. 394.3M   27%  Job search vol 1
              ai-job-search · 858 replies · 6 days ago. 858 replies, and the chat grew to 802.8k, all re-read on every reply.
 2. 308.7M   21%  LinkedIn weekly learning updates
              linkedin-content-agent · 1064 replies · 2 h ago. ...

Why the biggest chats cost so much, and how to fix it (estimates):

  Why "LinkedIn weekly learning updates" used 308.7M (compacted 4 times):
      86.9M   28%  Setup re-read on every reply (81.7k × 1064)
      77.4M   25%  Screenshots and pages in the browser (942 times, 463.7k in all), re-read on later replies
      ...
  How to fix it:
    1. Start a new chat for each task, or about every 100 replies (say "handoff" first, then "continue" in the new chat). Would have saved about 175.7M.
    2. In linkedin-content-agent, turn off what it doesn't use: ecc plugin, Built-in browser, Computer control (45.2k of setup per reply). Would have saved about 48.1M.
    3. Ask Claude to read pages as text instead of taking screenshots, and to take fewer of them. Would have saved about 38.7M, by halving it.
```

**Want to see it instead?** Ask *"show my token usage visually"* (or add `--html`). context-guard saves a page in plain words next to your handoffs: which chats used the most, why this chat costs what it does, what is in the setup Claude re-reads every reply (marking what you can turn off), and what to do about it. The page is one file with no scripts, and loads nothing from the network.

The point most people miss: **every Claude call re-sends the whole context**, so what your chat *starts* with is paid for on every single step. Connectors you don't use, big plugins and hooks that block and retry cost far more than they look.

## Configuration

All settings are optional. Set them in the `env` block of `~/.claude/settings.json`:

```json
{ "env": { "CONTEXT_GUARD_THRESHOLDS": "70,85,95" } }
```

| Variable | Default | Meaning |
|---|---|---|
| `CONTEXT_GUARD_THRESHOLDS` | `60,80,90` | Percentages to warn at. The last one is the "start a new chat now" level. |
| `CONTEXT_GUARD_COMPACT_AT` | `200000` | Chat size in tokens at which Claude suggests `/compact` with a ready note, and again at each multiple. Only used while it comes before the first percent warning (so in practice with a 1M window). `0` turns it off. |
| `CONTEXT_GUARD_WINDOW` | auto-detected | Forces a window size in tokens. Normally you don't need it (see below). |
| `CONTEXT_GUARD_DISABLE` | unset | Set it to `1` to turn every hook off without uninstalling. |
| `CONTEXT_GUARD_HANDOFF` | on | Set it to `0` to keep only the warnings: no handoff file, no snapshot, no offer in new chats. |
| `CONTEXT_GUARD_HANDOFF_MAX_AGE_HOURS` | `72` | How old a handoff can be and still be offered in a new chat. |
| `CONTEXT_GUARD_DATA_DIR` | `~/.claude/context-guard-data` | Where handoffs and snapshots are kept. |

**How the window size is chosen (first match wins):**
1. `CONTEXT_GUARD_WINDOW`, if set.
2. Claude Code's `autoCompactWindow` setting. It checks the project's `.claude/settings.local.json`, then the project's `.claude/settings.json`, then `~/.claude/settings.json`. In each file, a `modelSettings.<model>` entry wins over the global value.
3. Otherwise 200k, switching to 1M once usage passes 200k.

## How it works (short version)

```
 you press Enter
      │
      ▼
 Claude Code fires the UserPromptSubmit hook ──► node context-guard.js
                                                   │ 1. read the end of the session's .jsonl transcript
                                                   │ 2. last reply's usage: input + cache_creation + cache_read tokens
                                                   │ 3. window size from env / your settings / default
                                                   │ 4. percent ≥ a new threshold?  no → exit silently
                                                   │ 5. yes → print a warning (to you) + a note (to Claude)
      ▼                                            │    at 90% the note asks Claude to save handoff.md
 your message is sent        ◄──── never blocked, even if the script fails

 auto-compact about to run ──► PreCompact hook ──► save snapshot.md (requests, files, last reply)

 you open a new chat ───────► SessionStart hook ──► newest handoff/snapshot for this project,
                                                    < 72 h old, from another session, not yet offered?
                                                    → "found a handoff… say continue"
```

The full walkthrough, including the transcript format, the design decisions and what we deliberately didn't do, is in **[docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md)**.

## FAQ

**Isn't this just `/context`?**
`/context` gives a detailed breakdown, but only when you remember to run it. context-guard watches every message for you and speaks up only when it matters.

**Isn't auto-compact enough?**
Auto-compact is the safety net at the very end, and it works by throwing away detail. context-guard warns you *before* that point, so you can choose when to move on and carry over exactly what matters.

**Does it slow anything down?**
No. It reads only the last few MB of the log, and runs in milliseconds.

**Does it send my data anywhere?**
No. It makes no network calls. It reads your local transcript and settings. It writes a tiny state file to your temp folder (to remember which warnings it gave), and handoffs and snapshots to `~/.claude/context-guard-data/`. That's the same folder tree where Claude Code already keeps your transcripts.

**Will a handoff end up in my git repo?**
No. Handoffs are stored outside your project folder, so they can't be committed by accident. They can contain your prompts and file paths, which is why they're kept out of repos.

**I don't want the automatic handoff.**
Set `CONTEXT_GUARD_HANDOFF=0`. You'll still get the warnings, and you can still ask for a handoff by hand.

**Does it work in claude.ai (web chat)?**
No. It relies on Claude Code hooks, which claude.ai doesn't have.

**Can it start the new chat for me?**
No, deliberately. Moving to a new chat is your decision. The tool's job is to tell you at the right time and make the move painless.

## Limitations

- The count comes from Claude's **previous** reply, so the message you're about to send isn't counted yet. A very large paste can skip past a threshold in one step.
- Percentages are relative to the **auto-compact window**, which is the budget that matters in practice. That window can be slightly smaller than the model's raw context limit.
- The token breakdown's per-source sizes are **estimates** (about 3.5 characters per token) from what Claude Code records in the transcript. The totals (context at each reply, tokens sent) are exact. Older Claude Code versions don't record the listings, and then you get only the totals.
- It works with the standard Claude Code transcript format. If Claude Code changes that format, context-guard stays silent instead of guessing. Please [open an issue](../../issues) if that happens.

## Contributing

Ideas, bug reports and pull requests are very welcome. Start with **[CONTRIBUTING.md](CONTRIBUTING.md)**. The project has no dependencies, and `npm test` runs the whole test suite.

## License

Copyright (C) 2026 Priyanshu Sahu.

context-guard is free software, licensed under the **[GNU General Public License v3.0 or later](LICENSE)**. In plain words, you're free to use, study, share and improve it. If you distribute it or a modified version, you must keep the copyright notice, credit the original, and release your version under the same GPL license, with its source code. Nobody can take this project and turn it into a closed, proprietary product.

*This is a plain-language summary, not legal advice. The [LICENSE](LICENSE) file is the binding text.*
