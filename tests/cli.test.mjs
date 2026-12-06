import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, utimesSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readJson } from '../client/lib/fsx.mjs';
import { makeSandbox } from './helpers/sandbox.mjs';
import { TranscriptBuilder } from './helpers/transcript.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'client', 'cli.mjs');
const SECRET = 'carotte-bleue-4821';

let sandbox;
beforeEach(() => {
  sandbox = makeSandbox();
});
afterEach(() => sandbox.cleanup());

function cli(...args) {
  const result = spawnSync(process.execPath, [CLI, ...args], { env: sandbox.childEnv, encoding: 'utf8', timeout: 60000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}

const recently = (hoursAgo = 2) => new Date(Date.now() - hoursAgo * 3600 * 1000).toISOString();

function writeSession(id, { cwd = '/home/sam/work/shop-api', prompt = 'Add an export button, the test must pass', hoursAgo = 2 } = {}) {
  const b = new TranscriptBuilder({ sessionId: id, cwd, start: recently(hoursAgo) });
  b.human(prompt).wait(30).response({ tools: [{ id: `${id}-t`, name: 'Bash', input: { command: 'node --version' } }] });
  b.wait(2).toolResult(`${id}-t`);
  b.wait(20).human(`Non, ce n'est pas ça : le mot de passe est ${SECRET}`).wait(10).response();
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

  for (const forbidden of [SECRET, 'shop-api', '/home/sam', 'session-cli-0005', 'export button']) assert.ok(!both.includes(forbidden), forbidden);
  assert.equal(JSON.parse(readFileSync(jsonFile, 'utf8')).totals.sessions, 1);
  assert.match(readFileSync(markdown, 'utf8'), /Résumé d'usage/);
  assert.ok(!both.includes('—'));
});

test('excerpts can be turned off, and then no card keeps prompt text', () => {
  const file = writeSession('session-cli-0006');
  cli('status');
  const cardFile = join(sandbox.kitDir, 'telemetry', 'sessions', 'session-cli-0006.json');
  assert.ok(readFileSync(cardFile, 'utf8').includes(SECRET));

  assert.equal(JSON.parse(cli('settings', 'set', 'prompt_excerpts', 'none')).prompt_excerpts, 'none');
  const later = new Date(Date.now() + 5000);
  utimesSync(file, later, later);
  cli('status');
  assert.ok(!readFileSync(cardFile, 'utf8').includes(SECRET));
  assert.match(cli('settings', 'set', 'no_such_key', '1'), /Réglage inconnu/);
});

test('a pause stops recording, and what ran during the pause stays unrecorded after resume', () => {
  writeSession('session-cli-0007');
  cli('status');
  assert.match(cli('pause'), /en pause/);
  assert.equal(readJson(join(sandbox.kitDir, 'telemetry.json')).enabled, false);

  const during = writeSession('session-cli-0008');
  const soon = new Date(Date.now() + 2000);
  utimesSync(during, soon, soon);
  cli('status');
  const cards = () => JSON.parse(cli('usage', '--days', '7')).summary.totals.sessions;
  assert.equal(cards(), 1);

  const index = join(sandbox.stateDir, 'index.json');
  const paused = readJson(index);
  assert.ok(paused.paused_at);
  assert.match(cli('resume'), /reprise/);
  assert.equal(readJson(join(sandbox.kitDir, 'telemetry.json')).enabled, true);
  assert.equal(readJson(index).paused_at, null);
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

test('uninstall removes the contract file so the brain stops handing over to the plugin', () => {
  writeSession('session-cli-0010');
  cli('status');
  const text = cli('uninstall');
  assert.match(text, /plugin uninstall telemetry-brain-kit@telemetry-brain-kit/);
  assert.equal(existsSync(join(sandbox.kitDir, 'telemetry.json')), false);
  assert.ok(existsSync(join(sandbox.kitDir, 'telemetry', 'sessions', 'session-cli-0010.json')));

  cli('uninstall', '--purge');
  assert.equal(existsSync(join(sandbox.kitDir, 'telemetry', 'sessions')), false);
  assert.equal(existsSync(join(sandbox.kitDir, 'telemetry-settings.json')), false);
  assert.equal(existsSync(sandbox.stateDir), false);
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
