import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readJson } from '../client/lib/fsx.mjs';
import { makeSandbox } from './helpers/sandbox.mjs';
import { TranscriptBuilder } from './helpers/transcript.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'client', 'cli.mjs');
const HOOK = join(dirname(fileURLToPath(import.meta.url)), '..', 'client', 'hook.mjs');
const SECRET = 'carotte-bleue-4821';

let sandbox;
beforeEach(() => {
  sandbox = makeSandbox();
  sandbox.consent();
});
afterEach(() => sandbox.cleanup());

function cli(...args) {
  const result = spawnSync(process.execPath, [CLI, ...args], { env: sandbox.childEnv, encoding: 'utf8', timeout: 60000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}

// Excerpts are off by default: the tests that read them turn them on, as a person would.
const keepExcerpts = () => cli('settings', 'set', 'prompt_excerpts', 'short');

function hook(input) {
  const result = spawnSync(process.execPath, [HOOK], { env: sandbox.childEnv, input: JSON.stringify(input), encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.stderr);
  sandbox.waitForWorker();
  return result.stdout;
}

const recently = (hoursAgo = 2) => new Date(Date.now() - hoursAgo * 3600 * 1000).toISOString();

function writeSession(id, { cwd = '/home/sam/work/shop-api', prompt = 'Add an export button, the test must pass', hoursAgo = 2 } = {}) {
  const b = new TranscriptBuilder({ sessionId: id, cwd, start: recently(hoursAgo) });
  b.human(prompt).wait(30).response({
    tools: [
      { id: `${id}-t`, name: 'Bash', input: { command: 'node --version' } },
      { id: `${id}-m`, name: 'mcp__acme-crm__list_deals', input: {} },
      { id: `${id}-s`, name: 'Skill', input: { skill: 'acme-onboarding' } },
    ],
  });
  b.wait(2).toolResult(`${id}-t`).toolResult(`${id}-m`).toolResult(`${id}-s`);
  b.wait(20).human(`Non, ce n'est pas ça : je voulais la variante ${SECRET}`).wait(10).response();
  return b.writeTo(sandbox.projectsDir);
}

test('the first command after an install produces cards, the contract file and a status', () => {
  writeSession('session-cli-0001');
  const text = cli('status');

  assert.match(text, /Télémétrie locale : active/);
  assert.match(text, /Fiches : 1 session,/);
  assert.match(text, /Rien ne sort de ce poste/);
  assert.equal(readJson(join(sandbox.kitDir, 'telemetry.json')).enabled, true);
  assert.ok(existsSync(join(sandbox.kitDir, 'telemetry', 'sessions', 'session-cli-0001.json')));
  assert.ok(existsSync(join(sandbox.kitDir, 'telemetry', 'machine.json')));
});

test('usage gives the same aggregate the page uses', () => {
  writeSession('session-cli-0002');
  writeSession('session-cli-0003', { cwd: '/home/sam/work/web-front' });
  const usage = JSON.parse(cli('usage', '--days', '7'));

  assert.equal(usage.summary.totals.sessions, 2);
  assert.equal(usage.summary.totals.human_prompts, 4);
  assert.equal(usage.summary.window.days, 7);
  assert.equal(usage.summary.by_day.length, 7);
  assert.equal(usage.summary.conversation.corrections, 2);
  assert.equal(usage.sessions.length, 2);
  assert.equal(usage.machine.schema, 1);
  assert.equal(typeof usage.machine.system.platform, 'string');
});

test('the weekly review returns evidence, and marking it done records the date', () => {
  keepExcerpts();
  for (let i = 0; i < 4; i++) writeSession(`session-cli-01${i}`, { prompt: 'Lance les tests du module de facturation et corrige ce qui casse', hoursAgo: 3 + i });
  const review = JSON.parse(cli('review'));
  const kinds = review.findings.map(f => f.kind);

  assert.equal(review.basis.sessions, 4);
  assert.ok(kinds.includes('rule_to_write'));
  assert.ok(kinds.includes('skill_to_create'));
  assert.equal(review.last_review, null);
  assert.match(review.review_file, /reviews/);

  const done = JSON.parse(cli('review', '--done'));
  assert.ok(Date.parse(done.last_review) > 0);
  assert.equal(JSON.parse(cli('review')).last_review, done.last_review);
});

test('the export holds no prompt text, no path, no project name and no session id', () => {
  writeSession('session-cli-0005');
  const { json: jsonFile, markdown } = JSON.parse(cli('export', '--days', '30'));
  const both = readFileSync(jsonFile, 'utf8') + readFileSync(markdown, 'utf8');

  for (const forbidden of [SECRET, 'shop-api', '/home/sam', 'session-cli-0005', 'export button', 'acme']) assert.ok(!both.includes(forbidden), forbidden);
  const exported = JSON.parse(readFileSync(jsonFile, 'utf8'));
  assert.equal(exported.totals.sessions, 1);
  assert.deepEqual(exported.mcp, { servers: 1, calls: 1, errors: 0 });
  assert.deepEqual(exported.skills, { distinct: 1, launches: 1 });
  assert.ok(exported.tools.some(tool => tool.name === 'connecteurs MCP' && tool.calls === 1));
  assert.match(readFileSync(markdown, 'utf8'), /Résumé d'usage/);
  assert.ok(!both.includes('—'));
});

test('turning excerpts off also cleans the cards and the page already written', () => {
  keepExcerpts();
  writeSession('session-cli-0006');
  cli('status');
  const cardFile = join(sandbox.kitDir, 'telemetry', 'sessions', 'session-cli-0006.json');
  const page = join(sandbox.kitDir, 'telemetry', 'index.html');
  assert.ok(readFileSync(cardFile, 'utf8').includes(SECRET));
  assert.ok(readFileSync(page, 'utf8').includes(SECRET));

  const result = JSON.parse(cli('settings', 'set', 'prompt_excerpts', 'none'));
  assert.equal(result.prompt_excerpts, 'none');
  assert.equal(result.cards_cleaned, 1);
  assert.ok(!readFileSync(cardFile, 'utf8').includes(SECRET));
  assert.ok(!readFileSync(cardFile, 'utf8').includes('export button'));
  assert.ok(!readFileSync(page, 'utf8').includes(SECRET));
  assert.match(cli('settings', 'set', 'no_such_key', '1'), /Réglage inconnu/);
});

test('a key typed in a correction never reaches the card or the page in clear', () => {
  const key = `sk-ant-api03-${'Zz9'.repeat(14)}`;
  keepExcerpts();
  const b = new TranscriptBuilder({ sessionId: 'session-cli-0041', start: recently() });
  b.human('Branche le module de paiement').wait(20).response();
  b.wait(20).human(`Non, ce n'est pas ça : la clé est ${key}, écris DB_PASSWORD=hunter2 pour sam@exemple.fr`).wait(10).response();
  b.writeTo(sandbox.projectsDir);
  cli('status');

  const card = readFileSync(join(sandbox.kitDir, 'telemetry', 'sessions', 'session-cli-0041.json'), 'utf8');
  const page = readFileSync(join(sandbox.kitDir, 'telemetry', 'index.html'), 'utf8');
  for (const leaked of [key, 'hunter2', 'sam@exemple.fr']) {
    assert.ok(!card.includes(leaked), leaked);
    assert.ok(!page.includes(leaked), leaked);
  }
  assert.match(JSON.parse(card).conversation.excerpts[0].text, /la clé est \[secret\], écris DB_PASSWORD=\[secret\] pour \[email\]/);
});

test('what is said during a pause stays unrecorded, even when the session goes on after it', () => {
  const b = new TranscriptBuilder({ sessionId: 'session-cli-0007', start: new Date(Date.now() - 600 * 1000).toISOString() });
  b.human('Before the pause: add a footer').wait(20).response();
  const file = b.writeTo(sandbox.projectsDir);
  cli('status');
  assert.match(cli('pause'), /en pause/);
  assert.equal(readJson(join(sandbox.kitDir, 'telemetry.json')).enabled, false);

  const stamp = offset => new Date(Date.now() + offset).toISOString();
  const line = (text, offset) => JSON.stringify({ type: 'user', uuid: `u-${offset}`, sessionId: b.sessionId, cwd: b.cwd, timestamp: stamp(offset), origin: { kind: 'human' }, message: { role: 'user', content: text } }) + '\n';
  appendFileSync(file, line(`secret-pendant-pause ${SECRET}`, 0));
  cli('status');
  const cardFile = join(sandbox.kitDir, 'telemetry', 'sessions', 'session-cli-0007.json');
  assert.equal(readJson(cardFile).prompts.human, 1);

  assert.match(cli('resume'), /reprise/);
  assert.equal(readJson(join(sandbox.kitDir, 'telemetry.json')).enabled, true);
  assert.equal(readJson(join(sandbox.stateDir, 'index.json')).paused_at, null);
  appendFileSync(file, line('After the pause: thanks', 4000));
  const later = new Date(Date.now() + 6000);
  utimesSync(file, later, later);
  cli('status');

  const card = readJson(cardFile);
  assert.equal(card.prompts.human, 2);
  assert.ok(!JSON.stringify(card).includes('secret-pendant-pause'));
  assert.ok(!readFileSync(join(sandbox.kitDir, 'telemetry', 'index.html'), 'utf8').includes(SECRET));
});

test('a pause also silences the heavy-command guard', () => {
  cli('status');
  const uncapped = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: ['npx', 'jest'].join(' ') }, cwd: sandbox.root };
  assert.match(hook(uncapped), /permissionDecision":"deny"/);
  cli('pause');
  assert.equal(hook(uncapped), '');
  assert.equal(readFileSync(join(sandbox.stateDir, 'guard-log.jsonl'), 'utf8').trim().split('\n').length, 1);
});

test('with an unreadable settings file nothing is recorded and no command overwrites it', () => {
  writeSession('session-cli-0020');
  cli('status');
  const file = join(sandbox.kitDir, 'telemetry-settings.json');
  const broken = '{ "enabled": false, "prompt_excerpts": "none", }';
  writeFileSync(file, broken);
  writeSession('session-cli-0021');

  assert.match(cli('status'), /réglages est illisible/);
  for (const args of [['pause'], ['resume'], ['settings', 'set', 'retention_days', '30']]) {
    const result = spawnSync(process.execPath, [CLI, ...args], { env: sandbox.childEnv, encoding: 'utf8', timeout: 60000 });
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stdout, /illisible/);
  }
  assert.equal(readFileSync(file, 'utf8'), broken);
  assert.equal(existsSync(join(sandbox.kitDir, 'telemetry', 'sessions', 'session-cli-0021.json')), false);
  assert.equal(readJson(join(sandbox.kitDir, 'telemetry.json')).enabled, false);
});

test('a pause made by editing the settings file, even a broken one, is honoured after the resume', () => {
  cli('status');
  const file = join(sandbox.kitDir, 'telemetry-settings.json');
  const stamp = offset => new Date(Date.now() + offset).toISOString();
  const held = (id, text) => {
    const b = new TranscriptBuilder({ sessionId: id, start: stamp(20) });
    b.human(text).wait(0.02).response();
    const path = b.writeTo(sandbox.projectsDir);
    hook({ hook_event_name: 'SessionStart', source: 'startup', session_id: id });
    hook({ hook_event_name: 'SessionEnd', session_id: id, transcript_path: path });
    return join(sandbox.kitDir, 'telemetry', 'sessions', `${id}.json`);
  };

  writeFileSync(file, '{ "enabled": false,, }');
  const whileBroken = held('session-cli-0030', `held while the file was broken ${SECRET}`);
  writeFileSync(file, JSON.stringify({ enabled: false }));
  const whilePaused = held('session-cli-0031', `held during a hand-made pause ${SECRET}`);
  assert.ok(readJson(join(sandbox.stateDir, 'index.json')).paused_at);

  assert.match(cli('resume'), /reprise/);
  cli('status');
  assert.equal(existsSync(whileBroken), false);
  assert.equal(existsSync(whilePaused), false);
  assert.ok(!readFileSync(join(sandbox.kitDir, 'telemetry', 'index.html'), 'utf8').includes(SECRET));
  assert.equal(readJson(join(sandbox.stateDir, 'index.json')).pauses.length, 1);

  const after = new TranscriptBuilder({ sessionId: 'session-cli-0032', start: stamp(20000) });
  after.human('held after the resume').wait(1).response();
  const afterFile = after.writeTo(sandbox.projectsDir);
  const later = new Date(Date.now() + 30000);
  utimesSync(afterFile, later, later);
  cli('status');
  assert.ok(existsSync(join(sandbox.kitDir, 'telemetry', 'sessions', 'session-cli-0032.json')));
});

test('purge asks for confirmation, then removes the cards and keeps the settings', () => {
  writeSession('session-cli-0009');
  cli('status');
  assert.match(cli('purge'), /Rien n'a été supprimé/);
  assert.ok(existsSync(join(sandbox.kitDir, 'telemetry', 'sessions', 'session-cli-0009.json')));
  assert.match(cli('purge', '--yes'), /1 fiche supprimée,/);
  assert.equal(existsSync(join(sandbox.kitDir, 'telemetry', 'sessions', 'session-cli-0009.json')), false);
  assert.ok(existsSync(join(sandbox.kitDir, 'telemetry-settings.json')));
});

test('after an uninstall the hooks rebuild nothing, until the person asks for the plugin again', () => {
  const transcript = writeSession('session-cli-0010');
  cli('status');
  const text = cli('uninstall');
  assert.match(text, /plugin uninstall telemetry-brain-kit@telemetry-brain-kit/);
  assert.equal(existsSync(join(sandbox.kitDir, 'telemetry.json')), false);
  assert.ok(existsSync(join(sandbox.kitDir, 'telemetry', 'sessions', 'session-cli-0010.json')));

  cli('uninstall', '--purge');
  const left = () => readdirSync(sandbox.kitDir).sort();
  assert.deepEqual(left(), ['telemetry-uninstalled.json']);

  hook({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'session-cli-0010b' });
  hook({ hook_event_name: 'SessionEnd', session_id: 'session-cli-0010', transcript_path: transcript });
  assert.equal(hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npx jest' }, cwd: sandbox.root }), '');
  assert.deepEqual(left(), ['telemetry-uninstalled.json']);

  assert.match(cli('consent', '--status'), /pas encore donné/);
  assert.deepEqual(left(), ['telemetry-uninstalled.json']);
  assert.match(cli('status'), /Fiches : 0 session/);
  assert.equal(readJson(join(sandbox.kitDir, 'telemetry.json')).enabled, false);
  cli('consent', '--yes');
  assert.equal(readJson(join(sandbox.kitDir, 'telemetry.json')).enabled, true);
  assert.equal(existsSync(join(sandbox.kitDir, 'telemetry-uninstalled.json')), false);
  assert.equal(existsSync(join(sandbox.kitDir, 'telemetry', 'sessions', 'session-cli-0010.json')), false);
});

test('doctor checks the installation and says what it found', () => {
  writeSession('session-cli-0011');
  const report = JSON.parse(cli('doctor', '--json'));
  const byName = Object.fromEntries(report.checks.map(c => [c.name, c]));

  assert.equal(report.platform, process.platform);
  assert.equal(byName.node.ok, true);
  assert.equal(byName.contrat.ok, true);
  assert.equal(byName['journaux de session'].ok, true);
  assert.match(byName.fiches.detail, /^1 fiche,/);
});
