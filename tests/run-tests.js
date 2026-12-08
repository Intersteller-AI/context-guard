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

  const envFor = env => {
    const e = { ...process.env, CLAUDE_CONFIG_DIR: cfg, ...env };
    for (const k of Object.keys(e)) if (k.startsWith('CONTEXT_GUARD_') && !(k in env)) delete e[k];
    return e;
  };
  const exec = (args, input, env, opts = {}) =>
    execFileSync(process.execPath, [SCRIPT, ...args], { input, env: envFor(env), ...opts }).toString().trim();

  const run = (env = {}, stdin) => {
    const input = stdin !== undefined ? stdin
      : JSON.stringify({ session_id: sessionId, transcript_path: transcript, cwd });
    const out = exec([], input, env);
    return out ? JSON.parse(out) : null;
  };
  /** Runs one hook mode; `extra` is merged into the hook input (e.g. a different session_id). */
  const hook = (mode, extra = {}, env = {}) => {
    const input = JSON.stringify({ session_id: sessionId, transcript_path: transcript, cwd, ...extra });
    const out = exec(['--hook', mode], input, env);
    return out ? JSON.parse(out) : null;
  };
  /** Runs a CLI mode (--report, --handoff-path) from the sandbox project folder (or `at`). */
  const cli = (flag, env = {}, at = cwd) => exec([flag], '', env, { cwd: at });
  const dataDir = path.join(cfg, 'context-guard-data', 'handoffs', fs.realpathSync.native(cwd).replace(/[^a-zA-Z0-9]/g, '-'));
  return { run, hook, cli, setTranscript, cwd, cfg, sessionId, dataDir };
}

function userMsg(text, extra = {}) {
  return JSON.stringify({ type: 'user', ...extra, message: { role: 'user', content: text } });
}
function assistantReply(text, tools = [], tokens = 150000) {
  return JSON.stringify({
    type: 'assistant',
    message: {
      model: M,
      usage: { input_tokens: 2, cache_creation_input_tokens: 8, cache_read_input_tokens: tokens - 10 },
      content: [{ type: 'text', text }, ...tools.map(([name, input]) => ({ type: 'tool_use', name, input }))],
    },
  });
}
function writeHandoff(s, sessionId, goal, ageMs = 0) {
  fs.mkdirSync(s.dataDir, { recursive: true });
  const f = path.join(s.dataDir, 'handoff.md');
  fs.writeFileSync(f, `<!-- context-guard session: ${sessionId} -->\n## Goal\n${goal}\n## Next steps\n1. ship it\n`);
  if (ageMs) { const t = new Date(Date.now() - ageMs); fs.utimesSync(f, t, t); }
  return f;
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

console.log('\nCarry-over: handoff at the top level');
test('90% note asks Claude to save the handoff file with the session marker', () => {
  const s = sandbox({ lines: [assistant(M, 185000)] });
  const note = s.run().hookSpecificOutput.additionalContext;
  if (!note.includes(path.join(s.dataDir, 'handoff.md'))) throw new Error('handoff path missing: ' + note);
  if (!note.includes(`<!-- context-guard session: ${s.sessionId} -->`)) throw new Error('session marker missing');
});
test('80% note mentions saying "handoff"', () => {
  const out = sandbox({ lines: [assistant(M, 165000)] }).run();
  if (!/handoff/.test(out.systemMessage)) throw new Error(out.systemMessage);
});
test('CONTEXT_GUARD_HANDOFF=0 restores the paste-it-yourself wording', () => {
  const out = sandbox({ lines: [assistant(M, 185000)] }).run({ CONTEXT_GUARD_HANDOFF: '0' });
  if (/handoff\.md/.test(out.hookSpecificOutput.additionalContext)) throw new Error('should not mention the file');
  if (!/paste it into the new chat/.test(out.systemMessage)) throw new Error(out.systemMessage);
});

console.log('\nCarry-over: PreCompact snapshot');
const SNAP_LINES = [
  userMsg('build the login page'),
  userMsg('# Some skill text', { isMeta: true }),
  userMsg('<command-name>/compact</command-name>'),
  JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } }),
  userMsg('subagent prompt', { isSidechain: true }),
  assistantReply('Working on it.', [['Write', { file_path: '/p/login.js' }], ['Edit', { file_path: '/p/app.js' }]]),
  userMsg('now add tests'),
  assistantReply('Tests added; 3 pass.', [['Edit', { file_path: '/p/login.js' }], ['Read', { file_path: '/p/x.js' }]]),
];
test('saves requests, changed files and the last reply; skips noise', () => {
  const s = sandbox({ lines: SNAP_LINES });
  const out = s.hook('pre-compact', { trigger: 'auto' });
  if (!out || !/snapshot/.test(out.systemMessage)) throw new Error('expected a systemMessage');
  const snap = fs.readFileSync(path.join(s.dataDir, 'snapshot.md'), 'utf8');
  eq(snap.split('\n')[0], `<!-- context-guard session: ${s.sessionId} -->`, 'marker line');
  for (const want of ['- build the login page', '- now add tests', '- /p/app.js', '- /p/login.js', '> Tests added; 3 pass.', 'before auto-compact']) {
    if (!snap.includes(want)) throw new Error(`missing "${want}"`);
  }
  for (const bad of ['Some skill text', 'command-name', 'subagent prompt', '/p/x.js']) {
    if (snap.includes(bad)) throw new Error(`should not include "${bad}"`);
  }
  if (snap.indexOf('/p/app.js') > snap.indexOf('/p/login.js')) throw new Error('files should be ordered by last change');
});
test('shows files inside the project relative to it', () => {
  const s = sandbox();
  s.setTranscript([userMsg('edit the readme please'), assistantReply('Done.', [['Edit', { file_path: path.join(s.cwd, 'docs', 'README.md') }]])]);
  s.hook('pre-compact');
  const snap = fs.readFileSync(path.join(s.dataDir, 'snapshot.md'), 'utf8');
  if (!snap.includes('- docs/README.md')) throw new Error('expected a relative path:\n' + snap);
});
test('snapshot goal skips short replies like "yes, do it"', () => {
  const s = sandbox();
  s.setTranscript([userMsg('please refactor the payment module into smaller files'), assistantReply('Plan ready.'), userMsg('yes, do it')]);
  s.hook('pre-compact', { session_id: 'earlier' });
  const out = s.hook('session-start', { source: 'startup' });
  if (!out.systemMessage.includes('refactor the payment module')) throw new Error(out.systemMessage);
  if (!out.systemMessage.includes('found an auto-saved snapshot')) throw new Error('article: ' + out.systemMessage);
});
test('CONTEXT_GUARD_HANDOFF=0 saves nothing', () => {
  const s = sandbox({ lines: SNAP_LINES });
  eq(s.hook('pre-compact', {}, { CONTEXT_GUARD_HANDOFF: '0' }), null, 'output');
  eq(fs.existsSync(path.join(s.dataDir, 'snapshot.md')), false, 'snapshot exists');
});

console.log('\nCarry-over: SessionStart offer');
test('offers a handoff from another session, with its goal, only once', () => {
  const s = sandbox();
  const f = writeHandoff(s, 'oldsession', 'Ship the billing page');
  const out = s.hook('session-start', { source: 'startup' });
  if (!out) throw new Error('expected an offer');
  if (!out.systemMessage.includes('Ship the billing page')) throw new Error(out.systemMessage);
  if (!out.hookSpecificOutput.additionalContext.includes(f)) throw new Error('path missing');
  eq(out.hookSpecificOutput.hookEventName, 'SessionStart', 'event name');
  eq(s.hook('session-start', { source: 'startup', session_id: 'another' }), null, 'second offer');
});
test('offers again after the handoff is updated', () => {
  const s = sandbox();
  writeHandoff(s, 'old1', 'First goal', 60000);
  s.hook('session-start', { source: 'startup' });
  writeHandoff(s, 'old2', 'Second goal');
  const out = s.hook('session-start', { source: 'startup', session_id: 'new2' });
  if (!out || !out.systemMessage.includes('Second goal')) throw new Error('expected a new offer');
});
test('does not offer a handoff written by the same session', () => {
  const s = sandbox();
  writeHandoff(s, s.sessionId, 'Mine');
  eq(s.hook('session-start', { source: 'startup' }), null, 'output');
});
test('does not offer a stale handoff (older than the max age)', () => {
  const s = sandbox();
  writeHandoff(s, 'old', 'Stale', 80 * 3600 * 1000);
  eq(s.hook('session-start', { source: 'startup' }), null, 'default 72h');
  const out = s.hook('session-start', { source: 'startup' }, { CONTEXT_GUARD_HANDOFF_MAX_AGE_HOURS: '100' });
  if (!out) throw new Error('should offer with a 100h max age');
});
test('stays quiet on resume and after compact', () => {
  const s = sandbox();
  writeHandoff(s, 'old', 'Goal');
  eq(s.hook('session-start', { source: 'resume' }), null, 'resume');
  eq(s.hook('session-start', { source: 'compact' }), null, 'compact');
});
test('offers on /clear', () => {
  const s = sandbox();
  writeHandoff(s, 'old', 'Goal');
  if (!s.hook('session-start', { source: 'clear' })) throw new Error('expected an offer');
});
test('prefers the newer snapshot over an older handoff', () => {
  const s = sandbox({ lines: SNAP_LINES });
  writeHandoff(s, 'old', 'Old handoff goal', 3600 * 1000);
  s.hook('pre-compact', { session_id: 'compacted' });
  const out = s.hook('session-start', { source: 'startup' });
  if (!/auto-saved snapshot/.test(out.systemMessage)) throw new Error(out.systemMessage);
  if (!out.systemMessage.includes('now add tests')) throw new Error('goal should come from the last request');
  if (!/mechanical record/.test(out.hookSpecificOutput.additionalContext)) throw new Error('snapshot caveat missing');
});
test('no carry-over files: silent', () => {
  eq(sandbox().hook('session-start', { source: 'startup' }), null, 'output');
});
test('dispatches on hook_event_name when no --hook flag is given', () => {
  const s = sandbox();
  writeHandoff(s, 'old', 'Via event name');
  const out = s.run({}, JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'x', cwd: s.cwd }));
  if (!out || !out.systemMessage.includes('Via event name')) throw new Error('expected an offer');
});

console.log('\nCarry-over: git worktrees (the desktop app starts each chat in its own)');
let hasGit = true;
try { execFileSync('git', ['--version'], { stdio: 'ignore' }); } catch { hasGit = false; }
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'ignore' });
/** A sandbox whose project is a git repo, plus worktrees at the given paths (relative to it). */
function repoSandbox(...worktrees) {
  const s = sandbox();
  git(s.cwd, 'init', '-q');
  git(s.cwd, 'commit', '-q', '--allow-empty', '-m', 'init');
  const wts = worktrees.map((rel, i) => {
    const wt = path.resolve(s.cwd, rel);
    git(s.cwd, 'worktree', 'add', '-q', '-b', `wt${i}`, wt);
    return wt;
  });
  return { s, wts };
}
const wtTest = (name, fn) => hasGit ? test(name, fn) : console.log(`  - ${name} (skipped: git not installed)`);

wtTest('a handoff saved in the main checkout is offered in a new worktree chat', () => {
  const { s, wts: [wt] } = repoSandbox('.claude/worktrees/chat-b');
  writeHandoff(s, 'old', 'Fix the worktree bug');
  const out = s.hook('session-start', { source: 'startup', cwd: wt });
  if (!out || !out.systemMessage.includes('Fix the worktree bug')) throw new Error('expected an offer in the worktree');
});
wtTest('a handoff saved in one worktree is offered in the next one and in the main checkout', () => {
  const { s, wts: [a, b] } = repoSandbox('.claude/worktrees/chat-a', '.claude/worktrees/chat-b');
  const saved = s.cli('--handoff-path', {}, a);
  eq(saved, s.cli('--handoff-path', {}, b), 'same path from both worktrees');
  eq(saved, s.cli('--handoff-path'), 'same path as the main checkout');
  fs.writeFileSync(saved, '<!-- context-guard session: chatA -->\n## Goal\nCarry me over\n');
  const out = s.hook('session-start', { source: 'startup', session_id: 'chatB', cwd: b });
  if (!out || !out.systemMessage.includes('Carry me over')) throw new Error('expected an offer in worktree b');
});
wtTest('works for a worktree outside the repo folder', () => {
  const { s, wts: [wt] } = repoSandbox('../elsewhere');
  writeHandoff(s, 'old', 'Outside');
  if (!s.hook('session-start', { source: 'startup', cwd: wt })) throw new Error('expected an offer');
});
wtTest('a subfolder of a worktree maps to the same subfolder of the main checkout', () => {
  const { s, wts: [wt] } = repoSandbox('.claude/worktrees/chat-b');
  fs.mkdirSync(path.join(s.cwd, 'pkg'));
  fs.mkdirSync(path.join(wt, 'pkg'));
  eq(s.cli('--handoff-path', {}, path.join(wt, 'pkg')), s.cli('--handoff-path', {}, path.join(s.cwd, 'pkg')), 'path');
  if (s.cli('--handoff-path', {}, path.join(wt, 'pkg')) === s.cli('--handoff-path')) throw new Error('subfolder should not share the root handoff');
});
test('a submodule-style .git file (no commondir) keeps its own handoff', () => {
  const s = sandbox();
  const sub = path.join(s.cwd, 'sub');
  fs.mkdirSync(path.join(s.cwd, '.git', 'modules', 'sub'), { recursive: true });
  fs.mkdirSync(sub);
  fs.writeFileSync(path.join(sub, '.git'), 'gitdir: ../.git/modules/sub\n');
  if (s.cli('--handoff-path', {}, sub) === s.cli('--handoff-path')) throw new Error('submodule should not share the parent handoff');
});

console.log('\nBreakdown: where the tokens go');
const NOTION = '1fd4d60b-4996-4a82-9afc-a6cfb599a3ef';
const att = attachment => JSON.stringify({ type: 'attachment', attachment });
/** One Claude call recorded as two transcript lines with the same message id and usage. */
function call(id, tokens, content, cacheRead = tokens - 10) {
  const msg = c => JSON.stringify({ type: 'assistant', message: { id, model: M, content: c,
    usage: { input_tokens: 2, cache_creation_input_tokens: 8, cache_read_input_tokens: cacheRead } } });
  return [msg([{ type: 'text', text: 'thinking' }]), msg(content)];
}
const toolResult = (id, content, isError = false) =>
  JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] } });
const BREAKDOWN_LINES = [
  att({ type: 'prompt_snapshot', systemPrompt: ['S'.repeat(7000)],
    tools: [{ name: 'Bash', description: 'B'.repeat(3500) }, ...['search', 'fetch', 'create'].map(n => ({ name: `mcp__${NOTION}__notion-${n}`, description: 'N'.repeat(3500) }))] }),
  att({ type: 'skill_listing', skillCount: 3, content: `- bigplug:one: ${'x'.repeat(200)}\n- bigplug:two: y\n- mine: z` }),
  att({ type: 'agent_listing_delta', addedLines: ['- bigplug:agent-a: helps', '- claude: catch-all'] }),
  att({ type: 'mcp_instructions_delta', addedNames: [NOTION], addedBlocks: [`## ${NOTION}\nNotion holds docs.`] }),
  att({ type: 'deferred_tools_delta', addedNames: ['CronCreate', `mcp__${NOTION}__notion-move`] }),
  att({ type: 'hook_additional_context', hookName: 'SessionStart', content: ['H'.repeat(700)] }),
  userMsg('build the thing'),
  ...call('m1', 20000, [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'BIGFILE.md' } }]),
  toolResult('t1', 'L'.repeat(35000)),
  ...call('m2', 30000, [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'npm test' } }]),
  toolResult('t2', 'PreToolUse:Bash hook error: [Gate] present the facts', true),
  ...call('m3', 31000, [{ type: 'tool_use', id: 't3', name: 'Bash', input: { command: 'npm test' } }]),
  toolResult('t3', [{ type: 'image', source: {} }]),
  ...call('m4', 32000, [{ type: 'text', text: 'done' }]),
];
function breakdown(lines, { subagent, args = [], sandboxOut } = {}) {
  const s = sandbox({ lines });
  if (sandboxOut) sandboxOut.s = s;
  const transcript = path.join(path.dirname(s.cfg), 'session.jsonl');
  if (subagent) {
    const dir = path.join(path.dirname(s.cfg), 'session', 'subagents');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'agent-x.jsonl'), call('sub1', 5000, [{ type: 'text', text: 'hi' }]).join('\n') + '\n');
  }
  return execFileSync(process.execPath, [SCRIPT, '--breakdown', '--transcript', transcript, ...args],
    { cwd: s.cwd, env: { ...process.env, CLAUDE_CONFIG_DIR: s.cfg, CONTEXT_GUARD_WINDOW: '200000' } }).toString();
}
test('counts each Claude call once, even when it spans several lines', () => {
  const out = breakdown(BREAKDOWN_LINES);
  if (!/Claude calls so far:\s+4\b/.test(out)) throw new Error(out);
  if (!/Context at the first reply:\s+20\.0k/.test(out)) throw new Error('first reply');
  if (!/Context now:\s+32\.0k/.test(out)) throw new Error('now');
  if (!/Tokens sent in total:\s+113\.0k/.test(out)) throw new Error('total');
});
test('splits the starting context by source, with connector and plugin names', () => {
  const out = breakdown(BREAKDOWN_LINES);
  for (const want of ['Tool definitions (4 tools)', 'notion (connector)', 'Claude Code system prompt',
    'Skill list (3 skills)', 'bigplug', 'Agent list (2 agents)', 'MCP server instructions (1 servers)',
    'Names of tools loaded on demand (2)', 'Text added by hooks']) {
    if (!out.includes(want)) throw new Error(`missing "${want}"\n${out}`);
  }
  if (out.includes(NOTION.slice(0, 8))) throw new Error('raw connector ID shown instead of its name');
});
test('lists the biggest tool outputs and the hook-blocked calls, with tips', () => {
  const out = breakdown(BREAKDOWN_LINES);
  if (!/≈\s*10\.0k\s+Read BIGFILE\.md/.test(out)) throw new Error('biggest output\n' + out);
  if (!/Tool calls blocked by hooks: 1/.test(out)) throw new Error('blocked');
  if (!/Large tool output stays in context/.test(out)) throw new Error('big-file tip');
  if (!/re-sends the whole context/.test(out)) throw new Error('re-send tip');
  if (!/Connectors and MCP servers/.test(out)) throw new Error('connector tip');
});
test('counts subagents separately', () => {
  if (!/Subagents:\s+5\.0k\s+sent by 1 subagent/.test(breakdown(BREAKDOWN_LINES, { subagent: true }))) throw new Error('subagent line');
});
test('older transcripts without listings still get totals', () => {
  const out = breakdown([userMsg('hi'), ...call('a', 15000, [{ type: 'text', text: 'hello' }]), ...call('b', 16000, [{ type: 'text', text: 'again' }])]);
  if (!/does not record what is in it/.test(out)) throw new Error(out);
  if (!/Claude calls so far:\s+2\b/.test(out)) throw new Error('calls');
});
test('empty transcript: says there is nothing to measure', () => {
  if (!/nothing to measure/.test(breakdown([]))) throw new Error('message');
});
/** The rows written into a saved page, read without running its script. */
function pageRows(html) {
  const re = /<div class="row" data-i="\d+">(<input|<span class="lock")[\s\S]*?class="name"><div>(.*?)<\/div><div class="sub">(.*?)<\/div>/g;
  return [...html.matchAll(re)].map(m => ({ off: m[1] === '<input', label: m[2], detail: m[3] }));
}
/** The page with its script removed: what a preview that doesn't run scripts shows. */
const noScript = html => html.replace(/<script>[\s\S]*?<\/script>/g, '');
test('--html saves a self-contained page outside the project, with the sources as rows', () => {
  const box = {};
  const out = breakdown(BREAKDOWN_LINES, { args: ['--html'], sandboxOut: box });
  const file = out.match(/Interactive view saved: (.+)/)[1].trim();
  if (!file.startsWith(path.join(box.s.cfg, 'context-guard-data'))) throw new Error(`saved in the wrong place: ${file}`);
  const html = fs.readFileSync(file, 'utf8');
  if (/(src|href)=["']https?:/i.test(html)) throw new Error('page loads something from the network');
  if (!/Content-Security-Policy" content="default-src 'none'/.test(html)) throw new Error('no CSP');
  const rows = pageRows(html);
  const row = name => rows.find(r => r.label === name) || {};
  eq(row('notion (connector)').off, true, 'connector can be turned off');
  eq(row('bigplug').off, true, 'plugin can be turned off');
  eq(row('Built-in tools').off, false, 'built-in tools are fixed');
  eq(row('Hook: SessionStart').off, true, 'hook can be turned off');
  if (!/skills?/.test(row('bigplug').detail)) throw new Error(`plugin detail: ${row('bigplug').detail}`);
  const d = JSON.parse(html.match(/var D=(\{.*?\});/)[1]);
  eq(d.tokens.length, rows.length, 'script data matches the rows');
  eq(d.tokens.reduce((n, t) => n + t, 0), d.start, 'rows add up to the starting context');
});
test('--html page shows every number without running its script', () => {
  const box = {};
  const out = breakdown(BREAKDOWN_LINES, { args: ['--html'], sandboxOut: box });
  const html = noScript(fs.readFileSync(out.match(/Interactive view saved: (.+)/)[1].trim(), 'utf8'));
  const kpi = label => (html.match(new RegExp(`<div class="l">${label}</div><div class="v">(.*?)</div>`)) || [])[1];
  eq(kpi('Starts with'), '20.0k', 'starts with');
  eq(kpi('Context now'), '32.0k (16%)', 'context now');
  eq(kpi('Claude calls'), '4', 'calls');
  eq(kpi('Tokens sent in total'), '113.0k', 'total sent');
  for (const want of ['Read BIGFILE.md', 'Tool calls blocked by hooks: 1', 'How to use fewer tokens', 're-sent about', 'class="seg"']) {
    if (!html.includes(want)) throw new Error(`missing without the script: "${want}"`);
  }
});
test('--html --out writes where asked, and transcript text is escaped', () => {
  const box = {};
  const evil = [...BREAKDOWN_LINES];
  evil.splice(7, 0, ...call('m0', 20000, [{ type: 'tool_use', id: 'tx', name: 'Read', input: { file_path: '</script><img src=x onerror=alert(1)>' } }]),
    toolResult('tx', 'x'));
  const target = path.join(ROOT, `view-${counter}.html`);
  breakdown(evil, { args: ['--html', '--out', target], sandboxOut: box });
  const html = fs.readFileSync(target, 'utf8');
  if (html.includes('<img src=x')) throw new Error('raw HTML from the transcript reached the page');
  if (!html.includes('&lt;/script&gt;&lt;img src=x onerror=alert(1)&gt;')) throw new Error('label lost');
});
test('without --html nothing is written', () => {
  const box = {};
  const out = breakdown(BREAKDOWN_LINES, { sandboxOut: box });
  if (/Interactive view/.test(out)) throw new Error('mentioned a page');
  eq(fs.existsSync(path.join(box.s.cfg, 'context-guard-data')), false, 'data folder created');
});

console.log('\nCLI');
test('--handoff-path prints the per-project path and creates its folder', () => {
  const s = sandbox();
  // The config dir is used exactly as given (CLAUDE_CONFIG_DIR); the project key comes from the
  // process's real cwd, which on macOS resolves /var/... to /private/var/....
  const printed = s.cli('--handoff-path');
  eq(printed, path.join(s.cfg, 'context-guard-data', 'handoffs',
    fs.realpathSync.native(s.cwd).replace(/[^a-zA-Z0-9]/g, '-'), 'handoff.md'), 'path');
  eq(fs.existsSync(path.dirname(printed)), true, 'folder created');
});
test('--report shows the handoff status', () => {
  const s = sandbox();
  if (!/Handoff: none yet/.test(s.cli('--report'))) throw new Error('expected "none yet"');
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
