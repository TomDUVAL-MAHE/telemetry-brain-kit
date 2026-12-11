import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { bootstrap } from '../client/lib/bootstrap.mjs';
import { classifyPrompt } from '../client/lib/conversation.mjs';
import { readJson } from '../client/lib/fsx.mjs';
import { buildInstincts, confidenceOf, decideInstinct, readInstincts, updateInstincts } from '../client/lib/instincts.mjs';
import { instinctsFile } from '../client/lib/paths.mjs';
import { applyRetention, catchUp, readCards } from '../client/lib/store.mjs';
import { buildReportData } from '../report/render.mjs';
import { makeSandbox } from './helpers/sandbox.mjs';
import { TranscriptBuilder } from './helpers/transcript.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'client', 'cli.mjs');
const DAY_MS = 24 * 3600 * 1000;
// A word that appears in no prompt but the corrections below: it must never reach the file
// when excerpts are off.
const MARKER = 'zorglubium';

let sandbox;
beforeEach(() => {
  sandbox = makeSandbox();
  sandbox.consent();
  sandbox.use();
});
afterEach(() => sandbox.cleanup());

function cli(...args) {
  return spawnSync(process.execPath, [CLI, ...args], { env: sandbox.childEnv, encoding: 'utf8', timeout: 60000 });
}

function session(id, { cwd = '/home/sam/work/shop-api', daysAgo = 1, corrections = [] } = {}) {
  const b = new TranscriptBuilder({ sessionId: id, cwd, start: new Date(Date.now() - daysAgo * DAY_MS).toISOString() });
  b.human('Ajoute un export CSV des commandes').wait(20).response();
  for (const text of corrections) b.wait(30).human(text).wait(10).response();
  return b.writeTo(sandbox.projectsDir);
}

function refresh(settings, now = Date.now()) {
  catchUp({ settings });
  return updateInstincts(settings, { now });
}

const said = n => `Je t'ai déjà dit de garder ${MARKER} numéro ${n}`;

test('each correction gets a family, the most precise one first', () => {
  assert.equal(classifyPrompt("Non, je t'ai déjà dit de ne pas toucher au schéma").family, 'already_said');
  assert.equal(classifyPrompt("Non, ce n'est pas ce que j'ai demandé").family, 'not_what_i_asked');
  assert.equal(classifyPrompt('Ça marche toujours pas').family, 'still_failing');
  assert.equal(classifyPrompt('You misread the spec').family, 'misunderstood');
  assert.equal(classifyPrompt('Revert that change').family, 'undo');
  assert.equal(classifyPrompt("C'est faux").family, 'wrong');
  assert.equal(classifyPrompt('Non.').family, 'flat_no');
  assert.equal(classifyPrompt('Ajoute un bouton').family, null);
});

test('with excerpts off, instincts hold references and no prompt text at all', () => {
  const { settings } = bootstrap();
  session('session-ins-0001', { corrections: [said(1), said(2)] });
  session('session-ins-0002', { corrections: [said(3)] });
  const built = refresh(settings);

  assert.equal(built.instincts.length, 1);
  const instinct = built.instincts[0];
  assert.equal(instinct.family, 'already_said');
  assert.equal(instinct.status, 'proposed');
  assert.equal(instinct.rule, null);
  assert.equal(instinct.occurrences, 3);
  assert.equal(instinct.sessions, 2);
  assert.equal(instinct.sample, null);
  assert.equal(instinct.scope, 'project');
  assert.equal(instinct.project, 'shop-api');
  assert.deepEqual(Object.keys(instinct.refs[0]).sort(), ['at', 'project', 'session_id']);
  assert.match(instinct.refs[0].at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.match(instinct.id, /^ins-[0-9a-f]{12}$/);

  const file = readFileSync(instinctsFile(), 'utf8');
  assert.ok(!file.includes(MARKER));
  assert.ok(!file.includes('garder'));
  for (const card of readCards()) {
    assert.ok(!JSON.stringify(card).includes(MARKER));
    assert.ok(card.conversation.correction_refs.every(r => r.text === null));
  }
});

test('the rebuild is idempotent and keeps the id', () => {
  const { settings } = bootstrap();
  session('session-ins-0010', { corrections: [said(1)] });
  const now = Date.now();
  const first = refresh(settings, now);
  const text = readFileSync(instinctsFile(), 'utf8');
  updateInstincts(settings, { now: now + 1000 });
  assert.equal(readFileSync(instinctsFile(), 'utf8'), text);

  session('session-ins-0011', { corrections: [said(2)] });
  const second = refresh(settings, now + 2000);
  assert.equal(second.instincts.length, 1);
  assert.equal(second.instincts[0].id, first.instincts[0].id);
  assert.equal(second.instincts[0].occurrences, 2);
});

test('an instinct is proposed from three corrections in two sessions, not before', () => {
  const { settings } = bootstrap();
  session('session-ins-0020', { corrections: [said(1), said(2), said(3)] });
  let built = refresh(settings);
  assert.equal(built.instincts[0].status, 'candidate');
  assert.equal(built.instincts[0].occurrences, 3);

  session('session-ins-0021', { corrections: ['Ça ne marche toujours pas'] });
  built = refresh(settings);
  assert.equal(built.instincts.find(i => i.family === 'already_said').status, 'candidate');

  session('session-ins-0022', { corrections: [said(4)] });
  built = refresh(settings);
  assert.equal(built.instincts.find(i => i.family === 'already_said').status, 'proposed');
  assert.equal(built.instincts.find(i => i.family === 'still_failing').status, 'candidate');
  assert.deepEqual(built.promotion, { min_occurrences: 3, min_sessions: 2 });
});

test('the same correction in two distinct projects makes a global instinct', () => {
  const { settings } = bootstrap();
  session('session-ins-0030', { cwd: '/home/sam/work/shop-api', corrections: [said(1)] });
  let built = refresh(settings);
  assert.equal(built.instincts[0].scope, 'project');

  session('session-ins-0031', { cwd: '/home/sam/work/billing', corrections: [said(2)] });
  built = refresh(settings);
  assert.equal(built.instincts.length, 1);
  assert.equal(built.instincts[0].scope, 'global');
  assert.equal(built.instincts[0].project, null);
  assert.deepEqual(built.instincts[0].projects, ['billing', 'shop-api']);
});

test('with short excerpts, similar wordings merge, others stay apart, and the sample is masked', () => {
  const settings = { ...bootstrap().settings, prompt_excerpts: 'short' };
  session('session-ins-0040', { corrections: ["Je t'ai déjà dit de lancer les tests unitaires avant chaque commit, mdp : hunter2"] });
  session('session-ins-0041', { corrections: ["Je t'ai déjà dit : lancer les tests unitaires avant chaque commit"] });
  session('session-ins-0042', { corrections: ["Je t'ai déjà dit que la documentation reste rédigée en anglais"] });
  session('session-ins-0043', { corrections: ["Je t'ai déjà dit"] });
  const built = refresh(settings);

  const family = built.instincts.filter(i => i.family === 'already_said');
  assert.equal(family.length, 3);
  const tests = family.find(i => i.sample && i.sample.includes('tests unitaires'));
  assert.equal(tests.occurrences, 2);
  assert.ok(tests.sample.includes('mdp : [secret]'));
  assert.ok(!readFileSync(instinctsFile(), 'utf8').includes('hunter2'));
  assert.equal(family.find(i => i.sample === null).occurrences, 1);
  assert.equal(built.excerpts_kept, true);

  const result = cli('settings', 'set', 'prompt_excerpts', 'none');
  assert.equal(result.status, 0, result.stderr);
  const scrubbed = readInstincts();
  assert.equal(scrubbed.excerpts_kept, false);
  assert.ok(scrubbed.instincts.every(i => i.sample === null));
  assert.ok(!readFileSync(instinctsFile(), 'utf8').includes('tests unitaires'));

  const merged = updateInstincts(bootstrap().settings);
  assert.equal(merged.instincts.length, 1);
  assert.equal(merged.instincts[0].occurrences, 4);
});

test('accept and reject from the command line: masked rule, closed instincts, clear refusals', () => {
  session('session-ins-0050', { corrections: [said(1), said(2)] });
  session('session-ins-0051', { corrections: [said(3), 'Revert that change'] });
  let result = cli('instincts', '--json');
  assert.equal(result.status, 0, result.stderr);
  const listed = JSON.parse(result.stdout);
  const proposed = listed.instincts.find(i => i.status === 'proposed');
  const other = listed.instincts.find(i => i.family === 'undo');
  assert.ok(proposed.refs.every(r => r.transcript && r.transcript.endsWith(`${r.session_id}.jsonl`)));
  assert.ok(!readFileSync(instinctsFile(), 'utf8').includes('transcript'));
  for (const ref of proposed.refs) assert.ok(readFileSync(ref.transcript, 'utf8').includes(`"timestamp":"${ref.at}"`), 'the skill finds the prompt line by its exact timestamp');

  assert.equal(cli('instincts', '--accept', proposed.id).status, 1);
  assert.equal(cli('instincts', '--accept', 'ins-000000000000', '--rule', 'x').status, 1);
  result = cli('instincts', '--accept', proposed.id, '--rule', 'Relire la consigne avant de coder ; le mdp est hunter2');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /skill learn/);
  let saved = readInstincts();
  let accepted = saved.instincts.find(i => i.id === proposed.id);
  assert.equal(accepted.status, 'accepted');
  assert.equal(accepted.rule, 'Relire la consigne avant de coder ; le mdp est [secret]');
  assert.ok(accepted.decided_at);
  assert.equal(cli('instincts', '--reject', proposed.id).status, 1);

  assert.equal(cli('instincts', '--reject', other.id).status, 0);
  assert.equal(readInstincts().instincts.find(i => i.id === other.id).status, 'rejected');

  session('session-ins-0052', { corrections: [said(4)] });
  result = cli('instincts');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /1 acceptées, 1 refusées/);
  saved = readInstincts();
  accepted = saved.instincts.find(i => i.id === proposed.id);
  assert.equal(accepted.occurrences, 3);
  assert.equal(accepted.rule, 'Relire la consigne avant de coder ; le mdp est [secret]');
  const fresh = saved.instincts.find(i => i.family === 'already_said' && i.id !== proposed.id);
  assert.equal(fresh.status, 'candidate');
  assert.equal(fresh.occurrences, 1);
});

test('without consent nothing is decided', () => {
  bootstrap();
  sandbox.consent('refused');
  const result = cli('instincts', '--reject', 'ins-000000000000');
  assert.equal(result.status, 1);
  assert.match(result.stdout, /accord/);
});

test('retention drops old references, and an instinct left with none goes, decided or not', () => {
  const settings = { ...bootstrap().settings, retention_days: 30 };
  session('session-ins-0060', { daysAgo: 60, corrections: [said(1)] });
  session('session-ins-0061', { daysAgo: 1, corrections: ['Revert that change'] });
  const built = refresh(settings);
  const old = built.instincts.find(i => i.family === 'already_said');
  decideInstinct(old.id, { accept: false });

  assert.equal(applyRetention(settings), 1);
  const after = updateInstincts(settings);
  assert.deepEqual(after.instincts.map(i => i.family), ['undo']);
});

test('a purge and an uninstall with purge delete the instincts', () => {
  session('session-ins-0070', { corrections: [said(1)] });
  assert.equal(cli('status').status, 0);
  assert.ok(existsSync(instinctsFile()));
  assert.equal(cli('purge', '--yes').status, 0);
  assert.equal(existsSync(instinctsFile()), false);

  session('session-ins-0071', { daysAgo: -0.01, corrections: [said(2)] });
  assert.equal(cli('status').status, 0);
  assert.ok(existsSync(instinctsFile()));
  assert.equal(cli('uninstall', '--purge').status, 0);
  assert.equal(existsSync(instinctsFile()), false);
});

test('confidence stays between 0.3 and 0.9 and follows occurrences, sessions and recency', () => {
  const now = Date.parse('2026-12-11T12:00:00.000Z');
  const today = new Date(now).toISOString();
  assert.equal(confidenceOf({ occurrences: 1, sessions: 1, lastSeen: today }, now), 0.49);
  assert.equal(confidenceOf({ occurrences: 10, sessions: 5, lastSeen: today }, now), 0.9);
  assert.equal(confidenceOf({ occurrences: 40, sessions: 40, lastSeen: today }, now), 0.9);
  assert.equal(confidenceOf({ occurrences: 1, sessions: 1, lastSeen: null }, now), 0.37);
  const old = new Date(now - 90 * DAY_MS).toISOString();
  assert.ok(confidenceOf({ occurrences: 1, sessions: 1, lastSeen: old }, now) >= 0.3);
});

test('a reference that comes back after a card is rebuilt is not counted twice', () => {
  const cards = [{ session_id: 's1', project: { label: 'p' }, conversation: { correction_refs: [{ at: '2026-12-01T10:00:00.000Z', family: 'undo', text: null }, { at: '2026-12-01T10:00:00.000Z', family: 'undo', text: null }] } }];
  const once = buildInstincts(cards, null);
  const twice = buildInstincts(cards, once);
  assert.equal(twice.instincts.length, 1);
  assert.equal(twice.instincts[0].occurrences, 1);
  assert.equal(twice.instincts[0].id, once.instincts[0].id);
});

test('the page counts recurring corrections and shows no wording when excerpts are off', () => {
  const { settings } = bootstrap();
  session('session-ins-0080', { corrections: [said(1), said(2)] });
  session('session-ins-0081', { corrections: [said(3)] });
  refresh(settings);
  const data = buildReportData();
  assert.equal(data.instincts.total, 1);
  assert.equal(data.instincts.counts.proposed, 1);
  assert.equal(data.instincts.open[0].sample, null);
  assert.ok(!JSON.stringify(data.instincts).includes(MARKER));
  assert.equal(readJson(instinctsFile()).schema, 1);
});
