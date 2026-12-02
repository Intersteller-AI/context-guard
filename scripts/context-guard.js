#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// context-guard: Copyright (C) 2026 Priyanshu Sahu
// This program is free software: you can redistribute it and/or modify it under the terms of
// the GNU General Public License as published by the Free Software Foundation, either
// version 3 of the License, or (at your option) any later version. It is distributed
// WITHOUT ANY WARRANTY; see the LICENSE file for details.
/**
 * context-guard — warns you before Claude Code's context window fills up.
 *
 * Modes:
 *   (default)  UserPromptSubmit hook. Reads hook JSON on stdin, measures the
 *              session's context usage, and warns once per threshold crossed.
 *   --report   Prints current usage for the newest session in the cwd
 *              (used by the /context-guard skill).
 *
 * How it measures: every assistant entry in the session transcript (.jsonl)
 * carries the API usage block. input_tokens + cache_creation_input_tokens +
 * cache_read_input_tokens of the latest main-thread reply is exactly how many
 * tokens of context the model was looking at.
 *
 * Config (environment variables, all optional):
 *   CONTEXT_GUARD_WINDOW      context window size in tokens. Default: Claude Code's own
 *                             autoCompactWindow setting (per model, then global), else
 *                             200000, or 1000000 once usage passes 200k
 *   CONTEXT_GUARD_THRESHOLDS  comma-separated percents (default: 60,80,90)
 *   CONTEXT_GUARD_DISABLE=1   turn the hook off
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const TAIL_BYTES = 4 * 1024 * 1024;

function readTail(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/** Returns { tokens, model } from the latest main-thread assistant reply, or null. */
function latestUsage(transcriptPath) {
  const lines = readTail(transcriptPath).split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line || line[0] !== '{') continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; } // first line may be cut
    if (entry.type !== 'assistant' || entry.isSidechain) continue;
    const u = entry.message && entry.message.usage;
    if (!u) continue;
    const tokens = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
    if (tokens === 0) continue; // synthetic / error entries
    return { tokens, model: entry.message.model || 'unknown' };
  }
  return null;
}

function configDir() {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/** A usable autoCompactWindow value: a number >= 100000 ("auto" and junk are ignored). */
function asWindow(v) {
  const n = typeof v === 'string' ? Number(v) : v;
  return Number.isFinite(n) && n >= 100000 ? n : null;
}

/**
 * Looks up Claude Code's autoCompactWindow, which is the budget auto-compact works against,
 * so it is exactly the "100%" the user cares about. Settings files are checked in
 * Claude Code's precedence order: local project > project > user.
 * Within each file, a per-model entry (modelSettings[<model>]) beats the top-level value.
 */
function windowFromSettings(model, cwd) {
  const files = [];
  if (cwd) {
    files.push(path.join(cwd, '.claude', 'settings.local.json'));
    files.push(path.join(cwd, '.claude', 'settings.json'));
  }
  files.push(path.join(configDir(), 'settings.json'));

  const id = String(model || '').replace(/\[1m\]$/i, '');
  for (const file of files) {
    const s = readJson(file);
    if (!s) continue;
    const ms = s.modelSettings && typeof s.modelSettings === 'object' ? s.modelSettings : {};
    // Longest matching key wins, so "claude-opus-5-5" beats "claude-opus-5" and
    // a dated ID like "claude-opus-5-5-20260101" still matches "claude-opus-5-5".
    const key = Object.keys(ms)
      .filter(k => id === k || id.startsWith(k + '-'))
      .sort((a, b) => b.length - a.length)[0];
    const perModel = key && ms[key] && asWindow(ms[key].autoCompactWindow);
    if (perModel) return { size: perModel, source: `${file} (modelSettings.${key})` };
    const top = asWindow(s.autoCompactWindow);
    if (top) return { size: top, source: `${file} (autoCompactWindow)` };
  }
  return null;
}

/** Returns { size, source }. Order: env var > Claude Code settings > heuristic. */
function windowSize(tokens, model, cwd) {
  const env = parseInt(process.env.CONTEXT_GUARD_WINDOW, 10);
  if (env > 0) return { size: env, source: 'CONTEXT_GUARD_WINDOW' };
  const fromSettings = windowFromSettings(model, cwd);
  if (fromSettings) return fromSettings;
  // Above 200k can only happen on a 1M-context session.
  return tokens > 200000
    ? { size: 1000000, source: 'auto (usage above 200k)' }
    : { size: 200000, source: 'default' };
}

function thresholds() {
  const raw = process.env.CONTEXT_GUARD_THRESHOLDS || '60,80,90';
  return raw.split(',').map(Number).filter(n => n > 0 && n < 100).sort((a, b) => a - b);
}

function statePath(sessionId) {
  const safe = String(sessionId || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '');
  return path.join(os.tmpdir(), `claude-context-guard-${safe}.json`);
}

function message(pct, used, size, level, levels) {
  const usedK = Math.round(used / 1000);
  const sizeK = Math.round(size / 1000);
  const top = levels[levels.length - 1];
  if (level >= top) {
    return `Context ${pct}% full (${usedK}k/${sizeK}k tokens). Start a NEW chat now: answers this deep into a long session get less reliable, and auto-compact will soon drop detail. Ask Claude for a handoff summary first, then paste it into the new chat.`;
  }
  if (level >= (levels[levels.length - 2] || top)) {
    return `Context ${pct}% full (${usedK}k/${sizeK}k tokens). Wrap up the current task and plan to start a new chat soon. Ask Claude for a handoff summary to carry over.`;
  }
  return `Context ${pct}% full (${usedK}k/${sizeK}k tokens). Still fine, but if you're switching topics, a new chat will give sharper answers.`;
}

function runHook(input) {
  if (process.env.CONTEXT_GUARD_DISABLE === '1') return;
  const transcript = input.transcript_path;
  if (!transcript || !fs.existsSync(transcript)) return;

  const usage = latestUsage(transcript);
  if (!usage) return;

  const { size } = windowSize(usage.tokens, usage.model, input.cwd);
  const pct = Math.round((usage.tokens / size) * 100);
  const levels = thresholds();
  if (!levels.length) return;

  const sp = statePath(input.session_id);
  let state = { warned: 0 };
  try { state = JSON.parse(fs.readFileSync(sp, 'utf8')); } catch { /* first run */ }

  // Usage dropped (after /compact or /clear): re-arm the warnings.
  if (pct < levels[0]) {
    if (state.warned) fs.writeFileSync(sp, JSON.stringify({ warned: 0 }));
    return;
  }

  const crossed = levels.filter(l => pct >= l).pop();
  if (crossed <= (state.warned || 0)) return; // already warned at this level
  fs.writeFileSync(sp, JSON.stringify({ warned: crossed }));

  const text = message(pct, usage.tokens, size, crossed, levels);
  process.stdout.write(JSON.stringify({
    systemMessage: `⚠ context-guard: ${text}`,
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext:
        `[context-guard] The conversation context is ${pct}% full (${usage.tokens} of ~${size} tokens). ` +
        `Answer the user's message normally, then end your reply with one short line telling them the context is ${pct}% full and ` +
        (crossed >= levels[levels.length - 1]
          ? 'that they should start a new chat now, offering to write a handoff summary to paste into it.'
          : 'that starting a new chat soon will keep answers sharp, offering a handoff summary when they are ready.'),
    },
  }));
}

function projectDirFor(cwd) {
  // Claude Code stores transcripts under ~/.claude/projects/<cwd with non-alphanumerics replaced by '-'>
  return path.join(configDir(), 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
}

function runReport() {
  const dir = projectDirFor(process.cwd());
  let files = [];
  try {
    files = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl'))
      .map(f => ({ f: path.join(dir, f), t: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
  } catch { /* no dir */ }
  if (!files.length) {
    console.log(`No session transcript found for ${process.cwd()} (looked in ${dir}).`);
    return;
  }
  const usage = latestUsage(files[0].f);
  if (!usage) { console.log('No usage data in the newest transcript yet.'); return; }
  const { size, source } = windowSize(usage.tokens, usage.model, process.cwd());
  const pct = Math.round((usage.tokens / size) * 100);
  const levels = thresholds();
  const verdict = pct >= levels[levels.length - 1] ? 'START A NEW CHAT NOW'
    : pct >= (levels[levels.length - 2] || 101) ? 'Wrap up soon'
    : pct >= levels[0] ? 'Fine, getting long' : 'Healthy';
  console.log(`Context: ${pct}% (${usage.tokens.toLocaleString()} / ${size.toLocaleString()} tokens)`);
  console.log(`Model:   ${usage.model}`);
  console.log(`Window:  ${size.toLocaleString()} tokens, from ${source}`);
  console.log(`Status:  ${verdict}`);
}

if (process.argv.includes('--report')) {
  runReport();
} else {
  let data = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', c => (data += c));
  process.stdin.on('end', () => {
    try { runHook(JSON.parse(data || '{}')); } catch { /* never block the user's prompt */ }
    process.exit(0);
  });
}
