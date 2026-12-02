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
into a long session get less reliable, and auto-compact will soon drop detail. Ask Claude for a
handoff summary first, then paste it into the new chat.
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
| 🔔 **Warns at 60 / 80 / 90%** | Once per level, so it never repeats itself. It re-arms after `/compact` or `/clear`. |
| 🧠 **Knows your window size** | Reads your Claude Code `autoCompactWindow` setting (per model), so 200k and 1M setups both work. |
| 💬 **Claude reminds you too** | At each warning, Claude adds a one-line reminder at the end of its reply and offers a handoff. |
| 📝 **Handoff summaries** | The bundled skill writes a structured summary to paste into the new chat. |
| 🪶 **Tiny and safe** | One Node.js file and no dependencies. It makes no network calls and only reads files. It never blocks your prompt. |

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
3. Add the hook to `~/.claude/settings.json`, merging it with any `hooks` you already have:
   ```json
   {
     "hooks": {
       "UserPromptSubmit": [
         { "hooks": [ { "type": "command",
                        "command": "node \"/home/you/.claude/context-guard/scripts/context-guard.js\"",
                        "timeout": 10 } ] }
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
```

To see a real warning straight away, temporarily set `CONTEXT_GUARD_THRESHOLDS` to `"1,2,3"` (see [Configuration](#configuration)) and send a message.

## Using it

Once installed you don't need to do anything. Keep working, and:

| Usage | What happens |
|---|---|
| under 60% | Nothing. Keep going. |
| **60%** | Gentle note: still fine, but a topic switch deserves a new chat. |
| **80%** | Wrap up the current task and plan a new chat. |
| **90%** | Start a new chat now, with a handoff summary first. |

**Moving to a new chat:**

1. In the old chat, ask: *"write a handoff"* (or *"context-guard handoff"*).
2. Claude writes a short block covering the goal, what's done, the current state, next steps and key facts.
3. Open a new chat and paste it as your first message.

You can also ask at any time: *"how full is my context?"*

## Configuration

All settings are optional. Set them in the `env` block of `~/.claude/settings.json`:

```json
{ "env": { "CONTEXT_GUARD_THRESHOLDS": "70,85,95" } }
```

| Variable | Default | Meaning |
|---|---|---|
| `CONTEXT_GUARD_THRESHOLDS` | `60,80,90` | Percentages to warn at. The last one is the "start a new chat now" level. |
| `CONTEXT_GUARD_WINDOW` | auto-detected | Forces a window size in tokens. Normally you don't need it (see below). |
| `CONTEXT_GUARD_DISABLE` | unset | Set it to `1` to turn the hook off without uninstalling. |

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
      ▼                                            ▼
 your message is sent        ◄──── never blocked, even if the script fails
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
No. It makes no network calls. It reads your local transcript and settings, and writes one tiny state file (`claude-context-guard-<session>.json`) to your temp folder so it remembers which warnings it already gave.

**Does it work in claude.ai (web chat)?**
No. It relies on Claude Code hooks, which claude.ai doesn't have.

**Can it start the new chat for me?**
No, deliberately. Moving to a new chat is your decision. The tool's job is to tell you at the right time and make the move easy.

## Limitations

- The count comes from Claude's **previous** reply, so the message you're about to send isn't counted yet. A very large paste can skip past a threshold in one step.
- Percentages are relative to the **auto-compact window**, which is the budget that matters in practice. That window can be slightly smaller than the model's raw context limit.
- It works with the standard Claude Code transcript format. If Claude Code changes that format, context-guard stays silent instead of guessing. Please [open an issue](../../issues) if that happens.

## Contributing

Ideas, bug reports and pull requests are very welcome. Start with **[CONTRIBUTING.md](CONTRIBUTING.md)**. The project has no dependencies, and `npm test` runs the whole test suite.

## License

Copyright (C) 2026 Priyanshu Sahu.

context-guard is free software, licensed under the **[GNU General Public License v3.0 or later](LICENSE)**. In plain words, you're free to use, study, share and improve it. If you distribute it or a modified version, you must keep the copyright notice, credit the original, and release your version under the same GPL license, with its source code. Nobody can take this project and turn it into a closed, proprietary product.

*This is a plain-language summary, not legal advice. The [LICENSE](LICENSE) file is the binding text.*
