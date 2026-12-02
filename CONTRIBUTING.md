# Contributing to context-guard

Thanks for wanting to help! Bug reports, ideas, docs fixes and code are all welcome.

## Ways to help

- **Found a bug?** [Open an issue](../../issues/new?template=bug_report.md) with your OS, Node version, Claude Code version, and what `--report` prints.
- **Have an idea?** [Open a feature request](../../issues/new?template=feature_request.md). Describe the problem first, then your solution.
- **Docs unclear?** Small fixes can go straight to a pull request.
- **Want to code?** Look for issues labelled `good first issue` or `help wanted`, or comment on an issue to say you're taking it.

## Development setup

You only need Node.js 18 or newer. There are no dependencies to install.

```bash
git clone https://github.com/Intersteller-AI/context-guard.git
cd context-guard
npm test
```

To try your changes in a real Claude Code session, point a hook at your working copy (see the manual install in the [README](README.md#option-b-manual-install)) and start a new session. To see the warnings without filling a real chat, set `CONTEXT_GUARD_THRESHOLDS` to `"1,2,3"`.

Read **[docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md)** before changing the script. It explains every moving part.

## Rules for changes

These keep the tool safe to run on every message, for everyone:

1. **Never block the user's prompt.** Any error must be caught and the script must still exit 0.
2. **No dependencies.** Use only Node's built-in modules.
3. **No network calls.**
4. **Stay fast.** Don't read whole transcripts. Keep work bounded.
5. **Cross-platform.** Test paths on Windows as well as macOS and Linux. CI checks all three.
6. **Add a test** in `tests/run-tests.js` for any change in behaviour.
7. **Update the docs** (README and/or HOW-IT-WORKS) when behaviour or configuration changes.

## Pull request process

1. Fork the repo and create a branch: `git checkout -b fix/short-description`.
2. Make your change, with tests.
3. Run `npm test` and make sure everything passes.
4. Add a line under **Unreleased** in [CHANGELOG.md](CHANGELOG.md).
5. Open the pull request and fill in the template. Keep it to one change per PR.

The maintainer reviews every PR. Expect questions, which are part of the process, not a rejection.

## Licensing of contributions

context-guard is licensed under the **GNU GPL v3.0 or later**. By submitting a contribution, you agree it is released under the same license (the inbound = outbound rule). Only submit code you wrote yourself or have the right to submit.

## Code of conduct

Be kind and constructive. See [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
