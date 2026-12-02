#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * End-to-end tests for context-guard. Runs the real script as a child process
 * with fake transcripts and a fake CLAUDE_CONFIG_DIR, so the real ~/.claude is never read.
 * Usage: node tests/run-tests.js   (or npm test)
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'context-guard.js');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'context-guard-test-'));
const RUN_ID = `t${process.pid}${Date.now()}`;
let counter = 0;
let failures = 0;

function assistant(model, tokens, extra = {}) {
  return JSON.stringify({
    type: 'assistant',
    ...extra,
    message: { model, usage: { input_tokens: 2, cache_creation_input_tokens: 8, cache_read_input_tokens: tokens - 10 } },
  });
}

/** Builds a sandbox; returns a function that runs the hook in it. */
function sandbox({ user, project, local, lines } = {}) {
  const dir = path.join(ROOT, `s${counter++}`);
  const cfg = path.join(dir, 'cfg');
  const cwd = path.join(dir, 'proj');
  fs.mkdirSync(cfg, { recursive: true });
  fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });
  const write = (file, v) => v !== undefined && fs.writeFileSync(file, typeof v === 'string' ? v : JSON.stringify(v));
  write(path.join(cfg, 'settings.json'), user);
  write(path.join(cwd, '.claude', 'settings.json'), project);
  write(path.join(cwd, '.claude', 'settings.local.json'), local);
  const transcript = path.join(dir, 'session.jsonl');
  const setTranscript = ls => fs.writeFileSync(transcript, ls.join('\n') + '\n');
  setTranscript(lines || []);
  const sessionId = `${RUN_ID}-${counter}`;

  const run = (env = {}, stdin) => {
    const e = { ...process.env, CLAUDE_CONFIG_DIR: cfg, ...env };
    for (const k of ['CONTEXT_GUARD_WINDOW', 'CONTEXT_GUARD_THRESHOLDS', 'CONTEXT_GUARD_DISABLE']) {
      if (!(k in env)) delete e[k];
    }
    const input = stdin !== undefined ? stdin
      : JSON.stringify({ session_id: sessionId, transcript_path: transcript, cwd });
    const out = execFileSync(process.execPath, [SCRIPT], { input, env: e }).toString().trim();
    return out ? JSON.parse(out) : null;
  };
  return { run, setTranscript, cwd, cfg };
}

const windowOf = out => out && Number(out.hookSpecificOutput.additionalContext.match(/of ~(\d+)/)[1]);
const pctOf = out => out && Number(out.systemMessage.match(/Context (\d+)%/)[1]);

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failures++;
    console.log(`  ✗ ${name}\n      ${err.message}`);
  }
}
function eq(actual, expected, what = 'value') {
  if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

const M = 'claude-opus-5-5';
const ALWAYS = { CONTEXT_GUARD_THRESHOLDS: '1,2,3' }; // makes any usage warn, to read the window size

console.log('\nWarnings');
test('silent below the first threshold', () => {
  const s = sandbox({ lines: [assistant(M, 100000)] }); // 50% of 200k
  eq(s.run(), null, 'output');
});
test('warns at 60% with the gentle message', () => {
  const s = sandbox({ lines: [assistant(M, 125000)] });
  const out = s.run();
  eq(pctOf(out), 63, 'percent');
  if (!/Still fine/.test(out.systemMessage)) throw new Error('expected the 60% wording');
});
test('80% asks to wrap up', () => {
  const out = sandbox({ lines: [assistant(M, 165000)] }).run();
  if (!/Wrap up/.test(out.systemMessage)) throw new Error(out.systemMessage);
});
test('90% says start a new chat now', () => {
  const out = sandbox({ lines: [assistant(M, 185000)] }).run();
  if (!/Start a NEW chat now/.test(out.systemMessage)) throw new Error(out.systemMessage);
  if (!/start a new chat now/.test(out.hookSpecificOutput.additionalContext)) throw new Error('Claude note missing');
});
test('warns only once per level, again at a higher level', () => {
  const s = sandbox({ lines: [assistant(M, 125000)] });
  if (!s.run()) throw new Error('first run should warn');
  eq(s.run(), null, 'second run at same level');
  s.setTranscript([assistant(M, 165000)]);
  if (!s.run()) throw new Error('should warn again at 80%');
});
test('re-arms after usage drops (compact/clear)', () => {
  const s = sandbox({ lines: [assistant(M, 125000)] });
  s.run();
  s.setTranscript([assistant(M, 20000)]);
  eq(s.run(), null, 'after drop');
  s.setTranscript([assistant(M, 125000)]);
  if (!s.run()) throw new Error('should warn again after re-arm');
});
test('custom thresholds', () => {
  const out = sandbox({ lines: [assistant(M, 100000)] }).run({ CONTEXT_GUARD_THRESHOLDS: '40,45,50' });
  if (!/Start a NEW chat now/.test(out.systemMessage)) throw new Error(out.systemMessage);
});
test('CONTEXT_GUARD_DISABLE=1 turns it off', () => {
  eq(sandbox({ lines: [assistant(M, 190000)] }).run({ CONTEXT_GUARD_DISABLE: '1' }), null, 'output');
});

console.log('\nToken counting');
test('uses the latest main-thread reply, ignoring subagents', () => {
  const s = sandbox({ lines: [assistant(M, 125000), assistant(M, 190000, { isSidechain: true })] });
  eq(pctOf(s.run()), 63, 'percent');
});
test('skips zero-token entries and junk lines', () => {
  const s = sandbox({ lines: [assistant(M, 125000), '{"type":"assistant","message":{"usage":{}}}', 'not json'] });
  eq(pctOf(s.run()), 63, 'percent');
});

console.log('\nWindow detection');
const cases = [
  ['per-model exact', { user: { modelSettings: { [M]: { autoCompactWindow: 1000000 } } } }, M, 1000000],
  ['dated model id', { user: { modelSettings: { [M]: { autoCompactWindow: 500000 } } } }, `${M}-20260101`, 500000],
  ['longest key wins', { user: { modelSettings: { 'claude-opus-5': { autoCompactWindow: 300000 }, [M]: { autoCompactWindow: 700000 } } } }, M, 700000],
  ['family key covers minor version', { user: { modelSettings: { 'claude-opus-5': { autoCompactWindow: 300000 } } } }, M, 300000],
  ['no false prefix match', { user: { modelSettings: { 'claude-opus-5': { autoCompactWindow: 300000 } } } }, 'claude-opus-50', 200000],
  ['top-level autoCompactWindow', { user: { autoCompactWindow: 400000 } }, M, 400000],
  ['per-model beats top-level', { user: { autoCompactWindow: 400000, modelSettings: { [M]: { autoCompactWindow: 600000 } } } }, M, 600000],
  ['"auto" is ignored', { user: { modelSettings: { [M]: { autoCompactWindow: 'auto' } } } }, M, 200000],
  ['project local beats user', { user: { autoCompactWindow: 1000000 }, local: { autoCompactWindow: 150000 } }, M, 150000],
  ['project beats user', { user: { autoCompactWindow: 1000000 }, project: { autoCompactWindow: 250000 } }, M, 250000],
  ['no settings: 200k default', {}, M, 200000],
  ['broken settings JSON is skipped', { user: 'garbage{' }, M, 200000],
];
for (const [name, files, model, expected] of cases) {
  test(name, () => eq(windowOf(sandbox({ ...files, lines: [assistant(model, 90000)] }).run(ALWAYS)), expected, 'window'));
}
test('CONTEXT_GUARD_WINDOW overrides settings', () => {
  const s = sandbox({ user: { autoCompactWindow: 1000000 }, lines: [assistant(M, 90000)] });
  eq(windowOf(s.run({ ...ALWAYS, CONTEXT_GUARD_WINDOW: '123456' })), 123456, 'window');
});
test('usage above 200k with no settings assumes 1M', () => {
  eq(windowOf(sandbox({ lines: [assistant(M, 250000)] }).run(ALWAYS)), 1000000, 'window');
});

console.log('\nRobustness (must never fail)');
test('garbage stdin', () => eq(sandbox().run({}, 'not json'), null, 'output'));
test('empty stdin', () => eq(sandbox().run({}, ''), null, 'output'));
test('missing transcript', () => eq(sandbox().run({}, JSON.stringify({ transcript_path: '/no/such/file.jsonl' })), null, 'output'));
test('empty transcript', () => eq(sandbox({ lines: [] }).run(), null, 'output'));

// Clean up the sandbox and this run's state files.
fs.rmSync(ROOT, { recursive: true, force: true });
for (const f of fs.readdirSync(os.tmpdir())) {
  if (f.startsWith(`claude-context-guard-${RUN_ID}`)) fs.rmSync(path.join(os.tmpdir(), f), { force: true });
}

console.log(failures ? `\n${failures} test(s) failed\n` : '\nAll tests passed\n');
process.exit(failures ? 1 : 0);
