#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// context-guard: Copyright (C) 2026 Priyanshu Sahu
// This program is free software: you can redistribute it and/or modify it under the terms of
// the GNU General Public License as published by the Free Software Foundation, either
// version 3 of the License, or (at your option) any later version. It is distributed
// WITHOUT ANY WARRANTY; see the LICENSE file for details.
/**
 * context-guard: warns you before Claude Code's context window fills up, and carries your
 * work over to a fresh chat.
 *
 * Hook modes (JSON on stdin, chosen with --hook or the input's hook_event_name):
 *   --hook prompt         UserPromptSubmit. Measure context usage, warn once per threshold;
 *                         at the top level ask Claude to save a handoff file. Before that, once
 *                         the chat is big (200k by default), ask Claude to suggest a /compact
 *                         with a note on what to keep. (Default mode.)
 *   --hook pre-compact    PreCompact. Save a mechanical snapshot of the session before
 *                         compaction drops detail.
 *   --hook session-start  SessionStart. Offer the newest handoff/snapshot for this project
 *                         in a new chat, once.
 * CLI modes:
 *   --report              Current usage for the newest session in the cwd, plus handoff status.
 *   --handoff-path        Print where the handoff for the cwd lives (creating its folder).
 *   --breakdown           Where the newest session's tokens go: starting context by source
 *                         (tools, connectors, plugins' skills and agents, hooks), tool output,
 *                         hook-blocked calls, and tips. --transcript <file> picks a session.
 *                         Add --html to also save a page in plain words, with your chats ranked
 *                         (--out <file> to choose where, --days <n> for how far back).
 *   --sessions            Your chats in all projects over the last 7 days (--days <n>), ranked by
 *                         tokens used, with why each one cost what it did.
 *
 * Config (environment variables, all optional):
 *   CONTEXT_GUARD_WINDOW            window size in tokens. Default: Claude Code's own
 *                                   autoCompactWindow setting (per model, then global), else
 *                                   200000, or 1000000 once usage passes 200k
 *   CONTEXT_GUARD_THRESHOLDS        comma-separated percents (default: 60,80,90)
 *   CONTEXT_GUARD_COMPACT_AT        chat size in tokens at which to suggest /compact with a
 *                                   ready-made note, and again at each multiple (default 200000;
 *                                   0 turns it off). Only used below the first percent warning.
 *   CONTEXT_GUARD_DISABLE=1         turn every hook off
 *   CONTEXT_GUARD_HANDOFF=0         turn off carry-over (handoff file, snapshot, new-chat offer)
 *   CONTEXT_GUARD_HANDOFF_MAX_AGE_HOURS  how old a handoff may be and still be offered (default 72)
 *   CONTEXT_GUARD_DATA_DIR          where handoffs are kept (default ~/.claude/context-guard-data)
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const TAIL_BYTES = 4 * 1024 * 1024;
const SNAPSHOT_TAIL_BYTES = 8 * 1024 * 1024;
const SESSION_MARKER = /<!--\s*context-guard session:\s*([A-Za-z0-9_-]+)\s*-->/;

// ---------------------------------------------------------------------------------------------
// Transcript reading

function readTail(file, bytes = TAIL_BYTES) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/** Parsed transcript entries from the tail of the file (a cut first line is skipped). */
function readEntries(file, bytes) {
  const out = [];
  for (const line of readTail(file, bytes).split('\n')) {
    const t = line.trim();
    if (!t || t[0] !== '{') continue;
    try { out.push(JSON.parse(t)); } catch { /* cut or corrupt line */ }
  }
  return out;
}

function usageTokens(entry) {
  const u = entry && entry.message && entry.message.usage;
  if (!u) return 0;
  return (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
}

/** Returns { tokens, model } from the latest main-thread assistant reply, or null. */
function latestUsage(transcriptPath) {
  const entries = readEntries(transcriptPath);
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.type !== 'assistant' || e.isSidechain) continue;
    const tokens = usageTokens(e);
    if (tokens === 0) continue; // synthetic / error entries
    return { tokens, model: e.message.model || 'unknown' };
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Window size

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

/** Chat size (tokens) at which to suggest /compact, and again at each multiple. 0 = off. */
function compactAt() {
  const v = process.env.CONTEXT_GUARD_COMPACT_AT;
  if (v !== undefined && v.trim() === '0') return 0;
  const n = Number(v);
  return n >= 10000 ? n : 200000;
}

function thresholds() {
  const raw = process.env.CONTEXT_GUARD_THRESHOLDS || '60,80,90';
  return raw.split(',').map(Number).filter(n => n > 0 && n < 100).sort((a, b) => a - b);
}

// ---------------------------------------------------------------------------------------------
// Carry-over storage

function carryOverEnabled() {
  return process.env.CONTEXT_GUARD_HANDOFF !== '0';
}

function projectKey(cwd) {
  // Same scheme Claude Code uses for ~/.claude/projects/<key>.
  return String(cwd || 'unknown').replace(/[^a-zA-Z0-9]/g, '-');
}

/**
 * A path in one canonical form, so the same folder always gives the same key. The real path
 * expands Windows 8.3 short names (RUNNER~1 → runneradmin) and symlinks (macOS /var →
 * /private/var), which git writes in their long form in a worktree's commondir.
 */
function normPath(p) {
  let r = path.resolve(p);
  try { r = fs.realpathSync.native(r); } catch { /* missing folder: keep it as given */ }
  return process.platform === 'win32' ? r.replace(/^[a-z]:/, d => d.toUpperCase()) : r;
}

/**
 * The folder that names the project for carry-over. Inside a git worktree, the same place in the
 * main checkout, so every worktree of a repo shares one handoff. The Claude desktop app starts
 * each new chat in its own worktree, so keying by the raw cwd would never find the last
 * chat's handoff. Anywhere else, the cwd itself.
 * Reads .git files directly (no git process): a worktree's .git file says "gitdir: <dir>", and
 * that dir's "commondir" file points to the main repository's .git folder.
 */
function carryOverRoot(cwd) {
  if (!cwd) return cwd;
  const start = normPath(cwd);
  let dir = start;
  for (let i = 0; i < 64; i++) {
    const dotGit = path.join(dir, '.git');
    let stat = null;
    try { stat = fs.statSync(dotGit); } catch { /* keep looking up */ }
    if (stat) {
      if (!stat.isFile()) return start; // a main checkout: the cwd already names it
      try {
        const m = fs.readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+?)\s*$/m);
        if (!m) return start;
        const gitDir = path.resolve(dir, m[1]);
        // Submodules have a .git file too, but no commondir: they are their own project.
        const common = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim());
        // A bare repository has no main checkout; its own folder is a stable name for it.
        const mainRoot = path.basename(common) === '.git' ? path.dirname(common) : common;
        return normPath(path.join(mainRoot, path.relative(dir, start)));
      } catch { return start; }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return start;
}

/** Paths for a project's carry-over files. Kept outside the project so they are never committed. */
function handoffPaths(cwd) {
  const base = process.env.CONTEXT_GUARD_DATA_DIR || path.join(configDir(), 'context-guard-data');
  const dir = path.join(base, 'handoffs', projectKey(carryOverRoot(cwd)));
  return {
    dir,
    handoff: path.join(dir, 'handoff.md'),
    snapshot: path.join(dir, 'snapshot.md'),
    offered: path.join(dir, 'offered.json'),
  };
}

function statePath(sessionId) {
  const safe = String(sessionId || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '');
  return path.join(os.tmpdir(), `claude-context-guard-${safe}.json`);
}

function safeSessionId(id) {
  return String(id || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '');
}

function ago(ms) {
  const min = Math.round(ms / 60000);
  if (min < 60) return `${Math.max(min, 1)} min`;
  const h = Math.round(min / 60);
  return h < 48 ? `${h} h` : `${Math.round(h / 24)} days`;
}

// ---------------------------------------------------------------------------------------------
// UserPromptSubmit: warnings

function message(pct, used, size, level, levels) {
  const usedK = Math.round(used / 1000);
  const sizeK = Math.round(size / 1000);
  const top = levels[levels.length - 1];
  const carry = carryOverEnabled();
  if (level >= top) {
    return `Context ${pct}% full (${usedK}k/${sizeK}k tokens). Start a NEW chat now: answers this deep into a long session get less reliable, and auto-compact will soon drop detail. ` +
      (carry ? 'Claude is saving a handoff; your next chat in this project will offer to continue from it.'
             : 'Ask Claude for a handoff summary first, then paste it into the new chat.');
  }
  if (level >= (levels[levels.length - 2] || top)) {
    return `Context ${pct}% full (${usedK}k/${sizeK}k tokens). Wrap up the current task, or type /compact to keep going here for less; plan a new chat for the next topic. ` +
      (carry ? 'Say "handoff" to save one your next chat can pick up.' : 'Ask Claude for a handoff summary to carry over.');
  }
  return `Context ${pct}% full (${usedK}k/${sizeK}k tokens). Still fine. To keep going here for less, type /compact; if you're switching topics, a new chat gives sharper answers. ` +
    'Say "what\'s using my tokens" to see why.';
}

/** The nudge to compact a big chat, for the user and for Claude. */
function compactNudge(tokens) {
  const k = Math.round(tokens / 1000);
  return {
    systemMessage: `context-guard: This chat is ${k}k tokens, and Claude re-reads all of it before every reply. ` +
      'To keep working here for less, type /compact with a note on what to keep. Claude suggests one at the end of its reply.',
    note: `[context-guard] This chat's context is ${tokens} tokens, and every reply re-sends all of it. ` +
      'Answer the user\'s message normally first. Then end your reply with: one short line saying the chat is about ' +
      `${k}k tokens and that compacting keeps them in this same chat while cutting what each reply costs; ` +
      'then, alone in a code block, a ready-to-paste command: /compact keep: <the goal>; <decisions made, and why>; ' +
      '<files changed>; <what is broken or open>; <next steps>. Fill it in from this conversation: under 60 words, ' +
      'concrete names, paths and numbers, nothing generic. Do not run /compact or start a new chat yourself.',
  };
}

function handoffInstruction(input) {
  const p = handoffPaths(input.cwd);
  return `Save a handoff now: after answering, use your file-writing tool to write ${p.handoff} ` +
    `(create the folder if needed; overwrite any old file). Its first line must be exactly ` +
    `<!-- context-guard session: ${safeSessionId(input.session_id)} -->, followed by the sections ` +
    `"## Goal", "## Done so far" (decisions and why, files changed), "## Current state", ` +
    `"## Next steps" and "## Key facts to keep". Keep it under 40 lines, concrete, with file paths and commands. ` +
    `Then tell the user in one line that the handoff is saved and that their next new chat in this project will offer to continue from it.`;
}

function onPrompt(input) {
  const transcript = input.transcript_path;
  if (!transcript || !fs.existsSync(transcript)) return null;

  const usage = latestUsage(transcript);
  if (!usage) return null;

  const { size } = windowSize(usage.tokens, usage.model, input.cwd);
  const pct = Math.round((usage.tokens / size) * 100);
  const levels = thresholds();
  if (!levels.length) return null;

  const sp = statePath(input.session_id);
  let state = { warned: 0 };
  try { state = JSON.parse(fs.readFileSync(sp, 'utf8')); } catch { /* first run */ }
  const before = JSON.stringify(state);
  const save = () => { if (JSON.stringify(state) !== before) fs.writeFileSync(sp, JSON.stringify(state)); };

  // Size nudges: suggest /compact at each multiple of compactAt, as long as that comes before the
  // first percent warning (in a small window the percent warnings already cover it).
  const step = compactAt();
  const firstWarn = (levels[0] / 100) * size;
  const sizeLevel = step && step < firstWarn ? Math.floor(Math.min(usage.tokens, firstWarn - 1) / step) : 0;
  if (sizeLevel < (state.nudged || 0)) state.nudged = sizeLevel; // shrank (compact/clear): re-arm

  // Usage dropped (after /compact or /clear): re-arm the warnings.
  if (pct < levels[0]) {
    if (state.warned) state.warned = 0;
    if (sizeLevel > (state.nudged || 0)) {
      state.nudged = sizeLevel;
      save();
      const n = compactNudge(usage.tokens);
      return { systemMessage: `${n.systemMessage}`, hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: n.note } };
    }
    save();
    return null;
  }

  const crossed = levels.filter(l => pct >= l).pop();
  if (crossed <= (state.warned || 0)) { save(); return null; } // already warned at this level
  state.warned = crossed;
  save();

  const top = crossed >= levels[levels.length - 1];
  const carry = carryOverEnabled();
  let note = `[context-guard] The conversation context is ${pct}% full (${usage.tokens} of ~${size} tokens). ` +
    `Answer the user's message normally first. `;
  if (top && carry) {
    note += handoffInstruction(input) + ' Also tell them the context is full enough that they should start a new chat now.';
  } else if (top) {
    note += `Then end your reply with one short line telling them the context is ${pct}% full and that they should start a new chat now, offering to write a handoff summary to paste into it.`;
  } else {
    note += `Then end your reply with one short line telling them the context is ${pct}% full and that starting a new chat soon will keep answers sharp` +
      (carry ? `; if they say "handoff", save one as described by the context-guard skill.` : ', offering a handoff summary when they are ready.');
  }

  return {
    systemMessage: `⚠ context-guard: ${message(pct, usage.tokens, size, crossed, levels)}`,
    hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: note },
  };
}

// ---------------------------------------------------------------------------------------------
// PreCompact: mechanical snapshot

function clip(text, max) {
  const t = String(text).replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

/** Text the user actually typed, or '' for tool results, skill/system injections and commands. */
function userText(entry) {
  if (entry.type !== 'user' || entry.isMeta || entry.isSidechain) return '';
  const c = entry.message && entry.message.content;
  let text = '';
  if (typeof c === 'string') text = c;
  else if (Array.isArray(c)) {
    if (c.some(p => p && p.type === 'tool_result')) return '';
    text = c.filter(p => p && p.type === 'text').map(p => p.text).join(' ');
  }
  text = text.trim();
  // Slash commands, caveats and system reminders arrive wrapped in <tags>.
  if (!text || text.startsWith('<')) return '';
  return text;
}

/** A path relative to the project when it's inside it, otherwise as written. */
function displayPath(file, cwd) {
  if (!cwd) return file;
  try {
    const rel = path.relative(path.resolve(cwd), path.resolve(file));
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : file;
  } catch { return file; }
}

function buildSnapshot(input) {
  const entries = readEntries(input.transcript_path, SNAPSHOT_TAIL_BYTES);
  const requests = [];
  const files = [];
  let lastReply = '';
  let tokens = 0;

  for (const e of entries) {
    const u = userText(e);
    if (u) requests.push(u);
    if (e.type !== 'assistant' || e.isSidechain) continue;
    tokens = usageTokens(e) || tokens;
    const content = (e.message && e.message.content) || [];
    if (!Array.isArray(content)) continue;
    const text = content.filter(p => p && p.type === 'text').map(p => p.text).join('\n').trim();
    if (text) lastReply = text;
    for (const p of content) {
      if (!p || p.type !== 'tool_use' || !p.input) continue;
      if (!/^(Write|Edit|MultiEdit|NotebookEdit)$/.test(p.name)) continue;
      const f = p.input.file_path || p.input.notebook_path;
      if (f) {
        const i = files.indexOf(f);
        if (i !== -1) files.splice(i, 1);
        files.push(f);
      }
    }
  }
  if (!requests.length && !lastReply) return null;

  const lines = [
    `<!-- context-guard session: ${safeSessionId(input.session_id)} -->`,
    '# Session snapshot',
    '',
    `Saved automatically by context-guard before ${input.trigger === 'manual' ? '/compact' : 'auto-compact'} on ${new Date().toISOString()}` +
      (tokens ? `, with ${Math.round(tokens / 1000)}k tokens in context.` : '.'),
    `Project: ${input.cwd || 'unknown'}`,
    '',
    '> This is a mechanical record, not a summary: check it before relying on it.',
    '',
    '## Recent requests (oldest first)',
    ...requests.slice(-8).map(r => `- ${clip(r, 300)}`),
    '',
  ];
  if (files.length) lines.push('## Files changed', ...files.slice(-30).map(f => `- ${displayPath(f, input.cwd)}`), '');
  if (lastReply) lines.push("## Claude's last reply", ...clip(lastReply, 1500).match(/.{1,120}(\s|$)/g).map(l => `> ${l.trim()}`), '');
  return lines.join('\n');
}

function onPreCompact(input) {
  if (!carryOverEnabled()) return null;
  if (!input.transcript_path || !fs.existsSync(input.transcript_path)) return null;
  const snap = buildSnapshot(input);
  if (!snap) return null;
  const p = handoffPaths(input.cwd);
  fs.mkdirSync(p.dir, { recursive: true });
  fs.writeFileSync(p.snapshot, snap);
  return { systemMessage: `context-guard: saved a session snapshot before compacting. A new chat in this project will offer it.` };
}

// ---------------------------------------------------------------------------------------------
// SessionStart: offer to continue

/** The newest carry-over file for the project, or null. */
function latestCarryOver(cwd) {
  const p = handoffPaths(cwd);
  const found = [];
  for (const [kind, file] of [['handoff', p.handoff], ['snapshot', p.snapshot]]) {
    try { found.push({ kind, file, mtimeMs: fs.statSync(file).mtimeMs }); } catch { /* none */ }
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found[0] || null;
}

function goalOf(text, kind) {
  if (kind === 'handoff') {
    const m = text.match(/##\s*Goal\s*\n+([^\n#][^\n]*)/i) || text.match(/\*\*Goal:?\*\*:?\s*([^\n]+)/i);
    if (m) return clip(m[1].replace(/^[-*]\s*/, ''), 160);
  }
  const req = text.match(/##\s*Recent requests[^\n]*\n((?:- [^\n]*\n?)+)/i);
  if (req) {
    // The last request is often just "yes, do it": prefer the last one with some substance.
    const items = req[1].trim().split('\n').map(l => l.replace(/^- /, ''));
    const meaty = items.filter(t => t.split(/\s+/).length >= 6);
    return clip(meaty.length ? meaty[meaty.length - 1] : items[items.length - 1], 160);
  }
  return '';
}

function onSessionStart(input) {
  if (!carryOverEnabled()) return null;
  const source = input.source || 'startup';
  if (source !== 'startup' && source !== 'clear') return null; // not after resume/compact

  const found = latestCarryOver(input.cwd);
  if (!found) return null;

  const maxHours = Number(process.env.CONTEXT_GUARD_HANDOFF_MAX_AGE_HOURS) || 72;
  const age = Date.now() - found.mtimeMs;
  if (age > maxHours * 3600 * 1000) return null;

  const text = fs.readFileSync(found.file, 'utf8');
  const marker = text.match(SESSION_MARKER);
  if (marker && marker[1] === safeSessionId(input.session_id)) return null; // written by this session

  const p = handoffPaths(input.cwd);
  const offered = readJson(p.offered);
  if (offered && offered.file === found.file && offered.mtimeMs === found.mtimeMs) return null; // offered already
  fs.mkdirSync(p.dir, { recursive: true });
  fs.writeFileSync(p.offered, JSON.stringify({ file: found.file, mtimeMs: found.mtimeMs }));

  const goal = goalOf(text, found.kind);
  const what = found.kind === 'handoff' ? 'handoff' : 'auto-saved snapshot';
  const article = found.kind === 'handoff' ? 'a' : 'an';
  return {
    systemMessage: `📋 context-guard: found ${article} ${what} from your last session here (${ago(age)} ago)` +
      (goal ? `: "${goal}"` : '') + '. Say "continue" to pick up where you left off.',
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext:
        `[context-guard] A ${what} from a previous session in this project was saved ${ago(age)} ago at ${found.file}` +
        (goal ? ` (goal: "${goal}")` : '') + '. ' +
        `In your first reply, tell the user in one line that it exists and ask whether to continue from it ` +
        `(if their first message is clearly about something else, answer that and mention the handoff in one line at the end). ` +
        `If they want to continue, read that file and pick up from its next steps` +
        (found.kind === 'snapshot' ? ', remembering it is a mechanical record rather than a summary, so confirm the details with them.' : '.'),
    },
  };
}

// ---------------------------------------------------------------------------------------------
// CLI modes

function projectDirFor(cwd) {
  // Claude Code stores transcripts under ~/.claude/projects/<cwd with non-alphanumerics replaced by '-'>
  return path.join(configDir(), 'projects', projectKey(cwd));
}

function runReport() {
  const cwd = process.cwd();
  const dir = projectDirFor(cwd);
  let files = [];
  try {
    files = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl'))
      .map(f => ({ f: path.join(dir, f), t: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
  } catch { /* no dir */ }
  if (!files.length) {
    console.log(`No session transcript found for ${cwd} (looked in ${dir}).`);
  } else {
    const usage = latestUsage(files[0].f);
    if (!usage) console.log('No usage data in the newest transcript yet.');
    else {
      const { size, source } = windowSize(usage.tokens, usage.model, cwd);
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
  }
  const found = latestCarryOver(cwd);
  console.log(`Handoff: ${found ? `${found.kind}, saved ${ago(Date.now() - found.mtimeMs)} ago: ${found.file}`
    : `none yet (would be saved to ${handoffPaths(cwd).handoff})`}`);
}

// ---------------------------------------------------------------------------------------------
// Breakdown: where this chat's tokens go

const BREAKDOWN_WHOLE_BYTES = 64 * 1024 * 1024;
const BREAKDOWN_PART_BYTES = 16 * 1024 * 1024;
const CHARS_PER_TOKEN = 3.5; // rough average for this mix of prose, code and JSON schemas
const IMAGE_TOKENS = 1600;   // a typical screenshot

const toTok = chars => Math.round(chars / CHARS_PER_TOKEN);
const kTok = t => t >= 1e9 ? `${(t / 1e9).toFixed(1)}B` : t >= 1e6 ? `${(t / 1e6).toFixed(1)}M` : t >= 1000 ? `${(t / 1000).toFixed(1)}k` : String(Math.round(t));

function readHeadEntries(file, bytes) {
  const fd = fs.openSync(file, 'r');
  let text;
  try {
    const buf = Buffer.alloc(Math.min(bytes, fs.fstatSync(fd).size));
    fs.readSync(fd, buf, 0, buf.length, 0);
    text = buf.toString('utf8');
  } finally { fs.closeSync(fd); }
  const out = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t || t[0] !== '{') continue;
    try { out.push(JSON.parse(t)); } catch { /* cut line */ }
  }
  return out;
}

/** The whole transcript, or for a huge one its start (the listings) and end (the latest usage). */
function readAllEntries(file) {
  const size = fs.statSync(file).size;
  if (size <= BREAKDOWN_WHOLE_BYTES) return readEntries(file, size);
  return [...readHeadEntries(file, BREAKDOWN_PART_BYTES), ...readEntries(file, BREAKDOWN_PART_BYTES)];
}

/** One record per Claude call: a call often spans several transcript lines with the same usage. */
function apiCalls(entries) {
  const calls = [];
  const seen = new Set();
  entries.forEach((e, idx) => {
    if (e.type !== 'assistant' || e.isSidechain) return;
    const tokens = usageTokens(e);
    if (!tokens) return;
    const key = (e.message && e.message.id) || e.requestId || e.uuid || `#${idx}`;
    if (seen.has(key)) return;
    seen.add(key);
    const u = e.message.usage;
    calls.push({ idx, tokens, cacheRead: u.cache_read_input_tokens || 0, model: e.message.model || 'unknown' });
  });
  return calls;
}

/** Characters of text in a tool result, with images counted as a typical screenshot. */
function resultChars(content) {
  if (typeof content === 'string') return content.length;
  if (!Array.isArray(content)) return JSON.stringify(content || '').length;
  let n = 0;
  for (const p of content) {
    if (!p) continue;
    if (p.type === 'image') n += IMAGE_TOKENS * CHARS_PER_TOKEN;
    else if (typeof p.text === 'string') n += p.text.length;
    else n += JSON.stringify(p).length;
  }
  return n;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(p => (p && typeof p.text === 'string' ? p.text : '')).join(' ');
  return '';
}

function toolLabel(use, cwd) {
  const i = use.input || {};
  const target = i.file_path || i.notebook_path || i.path || i.command || i.pattern || i.url || i.description || i.query || '';
  const shown = (i.file_path || i.notebook_path) ? displayPath(target, cwd) : String(target).split('\n')[0];
  return shown ? `${use.name} ${clip(shown, 60)}` : use.name;
}

/** "mcp__server__tool" → "server"; anything else is one of Claude Code's own tools. */
function toolSource(name) {
  const m = /^mcp__(.+?)__/.exec(String(name));
  return m ? m[1] : 'built-in';
}

/** "plugin:skill" → "plugin"; unprefixed names are your own, the project's or built in. */
function namePrefix(line) {
  const name = line.replace(/^-\s*/, '').split(/:\s/)[0];
  return name.includes(':') ? name.split(':')[0] : '(your own / built-in)';
}

function addTo(map, key, chars, count = 1) {
  const g = map.get(key) || { chars: 0, count: 0 };
  g.chars += chars;
  g.count += count;
  map.set(key, g);
}

function topGroups(map, n = 4) {
  return [...map.entries()].sort((a, b) => b[1].chars - a[1].chars).slice(0, n);
}

/**
 * What a transcript says about where the tokens went. Claude Code records the skill, agent and
 * MCP listings, hook context and (in recent versions) the system prompt and tool definitions it
 * sends; everything is read from there, nothing is guessed from disk. Sizes are estimates.
 */
function analyze(entries, cwd) {
  const calls = apiCalls(entries);
  const att = type => entries.filter(e => e.attachment && e.attachment.type === type).map(e => e.attachment);
  const start = [];
  const listGroups = {};

  // Starting context, from what Claude Code recorded sending.
  const snap = att('prompt_snapshot').filter(s => s.tools).pop() || att('prompt_snapshot').pop();
  if (snap && Array.isArray(snap.systemPrompt)) {
    const chars = snap.systemPrompt.reduce((n, b) => n + (typeof b === 'string' ? b.length : textOf([b]).length), 0);
    start.push({ key: 'system', label: 'Claude Code system prompt', chars });
  }
  if (snap && snap.tools) {
    const tools = Array.isArray(snap.tools) ? snap.tools : Object.values(snap.tools);
    const bySource = new Map();
    let chars = 0;
    for (const t of tools) {
      const c = JSON.stringify(t).length;
      chars += c;
      addTo(bySource, toolSource(t && t.name), c);
    }
    start.push({ key: 'tools', label: `Tool definitions (${tools.length} tools)`, chars });
    listGroups.tools = bySource;
  }
  const skills = att('skill_listing').filter(s => typeof s.content === 'string');
  if (skills.length) {
    const lines = skills[0].content.split('\n').filter(l => l.startsWith('- '));
    const g = new Map();
    for (const l of lines) addTo(g, namePrefix(l), l.length + 1);
    start.push({ key: 'skills', label: `Skill list (${skills[0].skillCount || lines.length} skills)`, chars: skills[0].content.length });
    listGroups.skills = g;
  }
  const agentLines = att('agent_listing_delta').flatMap(a => (Array.isArray(a.addedLines) ? a.addedLines : []));
  if (agentLines.length) {
    const g = new Map();
    let chars = 0;
    for (const l of agentLines) { chars += String(l).length + 1; addTo(g, namePrefix(String(l)), String(l).length + 1); }
    start.push({ key: 'agents', label: `Agent list (${agentLines.length} agents)`, chars });
    listGroups.agents = g;
  }
  const mcp = new Map();
  const instructions = new Map();
  for (const a of att('mcp_instructions_delta')) {
    (a.addedNames || []).forEach((name, i) => {
      const block = String((a.addedBlocks || [])[i] || '');
      addTo(mcp, name, block.length);
      instructions.set(name, block);
    });
  }
  if (mcp.size) {
    start.push({ key: 'mcp', label: `MCP server instructions (${mcp.size} servers)`,
      chars: [...mcp.values()].reduce((n, g) => n + g.chars, 0) });
    listGroups.mcp = mcp;
  }
  const deferred = new Map();
  for (const a of att('deferred_tools_delta')) {
    const names = a.addedNames || [];
    names.forEach((name, i) => {
      const line = Array.isArray(a.addedLines) && a.addedLines[i] != null ? String(a.addedLines[i]) : String(name);
      addTo(deferred, toolSource(name), line.length + 1);
    });
  }
  if (deferred.size) {
    const n = [...deferred.values()].reduce((s, g) => s + g.count, 0);
    start.push({ key: 'deferred', label: `Names of tools loaded on demand (${n})`,
      chars: [...deferred.values()].reduce((s, g) => s + g.chars, 0) });
    listGroups.deferred = deferred;
  }
  const allToolNames = [
    ...(snap && snap.tools ? (Array.isArray(snap.tools) ? snap.tools : Object.values(snap.tools)).map(x => x && x.name) : []),
    ...att('deferred_tools_delta').flatMap(x => x.addedNames || []),
  ];
  const names = connectorNames(allToolNames, instructions);
  const hookCtx = new Map();
  for (const a of att('hook_additional_context')) addTo(hookCtx, a.hookName || a.hookEvent || 'hook', textOf(a.content).length || String(a.content || '').length);
  if (hookCtx.size) {
    start.push({ key: 'hooks', label: 'Text added by hooks', chars: [...hookCtx.values()].reduce((n, g) => n + g.chars, 0) });
    listGroups.hooks = hookCtx;
  }

  // Growth during the chat: tool results, and calls that hooks blocked.
  const uses = new Map();
  const byTool = new Map();
  const items = [];
  const blocked = [];
  entries.forEach((e, idx) => {
    const c = e.message && e.message.content;
    if (!Array.isArray(c) || e.isSidechain) return;
    if (e.type === 'assistant') for (const p of c) if (p && p.type === 'tool_use') uses.set(p.id, p);
    if (e.type !== 'user') return;
    for (const p of c) {
      if (!p || p.type !== 'tool_result') continue;
      const use = uses.get(p.tool_use_id) || { name: 'unknown tool', input: {} };
      const chars = resultChars(p.content);
      addTo(byTool, use.name, chars);
      items.push({ label: toolLabel(use, cwd), chars, name: use.name, idx });
      if (p.is_error && /hook (error|blocked)|blocked by (a |the )?hook/i.test(textOf(p.content))) {
        const next = calls.find(k => k.idx > idx);
        blocked.push({ label: toolLabel(use, cwd), resent: next ? next.tokens : 0 });
      }
    }
  });

  return {
    calls,
    first: calls[0] || null,
    last: calls[calls.length - 1] || null,
    totalSent: calls.reduce((n, k) => n + k.tokens, 0),
    cacheRead: calls.reduce((n, k) => n + k.cacheRead, 0),
    start, listGroups, byTool, names,
    items: items.sort((a, b) => b.chars - a.chars),
    blocked,
  };
}

/** Subagents run in their own context; their transcripts sit beside the main one. */
function subagentUsage(transcriptPath) {
  const dir = path.join(path.dirname(transcriptPath), path.basename(transcriptPath, '.jsonl'), 'subagents');
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')); } catch { return null; }
  let sent = 0;
  let count = 0;
  for (const f of files) {
    try {
      const calls = apiCalls(readAllEntries(path.join(dir, f)).map(e => ({ ...e, isSidechain: false })));
      if (calls.length) { count++; sent += calls.reduce((n, k) => n + k.tokens, 0); }
    } catch { /* unreadable */ }
  }
  return count ? { count, sent } : null;
}

const isConnectorId = name => /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(name);

/**
 * Connectors added in claude.ai are named by an ID. Guess a readable name from their tools
 * ("notion-search", "notion-fetch" → notion) or their instructions ("Claude Docs: …").
 */
function connectorNames(toolNames, instructions) {
  const byServer = new Map();
  for (const n of toolNames) {
    const m = /^mcp__(.+?)__(.+)$/.exec(String(n));
    if (!m || !isConnectorId(m[1])) continue;
    if (!byServer.has(m[1])) byServer.set(m[1], []);
    byServer.get(m[1]).push(m[2]);
  }
  const names = new Map();
  for (const [id, tools] of byServer) {
    const first = tools[0].split(/[-_]/)[0];
    if (tools.length >= 3 && first.length >= 3 && tools.every(x => x.split(/[-_]/)[0] === first)) names.set(id, first);
  }
  for (const [id, text] of instructions) {
    if (names.has(id) || !isConnectorId(id)) continue;
    const m = /^([A-Z][\w .]{1,24}?):\s/.exec(String(text).replace(/^##[^\n]*\n/, ''));
    if (m && m[1].split(' ').length <= 3) names.set(id, m[1]);
  }
  return names;
}

function shortName(name, names) {
  if (!isConnectorId(name)) return name;
  const known = names && names.get(name);
  return known ? `${known} (connector)` : `connector ${name.slice(0, 8)}`;
}

function groupLine(map, unit, names) {
  return topGroups(map).map(([k, g]) => `${shortName(k, names)} ${kTok(toTok(g.chars))}` +
    (unit && g.count > 1 ? ` (${g.count} ${unit})` : '')).join(' · ');
}

function tips(a, size) {
  const out = [];
  const startTok = a.first ? a.first.tokens : 0;
  const pctStart = startTok / size;
  if (startTok && a.calls.length > 1) {
    out.push(`Every Claude call re-sends the whole context. This chat started at ${kTok(startTok)} before any work, ` +
      `so ${a.calls.length} calls re-sent about ${kTok(startTok * a.calls.length)} of setup alone. ` +
      'One chat per task, and fewer back-and-forth steps, keep this down.');
  }
  const tools = a.listGroups.tools;
  if (tools) {
    const connectors = topGroups(tools, 10).filter(([k]) => k !== 'built-in');
    const big = connectors.filter(([, g]) => toTok(g.chars) >= 3000).slice(0, 3);
    if (big.length) {
      out.push(`Connectors and MCP servers put their tools in every chat: ${big.map(([k, g]) => `${shortName(k, a.names)} ≈${kTok(toTok(g.chars))}`).join(', ')}. ` +
        'Turn off the ones this project does not use.');
    }
  }
  const plugins = new Map();
  for (const key of ['skills', 'agents']) {
    for (const [k, g] of (a.listGroups[key] || new Map())) {
      if (k.startsWith('(')) continue;
      addTo(plugins, k, g.chars, g.count);
    }
  }
  const heavy = topGroups(plugins, 3).filter(([, g]) => g.count >= 40 || toTok(g.chars) >= 3000);
  if (heavy.length) {
    out.push(`Big plugins: ${heavy.map(([k, g]) => `${k} lists ${g.count} skills and agents (≈${kTok(toTok(g.chars))})`).join('; ')}. ` +
      'Disable a plugin in projects that do not need it.');
  }
  if (a.blocked.length >= 2) {
    const wasted = a.blocked.reduce((n, b) => n + b.resent, 0);
    out.push(`Hooks blocked ${a.blocked.length} tool calls, and each retry re-sent the whole context (≈${kTok(wasted)} in all). ` +
      'If a hook keeps blocking routine steps, loosen or turn off that hook.');
  }
  const huge = a.items.filter(i => toTok(i.chars) >= 8000).slice(0, 2);
  if (huge.length) {
    out.push(`Large tool output stays in context for the rest of the chat: ${huge.map(i => `${i.label} ≈${kTok(toTok(i.chars))}`).join('; ')}. ` +
      'Ask for the part you need (a line range, a filtered command) instead of the whole thing.');
  }
  if (pctStart >= 0.3) {
    out.push(`The starting context alone is ${Math.round(pctStart * 100)}% of the window, so long chats fill up fast here.`);
  }
  return out;
}

function formatBreakdown(a, transcriptPath, cwd) {
  const lines = [];
  if (!a.first) return 'No Claude replies in this transcript yet, so there is nothing to measure.';
  const { size } = windowSize(a.last.tokens, a.last.model, cwd);
  const pct = t => `${Math.round((t / size) * 100)}%`;
  lines.push(`Where this chat's tokens go  (${path.basename(transcriptPath, '.jsonl')}, ${a.last.model})`, '');
  lines.push(`Context at the first reply:  ${kTok(a.first.tokens).padStart(7)}  (${pct(a.first.tokens)} of ${kTok(size)})`);
  lines.push(`Context now:                 ${kTok(a.last.tokens).padStart(7)}  (${pct(a.last.tokens)})`);
  lines.push(`Claude calls so far:         ${String(a.calls.length).padStart(7)}`);
  lines.push(`Tokens sent in total:        ${kTok(a.totalSent).padStart(7)}  (${Math.round((a.cacheRead / Math.max(a.totalSent, 1)) * 100)}% re-read from cache)`);
  const sub = subagentUsage(transcriptPath);
  if (sub) lines.push(`Subagents:                   ${kTok(sub.sent).padStart(7)}  sent by ${sub.count} subagent${sub.count > 1 ? 's' : ''}, in their own context`);
  lines.push('');

  if (a.start.length) {
    lines.push('What the chat starts with (≈ estimates):');
    const detail = { tools: ['tools'], skills: ['skills'], agents: ['agents'], mcp: [], deferred: ['tools'], hooks: [] };
    let sum = 0;
    for (const s of a.start.sort((x, y) => y.chars - x.chars)) {
      const t = toTok(s.chars);
      sum += t;
      const g = a.listGroups[s.key];
      const extra = g && s.key in detail ? `  ${groupLine(g, detail[s.key][0], a.names)}` : '';
      lines.push(`  ${s.label.padEnd(40)} ≈${kTok(t).padStart(6)}${extra}`);
    }
    const other = a.first.tokens - sum;
    if (other > 0) lines.push(`  ${'Your first message, memory files, other'.padEnd(40)} ≈${kTok(other).padStart(6)}`);
  } else {
    lines.push(`What the chat starts with: ${kTok(a.first.tokens)}. This Claude Code version does not record what is in it.`);
  }
  lines.push('');

  const grew = a.last.tokens - a.first.tokens;
  if (a.items.length) {
    const toolTok = a.items.reduce((n, i) => n + toTok(i.chars), 0);
    lines.push(`Added during the chat: ${kTok(Math.max(grew, 0))}, of which tool output ≈${kTok(toolTok)}`);
    lines.push(`  By tool: ${groupLine(a.byTool, 'calls')}`);
    lines.push('  Biggest single outputs:');
    for (const i of a.items.slice(0, 5)) lines.push(`    ≈${kTok(toTok(i.chars)).padStart(6)}  ${i.label}`);
    lines.push('  The rest is your messages and Claude\'s replies.');
  } else if (grew > 0) {
    lines.push(`Added during the chat: ${kTok(grew)}, all messages (no tool output).`);
  }
  if (a.blocked.length) {
    lines.push('', `Tool calls blocked by hooks: ${a.blocked.length} (each retry re-sent ≈${kTok(Math.round(a.blocked.reduce((n, b) => n + b.resent, 0) / a.blocked.length))})`);
  }

  const t = tips(a, size);
  if (t.length) {
    lines.push('', 'How to use fewer tokens:');
    t.forEach((tip, i) => lines.push(`  ${i + 1}. ${tip}`));
  }
  lines.push('', 'Sizes are estimates (about 3.5 characters per token), from what Claude Code recorded in this chat\'s transcript.');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------------------------
// Token page (--breakdown --html) and the chats ranking (--sessions)

const VIEW_MAX_ROWS = 10;
const SESSIONS_MAX_FILES = 300;

/** Is a source something the user can turn off (a connector, MCP server, plugin or hook)? */
function canTurnOff(key) {
  return key !== 'built-in' && !key.startsWith('(') && !/^ccd_/.test(key);
}

const FRIENDLY = {
  Claude_Browser: 'Built-in browser',
  'claude-artifacts': 'Artifacts (publishing pages)',
  'claude-in-chrome': 'Chrome browser control',
  'computer-use': 'Computer control',
  visualize: 'Inline charts',
};

/** A name a person recognises, with what kind of thing it is. */
function plainName(key, names, kind) {
  if (key === 'built-in') return "Claude Code's own tools";
  if (key.startsWith('(')) return 'Your own skills and agents';
  if (/^ccd_/.test(key)) return `Claude app tools (${key})`;
  if (FRIENDLY[key]) return FRIENDLY[key];
  if (isConnectorId(key)) {
    const known = names && names.get(key);
    return known ? `${known} connector` : `Connector ${key.slice(0, 8)}`;
  }
  return kind === 'plugin' ? `${key} plugin` : key;
}

/** The analysis as plain data for the page: one row per source the chat starts with. */
function viewData(a, transcriptPath, cwd) {
  const { size } = windowSize(a.last.tokens, a.last.model, cwd);
  const src = new Map();
  const put = (key, chars, part, kind) => {
    const s = src.get(key) || { chars: 0, parts: [], kind };
    s.chars += chars;
    if (part) s.parts.push(part);
    if (kind === 'plugin') s.kind = 'plugin';
    src.set(key, s);
  };
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const g = a.listGroups;
  const toolCount = new Map();
  for (const [k, v] of g.tools || []) toolCount.set(k, (toolCount.get(k) || 0) + v.count);
  for (const [k, v] of g.deferred || []) toolCount.set(k, (toolCount.get(k) || 0) + v.count);
  for (const [k, v] of g.tools || []) put(k, v.chars, null, 'server');
  for (const [k, v] of g.deferred || []) put(k, v.chars, null, 'server');
  for (const [k, v] of g.mcp || []) put(k, v.chars, null, 'server');
  for (const [k, n] of toolCount) put(k, 0, plural(n, 'tool'), 'server');
  for (const [k, v] of g.skills || []) put(k, v.chars, plural(v.count, 'skill'), 'plugin');
  for (const [k, v] of g.agents || []) put(k, v.chars, plural(v.count, 'agent'), 'plugin');

  const rows = [];
  for (const [k, v] of src) {
    const tech = k === 'built-in' || k.startsWith('(') ? '' : shortName(k, a.names);
    const label = plainName(k, a.names, v.kind);
    const detail = [tech && tech !== label && !label.includes(tech) ? tech : '', ...v.parts].filter(Boolean).join(' · ');
    rows.push({ label, detail, tokens: toTok(v.chars), off: canTurnOff(k) });
  }
  const sys = a.start.find(s => s.key === 'system');
  if (sys) rows.push({ label: "Claude Code's instructions", detail: 'always sent', tokens: toTok(sys.chars), off: false });
  for (const [k, v] of g.hooks || []) rows.push({ label: `${k} hook`, detail: 'text a hook adds', tokens: toTok(v.chars), off: true });
  rows.sort((x, y) => y.tokens - x.tokens);

  const kept = rows.slice(0, VIEW_MAX_ROWS);
  const rest = rows.slice(VIEW_MAX_ROWS);
  if (rest.length) {
    kept.push({ label: `${rest.length} small things`, detail: clip(rest.map(r => r.label).join(', '), 90),
      tokens: rest.reduce((n, r) => n + r.tokens, 0), off: false });
  }
  const other = a.first.tokens - rows.reduce((n, r) => n + r.tokens, 0);
  if (other > 0) kept.push({ label: 'Your first message, memory and project notes', detail: 'CLAUDE.md, git status', tokens: other, off: false });

  return {
    session: path.basename(transcriptPath, '.jsonl'),
    model: a.last.model,
    window: size,
    start: a.first.tokens,
    now: a.last.tokens,
    calls: a.calls.length,
    sent: a.totalSent,
    cachePct: Math.round((a.cacheRead / Math.max(a.totalSent, 1)) * 100),
    recorded: a.start.length > 0,
    rows: kept,
    cuttable: rows.filter(r => r.off).slice(0, 3),
    bigOutputs: a.items.filter(i => toTok(i.chars) >= 8000).slice(0, 2).map(i => ({ label: i.label.replace(/^mcp__(.+?)__/, '$1 '), tokens: toTok(i.chars) })),
    blocked: a.blocked.length,
    blockedResent: a.blocked.reduce((n, b) => n + b.resent, 0),
    made: new Date().toISOString(),
  };
}

/** One chat's totals, read from its transcript without keeping the entries. */
function sessionSummary(file) {
  const st = fs.statSync(file);
  const lines = st.size <= BREAKDOWN_WHOLE_BYTES ? fs.readFileSync(file, 'utf8').split('\n') : null;
  const entries = [];
  let title = '';
  let firstAsk = '';
  let cwd = '';
  const take = e => {
    if (!cwd && typeof e.cwd === 'string') cwd = e.cwd;
    if (e.type === 'custom-title' && e.customTitle) title = String(e.customTitle);
    else if (e.type === 'summary' && e.summary && !title) title = String(e.summary);
    else if (!firstAsk && e.type === 'user') firstAsk = userText(e);
    if (e.type === 'assistant') entries.push(e);
  };
  if (lines) {
    for (const line of lines) {
      // Parse only the lines that matter: replies (usage), titles, and user messages until the first ask.
      if (!/"type":"(assistant|custom-title|summary)"/.test(line) && !(!firstAsk && line.includes('"type":"user"')) && !(!cwd && line.includes('"cwd"'))) continue;
      try { take(JSON.parse(line)); } catch { /* cut line */ }
    }
  } else {
    readAllEntries(file).forEach(take);
  }
  const calls = apiCalls(entries);
  if (!calls.length) return null;
  const sub = subagentUsage(file);
  return {
    id: path.basename(file, '.jsonl'),
    file,
    title: clip(title || firstAsk || 'Untitled chat', 70),
    project: cwd ? path.basename(carryOverRoot(cwd)) : path.basename(path.dirname(file)),
    calls: calls.length,
    start: calls[0].tokens,
    now: calls[calls.length - 1].tokens,
    sent: calls.reduce((n, k) => n + k.tokens, 0) + (sub ? sub.sent : 0),
    last: st.mtimeMs,
  };
}

/** Every chat active in the last `days` days, in all projects, biggest first. */
function recentSessions(days) {
  const root = path.join(configDir(), 'projects');
  const since = Date.now() - days * 86400000;
  const files = [];
  let dirs = [];
  try { dirs = fs.readdirSync(root); } catch { return []; }
  for (const d of dirs) {
    let names = [];
    try { names = fs.readdirSync(path.join(root, d)).filter(f => f.endsWith('.jsonl')); } catch { continue; }
    for (const f of names) {
      const p = path.join(root, d, f);
      try { const t = fs.statSync(p).mtimeMs; if (t >= since) files.push({ p, t }); } catch { /* gone */ }
    }
  }
  files.sort((x, y) => y.t - x.t);
  const out = [];
  for (const { p } of files.slice(0, SESSIONS_MAX_FILES)) {
    try { const s = sessionSummary(p); if (s) out.push(s); } catch { /* unreadable */ }
  }
  return out.sort((x, y) => y.sent - x.sent);
}

/** Why a chat cost what it did, in one plain sentence. */
function sessionWhy(s) {
  const setup = s.start * s.calls;
  if (s.calls <= 3) return 'Short chat.';
  if (setup >= s.sent * 0.5) {
    return `${s.calls} replies, and each one re-read the ${kTok(s.start)} setup.`;
  }
  return `${s.calls} replies, and the chat grew to ${kTok(s.now)}, all re-read on every reply.`;
}

function daysArg() {
  const i = process.argv.indexOf('--days');
  const n = i !== -1 ? Number(process.argv[i + 1]) : NaN;
  return n > 0 && n <= 90 ? n : 7;
}

function formatSessions(list, days, currentId) {
  if (!list.length) return `No chats in the last ${days} days.`;
  const total = list.reduce((n, s) => n + s.sent, 0);
  const lines = [`Which chats used the most tokens (last ${days} days, all projects): ${kTok(total)} in ${list.length} chats`, ''];
  const shown = list.slice(0, 10);
  const mine = list.find(s => s.id === currentId);
  if (mine && !shown.includes(mine)) shown.push(mine);
  shown.forEach(s => {
    const i = list.indexOf(s);
    const share = Math.round((s.sent / total) * 100);
    lines.push(`${String(i + 1).padStart(2)}. ${kTok(s.sent).padStart(6)}  ${String(share).padStart(3)}%  ${s.title}${s.id === currentId ? '  (this chat)' : ''}`);
    lines.push(`              ${s.project} · ${s.calls} replies · ${ago(Date.now() - s.last)} ago. ${sessionWhy(s)}`);
  });
  const diagnosed = shown.filter(s => s.diag);
  if (diagnosed.length) {
    lines.push('', 'Why the biggest chats cost so much, and how to fix it (estimates):');
    for (const s of diagnosed) lines.push('', formatDiagnosis(s));
  }
  lines.push('', 'Every reply re-reads the whole chat so far, so long chats cost the most. One chat per task keeps this down.');
  return lines.join('\n');
}

function runSessions() {
  const days = daysArg();
  const current = pickTranscript(process.cwd());
  const id = current ? path.basename(current, '.jsonl') : null;
  const list = recentSessions(days);
  diagnoseTop(list, id);
  console.log(formatSessions(list, days, id));
}

const DIAGNOSE_TOP = 3;
const SPLIT_EVERY = 100; // replies per chat, for the "start new chats" estimate

/** What kind of output a tool gives, in plain words, with the fix for when it piles up. */
function outputKind(name) {
  const n = String(name);
  if (/screenshot|computer|Browser|chrome|preview_|zoom/i.test(n)) {
    return { key: 'screens', label: 'Screenshots and pages in the browser', fix: 'Ask Claude to read pages as text instead of taking screenshots, and to take fewer of them.' };
  }
  if (/^(Read|NotebookRead)$/.test(n)) {
    return { key: 'files', label: 'Files Claude read', fix: 'Ask Claude to read only the part of a file it needs (a function or a line range), not whole files.' };
  }
  if (/^(Bash|PowerShell|BashOutput)$/.test(n)) {
    return { key: 'commands', label: 'Command output', fix: 'Ask for shorter command output: only the errors, or the last lines.' };
  }
  if (/^(Grep|Glob|LS)$/.test(n)) {
    return { key: 'search', label: 'Code searches', fix: 'Ask for narrower searches (one folder, file names only).' };
  }
  if (/web|fetch|search/i.test(n)) {
    return { key: 'web', label: 'Web pages and searches', fix: 'Ask for a short summary of a page instead of the whole page.' };
  }
  if (/^(Agent|Task)$/.test(n)) {
    return { key: 'agents', label: 'Subagent reports', fix: 'Ask subagents for a short report.' };
  }
  const m = /^mcp__(.+?)__/.exec(n);
  if (m) {
    const who = plainName(m[1], null, 'server');
    return { key: `mcp:${m[1]}`, label: `${who} results`, fix: `Ask ${who} for fewer or shorter results.` };
  }
  return { key: n, label: `${n} output`, fix: `Ask for less ${n} output.` };
}

/** Where the chat was compacted or cleared: the context dropped by more than 30% between calls. */
function resets(calls) {
  const out = [];
  for (let i = 1; i < calls.length; i++) if (calls[i].tokens < calls[i - 1].tokens * 0.7) out.push(i);
  return out;
}

/**
 * How many calls re-read something added at transcript line `idx`: the calls after it, up to the
 * next compaction, which drops it from the chat.
 */
function callsAfter(calls, idx, drops) {
  let lo = 0;
  let hi = calls.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (calls[mid].idx > idx) hi = mid; else lo = mid + 1; }
  const end = drops.find(d => d > lo);
  return (end === undefined ? calls.length : end) - lo;
}

/**
 * Why one chat cost what it did, split into parts that add up to its total, and what would fix
 * each. A thing added to the chat is paid for again on every later reply, so its cost is its
 * size times the replies after it.
 */
function diagnoseSession(s) {
  const entries = readAllEntries(s.file);
  const cwd = (entries.find(e => typeof e.cwd === 'string') || {}).cwd || '';
  const a = analyze(entries, cwd);
  if (!a.first) return null;
  const calls = a.calls;
  const n = calls.length;
  const mainSent = a.totalSent;

  const drops = resets(calls);
  const kinds = new Map();
  for (const it of a.items) {
    const k = outputKind(it.name);
    const g = kinds.get(k.key) || { ...k, size: 0, cost: 0, count: 0 };
    const t = toTok(it.chars);
    g.size += t;
    g.cost += t * callsAfter(calls, it.idx, drops);
    g.count++;
    kinds.set(k.key, g);
  }
  // What the conversation itself adds: Claude's writing (replies, code it writes, reasoning) and yours.
  const talk = { claude: { size: 0, cost: 0 }, you: { size: 0, cost: 0 } };
  entries.forEach((e, idx) => {
    if (e.isSidechain || !e.message) return;
    let chars = 0;
    let who = null;
    if (e.type === 'assistant' && Array.isArray(e.message.content)) {
      who = 'claude';
      for (const p of e.message.content) {
        if (!p) continue;
        if (p.type === 'tool_use') chars += JSON.stringify(p.input || {}).length;
        else if (typeof p.text === 'string') chars += p.text.length;
        else if (typeof p.thinking === 'string') chars += p.thinking.length;
      }
    } else if (e.type === 'user') {
      who = 'you';
      chars = userText(e).length;
    }
    if (!who || !chars) return;
    const t = toTok(chars);
    talk[who].size += t;
    talk[who].cost += t * callsAfter(calls, idx, drops);
  });
  const setupCost = a.first.tokens * n;
  const outputs = [...kinds.values()];
  outputs.push({ key: 'claude', label: 'What Claude wrote (replies, code, reasoning)', fix: '', size: talk.claude.size, cost: talk.claude.cost, count: 0 });
  outputs.push({ key: 'you', label: 'Your messages', fix: 'Keep messages short: paste only the part of a long document or log you need.', size: talk.you.size, cost: talk.you.cost, count: 0 });
  // Output sizes are estimates; never let them claim more than what's left after the setup.
  const room = Math.max(mainSent - setupCost, 0);
  const raw = outputs.reduce((t, k) => t + k.cost, 0);
  if (raw > room) for (const k of outputs) k.cost = Math.round((k.cost * room) / raw);
  outputs.sort((x, y) => y.cost - x.cost);
  const outputCost = outputs.reduce((t, k) => t + k.cost, 0);
  const talkCost = Math.max(mainSent - setupCost - outputCost, 0);
  const sub = s.sent - mainSent;

  const parts = [{ label: `Setup re-read on every reply (${kTok(a.first.tokens)} × ${n})`, cost: setupCost }];
  for (const k of outputs.slice(0, 5)) {
    if (k.cost < mainSent * 0.03) continue;
    const what = k.count ? `${k.count} time${k.count === 1 ? '' : 's'}, ${kTok(k.size)} in all` : `${kTok(k.size)} in all`;
    parts.push({ label: `${k.label} (${what}), re-read on later replies`, cost: k.cost });
  }
  if (talkCost >= mainSent * 0.03) parts.push({ label: 'Other: summaries after compaction, system notes, and what the size estimates miss', cost: talkCost });
  if (drops.length) parts.compacted = drops.length;
  if (sub > 0) parts.push({ label: 'Subagents (their own chats)', cost: sub });
  parts.sort((x, y) => y.cost - x.cost);

  // Fixes, each with what it would have saved in this chat (estimates).
  const fixes = [];
  if (n > SPLIT_EVERY) {
    let split = 0;
    let base = calls[0].tokens;
    calls.forEach((c, i) => {
      if (i % SPLIT_EVERY === 0) base = c.tokens;
      split += a.first.tokens + Math.max(c.tokens - base, 0);
    });
    const saves = Math.max(mainSent - split, 0);
    if (saves > 0) {
      fixes.push({ text: `Start a new chat for each task, or about every ${SPLIT_EVERY} replies (say "handoff" first, then "continue" in the new chat).`, saves });
    }
  }
  for (const k of outputs.filter(o => o.fix).slice(0, 2)) {
    if (k.cost >= mainSent * 0.1) fixes.push({ text: k.fix, saves: Math.round(k.cost / 2), half: true });
  }
  const view = viewData(a, s.file, cwd);
  const cut = view.cuttable.reduce((t, r) => t + r.tokens, 0);
  if (cut >= 3000) {
    fixes.push({ text: `In ${s.project}, turn off what it doesn't use: ${view.cuttable.map(r => r.label).join(', ')} (${kTok(cut)} of setup per reply).`, saves: cut * n });
  }
  if (a.blocked.length >= 2) {
    const resent = a.blocked.reduce((t, b) => t + b.resent, 0);
    fixes.push({ text: `Loosen the hook that blocked ${a.blocked.length} steps; each retry re-read the whole chat.`, saves: resent });
  }
  fixes.sort((x, y) => y.saves - x.saves);
  return { parts, fixes, total: s.sent, compacted: drops.length };
}

/** Diagnoses the biggest chats (and the current one), skipping any that can't be read. */
function diagnoseTop(list, currentId) {
  const picks = list.slice(0, DIAGNOSE_TOP);
  const mine = list.find(s => s.id === currentId);
  if (mine && !picks.includes(mine)) picks.push(mine);
  for (const s of picks) {
    try { s.diag = diagnoseSession(s); } catch { s.diag = null; }
  }
}

function fixNote(f) {
  return f.half ? ', by halving it' : '';
}

function formatDiagnosis(s) {
  const d = s.diag;
  const lines = [`  Why "${s.title}" used ${kTok(s.sent)}${d.compacted ? ` (compacted ${d.compacted} time${d.compacted > 1 ? 's' : ''})` : ''}:`];
  for (const p of d.parts) lines.push(`    ${kTok(p.cost).padStart(7)}  ${String(Math.round((p.cost / Math.max(d.total, 1)) * 100)).padStart(3)}%  ${p.label}`);
  if (d.fixes.length) {
    lines.push('  How to fix it:');
    d.fixes.slice(0, 4).forEach((f, i) => lines.push(`    ${i + 1}. ${f.text} Would have saved about ${kTok(f.saves)}${fixNote(f)}.`));
  }
  return lines.join('\n');
}

/** The "why" and "how to fix it" of one chat, for the page. */
function diagnosisHtml(d) {
  const top = Math.max(1, ...d.parts.map(p => p.cost));
  const parts = d.parts.map(p => `<div class="part"><span>${esc(p.label)}</span><span class="pbar"><span style="width:${((p.cost / top) * 100).toFixed(1)}%"></span></span><span class="num">${kTok(p.cost)}</span></div>`).join('');
  const fixes = d.fixes.slice(0, 4).map(f => `<li>${esc(f.text)} <span class="save">Saves about ${kTok(f.saves)}${esc(fixNote(f))}</span></li>`).join('');
  return `<div class="diag"><div class="dh">Why it used so much${d.compacted ? ` <span class="sub">(compacted ${d.compacted}×)</span>` : ''}</div>${parts}` +
    (fixes ? `<div class="dh">How to fix it</div><ol>${fixes}</ol>` : '') + '</div>';
}

/** Text from the transcript, safe to put in HTML text and attributes. */
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/**
 * A self-contained page in plain words: no network, no scripts, so it reads the same in the
 * Claude app's preview as in a browser. Transcript text is escaped.
 */
function renderHtml(data, sessions, days) {
  const pct = t => Math.round((t / data.window) * 100);
  const total = sessions.reduce((n, s) => n + s.sent, 0);
  const maxSent = Math.max(1, ...sessions.map(s => s.sent));
  const bar = (w, color) => `<div class="track"><div class="fill" style="width:${Math.max(w, 0.5).toFixed(1)}%;background:${color}"></div></div>`;

  const shown = sessions.slice(0, 10);
  const mine = sessions.find(s => s.id === data.session);
  if (mine && !shown.includes(mine)) shown.push(mine);
  const chatRows = shown.map(s => {
    const me = s.id === data.session;
    return `<div class="chat${me ? ' me' : ''}"><div class="top"><span class="title">${esc(s.title)}${me ? '<span class="tag">this chat</span>' : ''}</span><span class="num">${kTok(s.sent)}</span></div>` +
      bar((s.sent / maxSent) * 100, me ? 'var(--on)' : 'var(--fix)') +
      `<div class="sub">${esc(s.project)} · ${s.calls} replies · ${esc(ago(Date.now() - s.last))} ago · ${Math.round((s.sent / Math.max(total, 1)) * 100)}% of all. ${esc(sessionWhy(s))}</div>` +
      (s.diag ? diagnosisHtml(s.diag) : '') + '</div>';
  }).join('\n');
  const chatsSec = sessions.length ? `
<section><h2>1. Which chats used the most</h2>
<p>All your chats in the last ${days} days: <b>${kTok(total)}</b> tokens across ${sessions.length} chats. Every time Claude replies, it re-reads the whole chat so far, so <b>long chats cost the most</b>. The biggest ones show why, and how to fix it (estimates).</p>
${chatRows}</section>` : '';

  const convo = Math.max(data.now - data.start, 0);
  const thisSec = `
<section><h2>${sessions.length ? '2. ' : ''}Why this chat costs so much</h2>
<p>Before each reply, Claude re-reads two things:</p>
<div class="split"><div style="flex-grow:${data.start};background:var(--fix)"></div><div style="flex-grow:${convo || 0.001};background:var(--on)"></div></div>
<div class="legend"><span><span class="sw" style="background:var(--fix)"></span>Setup, the same in every chat: <b>${kTok(data.start)}</b></span><span><span class="sw" style="background:var(--on)"></span>This conversation so far: <b>${kTok(convo)}</b></span></div>
<p>That's <b>${kTok(data.now)}</b> per reply now (${pct(data.now)}% of the ${kTok(data.window)} limit). Over ${data.calls} replies it adds up to <b>${kTok(data.sent)}</b>.</p></section>`;

  const maxRow = Math.max(1, ...data.rows.map(r => r.tokens));
  const setupRows = data.rows.map(r => `<div class="row"><div><div>${esc(r.label)}</div><div class="sub">${esc(r.detail)}</div></div>` +
    bar((r.tokens / maxRow) * 100, r.off ? 'var(--on)' : 'var(--fix)') +
    `<div class="num">${kTok(r.tokens)}</div><div class="${r.off ? 'can' : 'fixed'}">${r.off ? 'You can turn off' : 'Always there'}</div></div>`).join('\n');
  const setupSec = data.recorded ? `
<section><h2>${sessions.length ? '3. ' : ''}What's in the ${kTok(data.start)} setup</h2>
<p>This is sent with every reply, in every chat in this project. The orange ones are connectors and plugins you can turn off where you don't need them.</p>
${setupRows}</section>` : '';

  const cut = data.cuttable.reduce((n, r) => n + r.tokens, 0);
  const todo = [];
  if (data.calls >= 40 || data.now >= data.start * 2) {
    todo.push(`<b>Start a new chat for each new task.</b> This chat re-reads ${kTok(data.now)} per reply; a new one starts at ${kTok(data.start)}.`);
  }
  if (cut >= 3000) {
    todo.push(`<b>Turn off what you don't use here:</b> ${data.cuttable.map(r => `${esc(r.label)} (${kTok(r.tokens)})`).join(', ')}. That saves about ${kTok(cut)} on every reply.`);
  }
  if (data.bigOutputs.length) {
    todo.push(`<b>Ask for less output.</b> ${data.bigOutputs.map(o => `${esc(o.label)} added ${kTok(o.tokens)}`).join('; ')}, and it stays for the rest of the chat. Ask for the part you need.`);
  }
  if (data.blocked >= 2) {
    todo.push(`<b>Check your hooks.</b> They blocked ${data.blocked} steps, and each retry re-read the whole chat (${kTok(data.blockedResent)} in all).`);
  }
  const todoSec = todo.length ? `<section><h2>What you can do</h2><ol>${todo.map(t => `<li>${t}</li>`).join('')}</ol></section>` : '';

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Where your tokens go</title>
<style>
:root{--bg:#fafaf8;--ink:#1a1a1a;--ink2:#5f5e5a;--ink3:#878787;--line:rgba(11,11,11,.1);--tint:#f1efe8;--on:#f47230;--fix:#b4b2a9;--onbg:#fdebe2;--onink:#993c1d;color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--bg:#131313;--ink:#efefef;--ink2:#b4b2a9;--ink3:#878787;--line:rgba(255,255,255,.1);--tint:#262624;--on:#e76624;--fix:#5f5e5a;--onbg:#3a2218;--onink:#f5c4b3}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:720px;margin:0 auto;padding:2rem 1.25rem 3rem}h1{font-size:24px;font-weight:500;margin:0 0 .25rem}h2{font-size:18px;font-weight:500;margin:2.25rem 0 .5rem}
p{margin:.25rem 0 .75rem;color:var(--ink2)}p b,li b{color:var(--ink);font-weight:500}
.lead{font-size:16px}
.chat{padding:10px 0;border-top:.5px solid var(--line)}.chat .top{display:flex;justify-content:space-between;gap:12px}.chat .title{font-weight:500}
.chat.me .title{color:var(--onink)}.tag{font-size:11px;background:var(--onbg);color:var(--onink);border-radius:4px;padding:1px 6px;margin-left:8px;vertical-align:2px}
.track{height:10px;background:var(--tint);border-radius:3px;overflow:hidden;margin:5px 0}.fill{height:100%;border-radius:0 3px 3px 0}
.sub{font-size:12.5px;color:var(--ink3)}.num{font-variant-numeric:tabular-nums;font-weight:500;white-space:nowrap}
.split{display:flex;height:28px;border-radius:6px;overflow:hidden;margin:.5rem 0}.split div{border-right:2px solid var(--bg)}
.legend{display:flex;gap:18px;flex-wrap:wrap;font-size:13px;color:var(--ink2);margin-bottom:.5rem}.legend b{color:var(--ink);font-weight:500}
.sw{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:6px;vertical-align:-1px}
.row{display:grid;grid-template-columns:minmax(0,1.3fr) minmax(0,1fr) 56px 120px;gap:12px;align-items:center;padding:8px 0;border-top:.5px solid var(--line);font-size:14px}
.row .num{text-align:right}.can,.fixed{font-size:12px;border-radius:4px;padding:2px 8px;text-align:center}.can{background:var(--onbg);color:var(--onink)}.fixed{background:var(--tint);color:var(--ink2)}
ol{padding-left:1.25rem}li{margin:.6rem 0;color:var(--ink2)}
.foot{margin-top:2.5rem;font-size:12px;color:var(--ink3)}
.diag{margin:.6rem 0 .4rem;padding:.75rem 1rem;background:var(--tint);border-radius:8px;font-size:13.5px}.dh{font-weight:500;margin:.25rem 0 .4rem}
.part{display:grid;grid-template-columns:minmax(0,1fr) 110px 56px;gap:10px;align-items:center;padding:2px 0;color:var(--ink2)}
.pbar{height:8px;background:var(--bg);border-radius:3px;overflow:hidden}.pbar span{display:block;height:100%;background:var(--fix)}
.part .num{text-align:right;color:var(--ink)}.diag ol{margin:.25rem 0}.diag li{margin:.35rem 0}.save{color:var(--onink);font-weight:500;white-space:nowrap}
</style></head><body><main>
<h1>Where your tokens go</h1>
<p class="lead">Claude doesn't remember a chat between replies. Each time it answers, it reads the <b>whole chat again</b>, plus a fixed setup. That's what uses your tokens.</p>
${chatsSec}
${thisSec}
${setupSec}
${todoSec}
<div class="foot">Sizes of the setup parts are estimates (about 3.5 characters per token); totals come from Claude Code's own counts. ${data.cachePct}% of this chat's tokens were re-read from cache, which costs less. Made by context-guard on ${esc(new Date(data.made).toLocaleString())}. Nothing on this page was sent anywhere.</div>
</main></body></html>
`;
}

/** Where --html writes: --out <file>, or the project's folder under the config dir. */
function htmlPath(cwd) {
  const i = process.argv.indexOf('--out');
  if (i !== -1 && process.argv[i + 1]) return path.resolve(process.argv[i + 1]);
  return path.join(handoffPaths(cwd).dir, 'breakdown.html');
}

/** The newest transcript for the cwd, or the one named with --transcript. */
function pickTranscript(cwd) {
  const i = process.argv.indexOf('--transcript');
  if (i !== -1 && process.argv[i + 1]) return process.argv[i + 1];
  const dir = projectDirFor(cwd);
  try {
    return fs.readdirSync(dir).filter(f => f.endsWith('.jsonl'))
      .map(f => ({ f: path.join(dir, f), t: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t)[0].f;
  } catch { return null; }
}

function runBreakdown() {
  const cwd = process.cwd();
  const file = pickTranscript(cwd);
  if (!file || !fs.existsSync(file)) {
    console.log(`No session transcript found for ${cwd} (looked in ${projectDirFor(cwd)}).`);
    return;
  }
  const a = analyze(readAllEntries(file), cwd);
  console.log(formatBreakdown(a, file, cwd));
  if (process.argv.includes('--html') && a.first) {
    const out = htmlPath(cwd);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    const list = recentSessions(daysArg());
    diagnoseTop(list, path.basename(file, '.jsonl'));
    fs.writeFileSync(out, renderHtml(viewData(a, file, cwd), list, daysArg()));
    console.log(`\nToken page saved: ${out}`);
  }
}

function runHandoffPath() {
  const p = handoffPaths(process.cwd());
  fs.mkdirSync(p.dir, { recursive: true });
  console.log(p.handoff);
}

// ---------------------------------------------------------------------------------------------
// Entry point

const HANDLERS = {
  prompt: onPrompt,
  UserPromptSubmit: onPrompt,
  'pre-compact': onPreCompact,
  PreCompact: onPreCompact,
  'session-start': onSessionStart,
  SessionStart: onSessionStart,
};

function hookArg() {
  const i = process.argv.indexOf('--hook');
  return i !== -1 ? process.argv[i + 1] : null;
}

if (process.argv.includes('--sessions')) {
  runSessions();
} else if (process.argv.includes('--breakdown')) {
  runBreakdown();
} else if (process.argv.includes('--report')) {
  runReport();
} else if (process.argv.includes('--handoff-path')) {
  runHandoffPath();
} else {
  let data = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', c => (data += c));
  process.stdin.on('end', () => {
    try {
      if (process.env.CONTEXT_GUARD_DISABLE !== '1') {
        const input = JSON.parse(data || '{}');
        const handler = HANDLERS[hookArg()] || HANDLERS[input.hook_event_name] || onPrompt;
        const out = handler(input);
        if (out) process.stdout.write(JSON.stringify(out));
      }
    } catch { /* never block the user */ }
    process.exit(0);
  });
}
