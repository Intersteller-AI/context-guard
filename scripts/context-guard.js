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
 *                         at the top level ask Claude to save a handoff file. (Default mode.)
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
 *                         Add --html to also save an interactive page (--out <file> to choose where).
 *
 * Config (environment variables, all optional):
 *   CONTEXT_GUARD_WINDOW            window size in tokens. Default: Claude Code's own
 *                                   autoCompactWindow setting (per model, then global), else
 *                                   200000, or 1000000 once usage passes 200k
 *   CONTEXT_GUARD_THRESHOLDS        comma-separated percents (default: 60,80,90)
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
    return `Context ${pct}% full (${usedK}k/${sizeK}k tokens). Wrap up the current task and plan to start a new chat soon. ` +
      (carry ? 'Say "handoff" to save one your next chat can pick up.' : 'Ask Claude for a handoff summary to carry over.');
  }
  return `Context ${pct}% full (${usedK}k/${sizeK}k tokens). Still fine, but if you're switching topics, a new chat will give sharper answers. ` +
    'Say "what\'s using my tokens" to see why.';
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

  // Usage dropped (after /compact or /clear): re-arm the warnings.
  if (pct < levels[0]) {
    if (state.warned) fs.writeFileSync(sp, JSON.stringify({ warned: 0 }));
    return null;
  }

  const crossed = levels.filter(l => pct >= l).pop();
  if (crossed <= (state.warned || 0)) return null; // already warned at this level
  fs.writeFileSync(sp, JSON.stringify({ warned: crossed }));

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
const kTok = t => t >= 1e6 ? `${(t / 1e6).toFixed(1)}M` : t >= 1000 ? `${(t / 1000).toFixed(1)}k` : String(Math.round(t));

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
      items.push({ label: toolLabel(use, cwd), chars });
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
// Breakdown as an interactive page (--breakdown --html)

const VIEW_MAX_ROWS = 12;

/** Is a source something the user can turn off (a connector, MCP server, plugin or hook)? */
function canTurnOff(key) {
  return key !== 'built-in' && !key.startsWith('(') && !/^ccd_/.test(key);
}

/** The analysis as plain data for the page: one row per source the chat starts with. */
function viewData(a, transcriptPath, cwd) {
  const { size } = windowSize(a.last.tokens, a.last.model, cwd);
  const src = new Map();
  const put = (key, chars, part) => {
    const s = src.get(key) || { chars: 0, parts: [] };
    s.chars += chars;
    if (part) s.parts.push(part);
    src.set(key, s);
  };
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const g = a.listGroups;
  for (const [k, v] of g.tools || []) put(k, v.chars, plural(v.count, 'tool'));
  for (const [k, v] of g.deferred || []) put(k, v.chars, `${plural(v.count, 'tool name')} loaded on demand`);
  for (const [k, v] of g.mcp || []) put(k, v.chars, 'instructions');
  for (const [k, v] of g.skills || []) put(k, v.chars, plural(v.count, 'skill'));
  for (const [k, v] of g.agents || []) put(k, v.chars, plural(v.count, 'agent'));

  const rows = [];
  for (const [k, v] of src) {
    const label = k === 'built-in' ? 'Built-in tools' : k.startsWith('(') ? 'Your own and built-in skills, agents' : shortName(k, a.names);
    rows.push({ label, detail: v.parts.join(' · '), tokens: toTok(v.chars), off: canTurnOff(k) });
  }
  const sys = a.start.find(s => s.key === 'system');
  if (sys) rows.push({ label: 'Claude Code system prompt', detail: 'core instructions', tokens: toTok(sys.chars), off: false });
  for (const [k, v] of g.hooks || []) rows.push({ label: `Hook: ${k}`, detail: 'text added at the start', tokens: toTok(v.chars), off: true });
  rows.sort((x, y) => y.tokens - x.tokens);

  const kept = rows.slice(0, VIEW_MAX_ROWS);
  const rest = rows.slice(VIEW_MAX_ROWS);
  if (rest.length) {
    kept.push({ label: `${rest.length} smaller sources`, detail: clip(rest.map(r => r.label).join(', '), 120),
      tokens: rest.reduce((n, r) => n + r.tokens, 0), off: false });
  }
  const other = a.first.tokens - rows.reduce((n, r) => n + r.tokens, 0);
  if (other > 0) kept.push({ label: 'Your first message, memory, other', detail: 'CLAUDE.md, git status and the like', tokens: other, off: false });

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
    outputs: a.items.slice(0, 8).map(i => ({ label: i.label, tokens: toTok(i.chars) })),
    blocked: a.blocked.length,
    blockedResent: a.blocked.reduce((n, b) => n + b.resent, 0),
    tips: tips(a, size),
    made: new Date().toISOString(),
  };
}

/** Text from the transcript, safe to put in HTML text and attributes. */
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/**
 * A self-contained page: no network, no external files. Everything is written into the HTML, so
 * it reads the same in previews that don't run scripts (the Claude app shows local files that
 * way). The script only adds the toggles and the slider. Transcript text is escaped.
 */
function renderHtml(data) {
  const pct = t => Math.round((t / data.window) * 100);
  const made = new Date(data.made);
  const two = n => String(n).padStart(2, '0');
  const when = `${made.getFullYear()}-${two(made.getMonth() + 1)}-${two(made.getDate())} ${two(made.getHours())}:${two(made.getMinutes())}`;
  const max = Math.max(1, ...data.rows.map(r => r.tokens));
  const color = r => (r.off ? 'var(--on)' : 'var(--fix)');

  const stack = data.rows.map((r, i) =>
    `<div class="seg" data-i="${i}" title="${esc(r.label)} ${kTok(r.tokens)}" style="flex-grow:${r.tokens};background:${color(r)}"></div>`).join('');
  const rows = data.rows.map((r, i) => `<div class="row" data-i="${i}">` +
    (r.off ? `<input type="checkbox" id="r${i}" checked aria-label="Keep ${esc(r.label)}">` : '<span class="lock" title="Fixed or shared">—</span>') +
    `<${r.off ? `label for="r${i}"` : 'div'} class="name"><div>${esc(r.label)}</div><div class="sub">${esc(r.detail)}</div></${r.off ? 'label' : 'div'}>` +
    `<div class="track"><div class="fill" style="width:${((r.tokens / max) * 100).toFixed(1)}%;background:${color(r)}"></div></div>` +
    `<div class="tk">${kTok(r.tokens)}</div></div>`).join('\n');
  const canCut = data.rows.filter(r => r.off).reduce((n, r) => n + r.tokens, 0);

  const startSec = data.recorded ? `
<h2>What every call re-sends</h2>
<div class="note">Orange rows are ones you can turn off: about <b>${kTok(canCut)}</b> of the ${kTok(data.start)} each call re-sends.<span class="js-only"> Untick them to see what you'd save.</span></div>
<div id="stack" role="img" aria-label="Starting context split by source">${stack}</div>
<div class="legend"><span><span class="sw" style="background:var(--on)"></span>You can turn it off</span><span><span class="sw" style="background:var(--fix)"></span>Fixed or shared</span></div>
<div id="rows">
${rows}
</div>
<div class="slider js-only"><label for="calls">Calls in a chat</label><input type="range" id="calls" min="1" step="1" max="${Math.max(300, data.calls * 2)}" value="${Math.max(data.calls, 1)}"><b id="callsOut">${data.calls}</b></div>
<div class="note" id="saveNote">This chat's ${data.calls} calls re-sent about <b>${kTok(data.start * data.calls)}</b> of setup. Turning off every orange row would have saved about <b>${kTok(canCut * data.calls)}</b>.</div>`
    : `<h2>What every call re-sends</h2><div class="note">This Claude Code version does not record what the ${kTok(data.start)} starting context is made of.</div>`;

  const outSec = data.outputs.length || data.blocked ? `<h2>Biggest tool outputs</h2>
<div class="note">These stay in the context for the rest of the chat.</div>
<ul class="out-list">${data.outputs.map(o => `<li><span class="tk">${kTok(o.tokens)}</span><span>${esc(o.label)}</span></li>`).join('')}</ul>` +
    (data.blocked ? `<div class="note">Tool calls blocked by hooks: ${data.blocked}. Each retry re-sent the whole context (about ${kTok(data.blockedResent)} in all).</div>` : '') : '';
  const tipSec = data.tips.length ? `<h2>How to use fewer tokens</h2><ol>${data.tips.map(t => `<li>${esc(t)}</li>`).join('')}</ol>` : '';

  const js = JSON.stringify({ start: data.start, tokens: data.rows.map(r => r.tokens) }).replace(/</g, '\\u003c');
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>Where this chat's tokens go</title>
<style>
:root{--bg:#fafaf8;--ink:#1a1a1a;--ink2:#666;--ink3:#878787;--line:rgba(11,11,11,.1);--tint:#f1efe8;--on:#f47230;--fix:#b4b2a9;color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--bg:#131313;--ink:#efefef;--ink2:#9c9c9c;--ink3:#878787;--line:rgba(255,255,255,.1);--tint:#262624;--on:#e76624;--fix:#5f5e5a}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:760px;margin:0 auto;padding:2rem 1.25rem 3rem}h1{font-size:22px;font-weight:500;margin:0}h2{font-size:16px;font-weight:500;margin:2rem 0 .5rem}
.meta{color:var(--ink3);font-size:12px;margin:.25rem 0 1.5rem}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px}
.kpi{background:var(--tint);border-radius:8px;padding:.9rem 1rem}.kpi .l{font-size:13px;color:var(--ink2)}.kpi .v{font-size:24px;font-weight:500;font-variant-numeric:tabular-nums}
#stack{display:flex;height:30px;border-radius:6px;overflow:hidden;margin:.75rem 0 .5rem}.seg{height:100%;border-right:2px solid var(--bg);transition:flex-grow .3s}
.legend{display:flex;gap:16px;font-size:12px;color:var(--ink2);flex-wrap:wrap}.sw{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:5px;vertical-align:-1px}
#rows{margin-top:.75rem}.row{display:grid;grid-template-columns:22px minmax(0,220px) minmax(0,1fr) 64px;gap:10px;align-items:center;padding:7px 0;border-top:.5px solid var(--line);font-size:14px}
.row label{cursor:pointer}.sub{font-size:12px;color:var(--ink3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.track{height:12px;background:var(--tint);border-radius:3px;overflow:hidden}.fill{height:100%;border-radius:0 3px 3px 0}
.tk{text-align:right;font-variant-numeric:tabular-nums}.row.out .name,.row.out .tk{color:var(--ink3);text-decoration:line-through}.row.out .fill{opacity:.3}
.lock{color:var(--ink3);font-size:12px;text-align:center}
html:not(.js) .js-only,html:not(.js) .row input{visibility:hidden}html:not(.js) .slider{display:none}
.slider{display:flex;gap:12px;align-items:center;margin:1.25rem 0 .5rem;font-size:14px;color:var(--ink2)}.slider input{flex:1}
.note{font-size:14px;color:var(--ink2)}.note b{color:var(--ink);font-weight:500}
ol,ul{padding-left:1.25rem;margin:.25rem 0}li{margin:.35rem 0}.out-list li{display:flex;gap:12px}.out-list .tk{min-width:56px}
.foot{margin-top:2rem;font-size:12px;color:var(--ink3)}
</style></head><body><main>
<h1>Where this chat's tokens go</h1>
<div class="meta">${esc(data.session)} · ${esc(data.model)} · ${kTok(data.window)} window · ${when}</div>
<div class="kpis">
<div class="kpi"><div class="l">Starts with</div><div class="v">${kTok(data.start)}</div></div>
<div class="kpi"><div class="l">Context now</div><div class="v">${kTok(data.now)} (${pct(data.now)}%)</div></div>
<div class="kpi"><div class="l">Claude calls</div><div class="v">${data.calls}</div></div>
<div class="kpi"><div class="l">Tokens sent in total</div><div class="v">${kTok(data.sent)}</div></div>
</div>
${startSec}
${outSec}
${tipSec}
<div class="foot">Sizes are estimates (about 3.5 characters per token) from what Claude Code recorded in this chat's transcript. ${data.cachePct}% of the tokens sent were re-read from cache. Made by context-guard. Nothing on this page was sent anywhere.</div>
</main>
<script>
(function(){
var D=${js};if(!document.getElementById('calls'))return;
document.documentElement.className='js';
var fmt=function(t){return t>=1e6?(t/1e6).toFixed(1)+'M':t>=1000?(t/1000).toFixed(1)+'k':String(Math.round(t))};
var on=D.tokens.map(function(){return true}),slider=document.getElementById('calls');
function update(){
  var calls=+slider.value,saved=0;
  D.tokens.forEach(function(t,i){if(!on[i])saved+=t;var s=document.querySelector('.seg[data-i="'+i+'"]');s.style.flexGrow=on[i]?t:0.0001;s.style.borderRightWidth=on[i]?'2px':'0'});
  document.getElementById('callsOut').textContent=calls;
  var n=document.getElementById('saveNote'),b=function(x){var e=document.createElement('b');e.textContent=x;return e};
  n.textContent='';n.append('A chat of '+calls+' calls re-sends ',b(fmt((D.start-saved)*calls)),' of setup.');
  if(saved>0)n.append(' Turning off what you unticked saves ',b(fmt(saved*calls)),' ('+fmt(saved)+' per call).');
}
document.querySelectorAll('.row input').forEach(function(box){
  var i=+box.closest('.row').getAttribute('data-i');
  box.onchange=function(){on[i]=box.checked;box.closest('.row').classList.toggle('out',!box.checked);update()};
});
slider.oninput=update;update();
})();
</script></body></html>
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
    fs.writeFileSync(out, renderHtml(viewData(a, file, cwd)));
    console.log(`\nInteractive view saved: ${out}`);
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

if (process.argv.includes('--breakdown')) {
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
