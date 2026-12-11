import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readJson, sleepSync } from '../client/lib/fsx.mjs';
import { makeSandbox } from './helpers/sandbox.mjs';
import { TranscriptBuilder } from './helpers/transcript.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'client', 'cli.mjs');
const HOOK = join(ROOT, 'client', 'hook.mjs');
const UNCAPPED = ['npx', 'jest'].join(' ');

let sandbox;
beforeEach(() => {
  sandbox = makeSandbox();
});
afterEach(() => sandbox.cleanup());

function run(...args) {
  return spawnSync(process.execPath, [CLI, ...args], { env: sandbox.childEnv, encoding: 'utf8', timeout: 60000 });
}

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

function writeSession(id, start = new Date(Date.now() - 3600 * 1000).toISOString()) {
  const b = new TranscriptBuilder({ sessionId: id, start });
  b.human('Ajoute un bouton export, les tests doivent passer').wait(0.01).response();
  return b.writeTo(sandbox.projectsDir);
}

// Every hook a session runs, start to end, with a heavy command in between.
function holdSession(id, transcript) {
  const said = [
    hook({ hook_event_name: 'SessionStart', source: 'startup', session_id: id }),
    hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: UNCAPPED }, cwd: sandbox.root, session_id: id }),
    hook({ hook_event_name: 'SessionEnd', session_id: id, transcript_path: transcript }),
  ];
  return said;
}

const cardOf = id => join(sandbox.kitDir, 'telemetry', 'sessions', `${id}.json`);
const contract = () => readJson(join(sandbox.kitDir, 'telemetry.json'));

test('a new install records nothing, writes nothing, and asks once at the start of a session', () => {
  const transcript = writeSession('session-consent-0001');
  const [start, guard, end] = holdSession('session-consent-0001', transcript);

  const notice = JSON.parse(start);
  assert.match(notice.systemMessage, /attend votre accord/);
  assert.ok(notice.systemMessage.includes(join(sandbox.kitDir, 'telemetry')));
  assert.match(notice.systemMessage, /accepte la télémétrie/);
  assert.match(notice.systemMessage, /sans texte de prompt/);
  assert.ok(!notice.systemMessage.includes('\n'));
  assert.match(notice.hookSpecificOutput.additionalContext, /Ne réponds pas à sa place/);
  assert.equal(guard, '');
  assert.equal(end, '');
  for (const source of ['resume', 'clear', 'compact']) {
    assert.equal(hook({ hook_event_name: 'SessionStart', source, session_id: 'session-consent-0001' }), '');
  }
  assert.equal(existsSync(sandbox.kitDir), false);

  assert.equal(JSON.parse(cli('consent', '--status', '--json')).status, 'pending');
  assert.equal(existsSync(sandbox.kitDir), false);
});

test('an install that holds data but no recorded answer is asked again and records nothing', () => {
  sandbox.consent();
  writeSession('session-consent-0010');
  cli('status');
  assert.ok(existsSync(cardOf('session-consent-0010')));
  cli('settings', 'set', 'prompt_excerpts', 'short');
  rmSync(join(sandbox.stateDir, 'consent.json'));
  rmSync(join(sandbox.kitDir, 'telemetry', 'machine.json'), { force: true });

  const transcript = writeSession('session-consent-0011', new Date(Date.now() - 600 * 1000).toISOString());
  const [start] = holdSession('session-consent-0011', transcript);
  assert.match(JSON.parse(start).systemMessage, /attend votre accord/);
  assert.match(JSON.parse(start).systemMessage, /avec de courts extraits masqués de vos prompts/);

  assert.equal(JSON.parse(cli('machine')).schema, 1);
  assert.equal(existsSync(join(sandbox.kitDir, 'telemetry', 'machine.json')), false);
  assert.equal(JSON.parse(cli('watcher', 'status')).wanted, false);

  const status = cli('status');
  assert.match(status, /Télémétrie locale : en attente de votre accord/);
  assert.match(status, /Accord : pas encore donné/);
  assert.equal(existsSync(cardOf('session-consent-0011')), false);
  assert.ok(existsSync(cardOf('session-consent-0010')));
  assert.equal(contract().enabled, false);
});

test('accepting records the date and the plugin version, and only sessions begun after it get a card', () => {
  const before = writeSession('session-consent-0020');
  const both = run('consent', '--yes', '--no');
  assert.equal(both.status, 1);
  assert.equal(existsSync(join(sandbox.stateDir, 'consent.json')), false);

  const answer = JSON.parse(cli('consent', '--yes', '--json'));
  assert.equal(answer.status, 'accepted');
  assert.ok(Math.abs(Date.parse(answer.at) - Date.now()) < 60000);
  assert.equal(answer.since, answer.at);
  assert.equal(answer.plugin_version, JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version);
  assert.equal(answer.file, join(sandbox.stateDir, 'consent.json'));
  assert.equal(readJson(answer.file).consent, 'accepted');
  assert.equal(contract().enabled, true);
  assert.match(cli('consent', '--yes'), /les sessions tenues avant cet accord ne sont jamais lues/);
  assert.equal(readJson(answer.file).at, answer.at);

  // Begun before the agreement: one log last written before it, one still going on after it.
  sleepSync(20);
  const straddling = new TranscriptBuilder({ sessionId: 'session-consent-0021', start: new Date(Date.now() - 1800 * 1000).toISOString() });
  straddling.human('Commencée avant, poursuivie après').wait(0.01).response();
  straddling.writeTo(sandbox.projectsDir);
  const after = writeSession('session-consent-0022', new Date().toISOString());

  assert.match(cli('status'), /Accord : donné le \d{2}\/\d{2}\/\d{4}/);
  assert.equal(existsSync(cardOf('session-consent-0020')), false);
  assert.equal(existsSync(cardOf('session-consent-0021')), false);
  assert.ok(existsSync(cardOf('session-consent-0022')));
  const sessions = readJson(join(sandbox.stateDir, 'index.json')).sessions;
  assert.equal(sessions['session-consent-0020'], undefined);
  assert.equal(sessions['session-consent-0021'].status, 'before_consent');
  assert.equal(sessions['session-consent-0021'].file, null);

  hook({ hook_event_name: 'SessionEnd', session_id: 'session-consent-0020', transcript_path: before });
  assert.equal(existsSync(cardOf('session-consent-0020')), false);
  assert.ok(after);
  assert.match(hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: UNCAPPED }, cwd: sandbox.root }), /permissionDecision":"deny"/);
});

test('refusing stops every hook and keeps the cards; what happens until a later yes stays unrecorded', () => {
  sandbox.consent();
  writeSession('session-consent-0030');
  cli('status');

  assert.match(cli('consent', '--no'), /Refus enregistré/);
  const refusedAt = readJson(join(sandbox.stateDir, 'consent.json')).at;
  assert.equal(contract().enabled, false);
  assert.ok(existsSync(cardOf('session-consent-0030')));

  const transcript = writeSession('session-consent-0031', new Date().toISOString());
  assert.deepEqual(holdSession('session-consent-0031', transcript), ['', '', '']);
  assert.match(cli('status'), /Télémétrie locale : refusée/);
  assert.equal(existsSync(cardOf('session-consent-0031')), false);
  cli('consent', '--no');
  assert.equal(readJson(join(sandbox.stateDir, 'consent.json')).at, refusedAt);

  cli('consent', '--yes');
  cli('status');
  assert.equal(readJson(join(sandbox.stateDir, 'index.json')).pauses.at(-1).from, refusedAt);
  assert.equal(existsSync(cardOf('session-consent-0031')), false);
  assert.ok(existsSync(cardOf('session-consent-0030')));

  // Begun during the refusal and going on after the new yes: never read.
  sleepSync(1100);
  const more = new TranscriptBuilder({ sessionId: 'session-consent-0031', start: new Date(Date.now() + 500).toISOString() });
  more.human('Continue : refais le style du bouton, les tests doivent passer').wait(0.01).response();
  appendFileSync(transcript, more.text());
  // Begun during the first acceptance and going on after the new yes: its card stays as it was.
  const card30 = readFileSync(cardOf('session-consent-0030'), 'utf8');
  const first = join(dirname(transcript), 'session-consent-0030.jsonl');
  appendFileSync(first, new TranscriptBuilder({ sessionId: 'session-consent-0030', start: new Date(Date.now() + 500).toISOString() }).human('Encore une chose, les tests doivent passer').wait(0.01).response().text());
  sleepSync(1100);
  cli('status');
  assert.equal(existsSync(cardOf('session-consent-0031')), false);
  assert.equal(readJson(join(sandbox.stateDir, 'index.json')).sessions['session-consent-0031'].status, 'before_consent');
  assert.equal(readFileSync(cardOf('session-consent-0030'), 'utf8'), card30);

  assert.match(cli('purge', '--yes'), /1 fiche supprimée/);
  assert.equal(readJson(join(sandbox.stateDir, 'consent.json')).consent, 'accepted');
});

test('reading or refusing consent does not bring back an uninstalled plugin', () => {
  sandbox.consent();
  cli('uninstall');
  cli('consent', '--status');
  cli('consent', '--no');
  assert.ok(existsSync(join(sandbox.kitDir, 'telemetry-uninstalled.json')));
  assert.equal(existsSync(join(sandbox.kitDir, 'telemetry.json')), false);
  cli('consent', '--yes');
  assert.equal(existsSync(join(sandbox.kitDir, 'telemetry-uninstalled.json')), false);
  assert.equal(contract().enabled, true);
});
