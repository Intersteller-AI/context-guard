# Changelog

All notable changes to this project are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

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
