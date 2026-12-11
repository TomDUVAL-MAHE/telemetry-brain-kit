import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readJson, sleepSync, writeJson } from '../client/lib/fsx.mjs';
import { recordingSettings } from '../client/lib/consent.mjs';
import { activeHooks, HOOK_NAMES, hookActive, normalizeSettings } from '../client/lib/settings.mjs';
import { watcherWanted } from '../client/watcher/launch.mjs';
import { makeSandbox } from './helpers/sandbox.mjs';
import { TranscriptBuilder } from './helpers/transcript.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'client', 'cli.mjs');
const HOOK = join(ROOT, 'client', 'hook.mjs');
const UNCAPPED = ['npx', 'jest'].join(' ');

let sandbox;
beforeEach(() => {
  sandbox = makeSandbox();
  sandbox.consent();
});
afterEach(() => sandbox.cleanup());

const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { env: sandbox.childEnv, encoding: 'utf8', timeout: 60000 });

function cli(...args) {
  const result = run(...args);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}

function hook(input) {
  const result = spawnSync(process.execPath, [HOOK], { env: sandbox.childEnv, input: JSON.stringify(input), encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.stderr);
  sandbox.waitForWorker();
  return result.stdout;
}

// The worker waits a little before it reads the log of a session that just ended.
function waitFor(predicate, timeoutMs = 20000) {
  const started = Date.now();
  while (!predicate() && Date.now() - started < timeoutMs) sleepSync(100);
  return predicate();
}

const settingsFile = () => join(sandbox.kitDir, 'telemetry-settings.json');
const cardOf = id => join(sandbox.kitDir, 'telemetry', 'sessions', `${id}.json`);
const guard = () => hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: UNCAPPED }, cwd: sandbox.root, session_id: 'session-profile' });

function endSession(id) {
  const b = new TranscriptBuilder({ sessionId: id, start: new Date(Date.now() - 3600 * 1000).toISOString() });
  b.human('Ajoute un bouton export').wait(1).response();
  const transcript = b.writeTo(sandbox.projectsDir);
  return hook({ hook_event_name: 'SessionEnd', session_id: id, transcript_path: transcript });
}

test('profiles and names: standard by default, unknown values fall back, a cut hook stays cut', () => {
  const defaults = normalizeSettings(null);
  assert.deepEqual(defaults.hooks, { profile: 'standard', disabled: [] });
  assert.deepEqual(activeHooks(defaults), HOOK_NAMES);
  assert.deepEqual(activeHooks(normalizeSettings({ hooks: { profile: 'minimal' } })), ['session-end']);
  assert.deepEqual(activeHooks(normalizeSettings({ hooks: { profile: 'off' } })), []);
  const odd = normalizeSettings({ hooks: { profile: 'loud', disabled: ['heavy-guard', 'no-such-hook', 'heavy-guard'] } });
  assert.deepEqual(odd.hooks, { profile: 'standard', disabled: ['heavy-guard'] });
  assert.equal(hookActive(odd, 'heavy-guard'), false);
  assert.equal(hookActive({}, 'session-end'), true);
  const watcherOn = { enabled: true, memory_watcher: { enabled: true } };
  assert.equal(watcherWanted(normalizeSettings(watcherOn), 'darwin'), true);
  assert.equal(watcherWanted(normalizeSettings({ ...watcherOn, hooks: { profile: 'minimal' } }), 'darwin'), false);
  assert.equal(watcherWanted(normalizeSettings({ ...watcherOn, hooks: { disabled: ['memory-watcher'] } }), 'darwin'), false);
});

test('the memory watcher reads itself as paused once its hook is cut', () => {
  sandbox.use();
  cli('status');
  assert.equal(recordingSettings().enabled, true);
  cli('hooks', '--disable', 'memory-watcher');
  assert.equal(recordingSettings().enabled, false);
  cli('hooks', '--enable', 'memory-watcher', '--profile', 'minimal');
  assert.equal(recordingSettings().enabled, false);
  cli('hooks', '--profile', 'standard');
  assert.equal(recordingSettings().enabled, true);
});

test('the command line shows and changes the profile and the cut hooks, and refuses unknown values', () => {
  assert.match(cli('status'), /Hooks : profil standard \(tous les hooks\)\. Coupés : aucun\./);
  assert.deepEqual(JSON.parse(cli('status', '--json')).hooks, { profile: 'standard', disabled: [], active: HOOK_NAMES });

  assert.match(cli('hooks', '--disable', 'heavy-guard'), /Coupés : heavy-guard\. Actifs : session-start, session-end, memory-watcher\./);
  assert.match(cli('status'), /Garde des commandes lourdes : inactif/);
  const minimal = JSON.parse(cli('hooks', '--profile', 'minimal', '--json'));
  assert.equal(minimal.profile, 'minimal');
  assert.deepEqual(minimal.disabled, ['heavy-guard']);
  assert.deepEqual(minimal.active, ['session-end']);
  assert.equal(minimal.file, settingsFile());
  assert.deepEqual(readJson(settingsFile()).hooks, { profile: 'minimal', disabled: ['heavy-guard'] });
  assert.deepEqual(JSON.parse(cli('hooks', '--enable', 'heavy-guard', '--profile', 'standard', '--json')).active, HOOK_NAMES);

  for (const args of [['--profile', 'loud'], ['--profile'], ['--disable', 'no-such-hook'], ['--enable']]) {
    const result = run('hooks', ...args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stdout, /inconnu/);
  }
  assert.deepEqual(readJson(settingsFile()).hooks, { profile: 'standard', disabled: [] });
});

test('minimal keeps the end-of-session card and drops the guard; off drops everything', () => {
  cli('hooks', '--profile', 'minimal');
  assert.equal(guard(), '');
  assert.equal(endSession('session-profile-0001'), '');
  assert.ok(waitFor(() => existsSync(cardOf('session-profile-0001'))));

  cli('hooks', '--profile', 'off');
  assert.equal(guard(), '');
  assert.equal(hook({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'session-profile-0002' }), '');
  endSession('session-profile-0002');
  sleepSync(1500);
  assert.equal(existsSync(cardOf('session-profile-0002')), false);
});

test('a hook cut by name does nothing while the others still act, and consent and pause come first', () => {
  cli('hooks', '--disable', 'session-end');
  endSession('session-profile-0010');
  sleepSync(1500);
  assert.equal(existsSync(cardOf('session-profile-0010')), false);
  assert.match(guard(), /permissionDecision":"deny"/);

  cli('hooks', '--enable', 'session-end');
  writeJson(settingsFile(), { ...readJson(settingsFile()), enabled: false });
  assert.equal(guard(), '');
  cli('resume');

  cli('consent', '--no');
  assert.equal(guard(), '');
  writeJson(join(sandbox.stateDir, 'consent.json'), {});
  cli('hooks', '--profile', 'off');
  assert.match(JSON.parse(hook({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'session-profile-0011' })).systemMessage, /attend votre accord/);
});
