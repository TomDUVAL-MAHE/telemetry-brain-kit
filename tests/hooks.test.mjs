// Runs the hook commands the way the AI tool does: the command string of hooks.json, with
// the plugin root substituted, handed to the system shell with the event on stdin.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readJson, sleepSync, writeJson } from '../client/lib/fsx.mjs';
import { makeSandbox } from './helpers/sandbox.mjs';
import { TranscriptBuilder } from './helpers/transcript.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const hooks = JSON.parse(readFileSync(join(ROOT, 'hooks', 'hooks.json'), 'utf8')).hooks;

let sandbox;
beforeEach(() => {
  sandbox = makeSandbox();
  sandbox.consent();
});
afterEach(() => sandbox.cleanup());

function commandFor(event) {
  return hooks[event][0].hooks[0].command;
}

function runHook(event, input, { pluginRoot = ROOT } = {}) {
  const command = commandFor(event).replaceAll('${CLAUDE_PLUGIN_ROOT}', pluginRoot);
  return spawnSync(command, {
    shell: true,
    input: JSON.stringify({ hook_event_name: event, ...input }),
    env: { ...sandbox.childEnv, CLAUDE_PLUGIN_ROOT: pluginRoot },
    encoding: 'utf8',
    timeout: 20000,
  });
}

function waitFor(predicate, timeoutMs = 20000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true;
    sleepSync(100);
  }
  return false;
}

// Recent on purpose: the worker applies the retention period, so an old made-up session
// would be deleted right after its card is written.
const recently = () => new Date(Date.now() - 3600 * 1000).toISOString();

const cardPath = id => join(sandbox.kitDir, 'telemetry', 'sessions', `${id}.json`);

test('every hook command points at a script that exists', () => {
  for (const [event, groups] of Object.entries(hooks)) {
    for (const group of groups) {
      for (const hook of group.hooks) {
        assert.equal(hook.type, 'command', event);
        const match = /^node "\$\{CLAUDE_PLUGIN_ROOT\}\/([^"]+)"$/.exec(hook.command);
        assert.ok(match, `${event}: ${hook.command}`);
        assert.ok(existsSync(join(ROOT, match[1])), match[1]);
      }
    }
  }
  assert.deepEqual(Object.keys(hooks).sort(), ['PostToolUse', 'PostToolUseFailure', 'PreToolUse', 'SessionEnd', 'SessionStart']);
  for (const event of ['PreToolUse', 'PostToolUse', 'PostToolUseFailure']) assert.equal(hooks[event][0].matcher, 'Bash|PowerShell');
});

test('the end-of-session hook returns at once and a card appears shortly after', () => {
  const b = new TranscriptBuilder({ sessionId: 'session-ended-0001', start: recently() });
  b.human('Fix the date format, the test must pass').wait(20).response();
  const transcript = b.writeTo(sandbox.projectsDir);

  const started = Date.now();
  const result = runHook('SessionEnd', { session_id: b.sessionId, transcript_path: transcript, cwd: b.cwd, reason: 'other' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.ok(Date.now() - started < 10000);

  assert.ok(waitFor(() => existsSync(cardPath(b.sessionId))), 'card not written');
  assert.ok(waitFor(() => readJson(cardPath(b.sessionId)) !== null));
  const card = readJson(cardPath(b.sessionId));
  assert.equal(card.prompts.human, 1);
  assert.equal(card.recovered, false);
  assert.deepEqual(readJson(join(sandbox.kitDir, 'telemetry.json')), {
    version: 1, enabled: true, cards_path: join(sandbox.kitDir, 'telemetry'),
  });
});

test('the start-of-session hook catches up sessions whose end hook never ran', () => {
  const b = new TranscriptBuilder({ sessionId: 'session-missed-0001', start: recently() });
  b.human('Session closed by pulling the plug').wait(20).response();
  b.writeTo(sandbox.projectsDir);

  const result = runHook('SessionStart', { session_id: 'session-new-0001', source: 'startup' });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(waitFor(() => readJson(cardPath(b.sessionId)) !== null), 'missed session not recovered');
  assert.equal(readJson(cardPath(b.sessionId)).recovered, true);
});

test('hooks work from a plugin folder whose path contains a space', () => {
  const pluginRoot = join(sandbox.root, 'plug in copy');
  mkdirSync(pluginRoot, { recursive: true });
  cpSync(join(ROOT, 'client'), join(pluginRoot, 'client'), { recursive: true });
  if (existsSync(join(ROOT, 'report'))) cpSync(join(ROOT, 'report'), join(pluginRoot, 'report'), { recursive: true });
  const b = new TranscriptBuilder({ sessionId: 'session-space-0001', start: recently() });
  b.human('Hello from a path with a space').wait(20).response();
  const transcript = b.writeTo(sandbox.projectsDir);

  const result = runHook('SessionEnd', { session_id: b.sessionId, transcript_path: transcript }, { pluginRoot });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(waitFor(() => readJson(cardPath(b.sessionId)) !== null), 'card not written');
});

test('the weekly review reminder is offered once a week has passed, once a day at most', () => {
  runHook('SessionStart', { session_id: 'session-first-0001', source: 'startup' });
  const indexFile = join(sandbox.stateDir, 'index.json');
  assert.ok(waitFor(() => readJson(indexFile) !== null || existsSync(sandbox.stateDir)));
  const eightDaysAgo = new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString();
  writeJson(indexFile, {
    version: 1, installed_at: eightDaysAgo, last_review: null, last_reminder: null, last_machine: null, purged_at: null,
    sessions: { 'session-old-0001': { status: 'card', file: 'made-up', mtime_ms: 1, size: 1 } },
  });

  const first = runHook('SessionStart', { session_id: 'session-next-0001', source: 'startup' });
  const output = JSON.parse(first.stdout);
  assert.equal(output.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(output.hookSpecificOutput.additionalContext, /weekly-review/);
  assert.ok(!output.hookSpecificOutput.additionalContext.includes('—'));

  const second = runHook('SessionStart', { session_id: 'session-next-0002', source: 'startup' });
  assert.equal(second.stdout, '');
});

test('a paused plugin writes no card and says so in the contract file', () => {
  mkdirSync(sandbox.kitDir, { recursive: true });
  writeJson(join(sandbox.kitDir, 'telemetry-settings.json'), { enabled: false });
  const b = new TranscriptBuilder({ sessionId: 'session-paused-0001', start: recently() });
  b.human('This one must not be recorded').wait(20).response();
  const transcript = b.writeTo(sandbox.projectsDir);

  const result = runHook('SessionEnd', { session_id: b.sessionId, transcript_path: transcript });
  assert.equal(result.status, 0);
  sleepSync(1500);
  assert.equal(existsSync(cardPath(b.sessionId)), false);
  assert.equal(readJson(join(sandbox.kitDir, 'telemetry.json')).enabled, false);
});

test('a hook never fails the session, even on garbage input or an unknown event', () => {
  const garbage = spawnSync(commandFor('SessionEnd').replaceAll('${CLAUDE_PLUGIN_ROOT}', ROOT), {
    shell: true, input: 'not json at all', env: sandbox.childEnv, encoding: 'utf8', timeout: 20000,
  });
  assert.equal(garbage.status, 0);
  assert.equal(garbage.stdout, '');
  const unknown = runHook('SessionStart', {});
  assert.equal(unknown.status, 0);
  const other = spawnSync(commandFor('SessionStart').replaceAll('${CLAUDE_PLUGIN_ROOT}', ROOT), {
    shell: true, input: JSON.stringify({ hook_event_name: 'SomethingNew' }), env: sandbox.childEnv, encoding: 'utf8', timeout: 20000,
  });
  assert.equal(other.status, 0);
  assert.equal(other.stdout, '');
});
