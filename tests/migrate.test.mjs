import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readJson, writeJson } from '../client/lib/fsx.mjs';
import { makeSandbox } from './helpers/sandbox.mjs';
import { TranscriptBuilder } from './helpers/transcript.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'client', 'cli.mjs');
const HOOK = join(ROOT, 'client', 'hook.mjs');
const CLEAR = 'hunter2-clair';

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

function hook(input) {
  const result = spawnSync(process.execPath, [HOOK], { env: sandbox.childEnv, input: JSON.stringify(input), encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.stderr);
  sandbox.waitForWorker();
  return result.stdout;
}

const startup = () => hook({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'session-migrate-start' });
const telemetry = (...parts) => join(sandbox.kitDir, 'telemetry', ...parts);
const settingsFile = () => join(sandbox.kitDir, 'telemetry-settings.json');
const markerFile = () => join(sandbox.stateDir, 'migrations.json');
const read = file => readFileSync(file, 'utf8');

// What version 0.1 left on a machine: short excerpts on, text kept in clear in a card, a
// review and the page, and no consent on file since 0.1 never asked.
function installV01({ excerpts = 'short' } = {}) {
  sandbox.consent();
  cli('settings', 'set', 'prompt_excerpts', 'short');
  const b = new TranscriptBuilder({ sessionId: 'session-migrate-0001', start: new Date(Date.now() - 7200 * 1000).toISOString() });
  b.human('Ajoute un export').wait(20).response().wait(20).human("Non, ce n'est pas ça").wait(10).response();
  b.writeTo(sandbox.projectsDir);
  cli('status');
  const cardFile = telemetry('sessions', 'session-migrate-0001.json');
  const card = readJson(cardFile);
  card.conversation.subject = `Le mdp c'est ${CLEAR}`;
  card.conversation.excerpts = [{ kind: 'correction', text: `Non, le mot de passe est ${CLEAR}`, responses_after: 3, active_min_after: 1 }];
  writeJson(cardFile, card);
  mkdirSync(telemetry('reviews'), { recursive: true });
  writeFileSync(telemetry('reviews', '2026-11-30.md'), `# Revue\n\nCorrection citée : « la clé : ${CLEAR} », de sam@exemple.fr, dans /Users/sam/work.\n`);
  appendFileSync(telemetry('index.html'), `<!-- ${CLEAR} -->`);
  rmSync(join(sandbox.stateDir, 'consent.json'));
  rmSync(markerFile());
  writeJson(settingsFile(), { ...readJson(settingsFile()), prompt_excerpts: excerpts });
  return cardFile;
}

test('the first run on a 0.1 install turns short excerpts off, erases the excerpts and masks the rest, without consent', () => {
  const cardFile = installV01();
  const old = new Date(Date.now() - 86400 * 1000);
  utimesSync(settingsFile(), old, old);

  const notice = JSON.parse(startup());
  assert.match(notice.systemMessage, /attend votre accord/);
  assert.match(notice.systemMessage, /repassés à aucun extrait, les extraits déjà gardés ont été effacés et le reste du texte gardé masqué\./);
  assert.match(notice.systemMessage, /sans texte de prompt/);
  assert.ok(!notice.systemMessage.includes('\n'));

  assert.equal(readJson(settingsFile()).prompt_excerpts, 'none');
  assert.equal(Math.round(statSync(settingsFile()).mtimeMs / 1000), Math.round(old.getTime() / 1000));
  const step = readJson(markerFile())['v0.2'];
  assert.equal(step.excerpts_reset, true);
  assert.equal(step.cards_cleared, 1);
  assert.equal(step.cards_masked, 0);
  assert.equal(step.reviews_masked, 1);
  assert.equal(step.page_rewritten, true);

  const card = readJson(cardFile);
  assert.ok(!JSON.stringify(card).includes(CLEAR));
  assert.equal(card.conversation.subject, null);
  assert.deepEqual(card.conversation.excerpts, []);
  assert.ok(card.conversation.correction_refs.every(r => r.text === null));
  assert.ok(!read(telemetry('index.html')).includes("ce n'est pas ça"));
  const review = read(telemetry('reviews', '2026-11-30.md'));
  assert.equal(review, '# Revue\n\nCorrection citée : « la clé : [secret] », de [email], dans ~/work.\n');
  assert.ok(!read(telemetry('index.html')).includes(CLEAR));

  assert.equal(existsSync(join(sandbox.stateDir, 'consent.json')), false);
  assert.match(cli('consent', '--status'), /pas encore donné/);
});

test('the migration runs once: a later choice of short excerpts stays, and nothing is masked again', () => {
  installV01();
  startup();
  const first = read(markerFile());
  startup();
  cli('status');
  assert.equal(read(markerFile()), first);

  sandbox.consent();
  cli('settings', 'set', 'prompt_excerpts', 'short');
  writeFileSync(telemetry('reviews', '2026-12-07.md'), `le mdp c'est ${CLEAR}\n`);
  startup();
  cli('status');
  assert.equal(readJson(settingsFile()).prompt_excerpts, 'short');
  assert.equal(read(markerFile()), first);
  assert.ok(read(telemetry('reviews', '2026-12-07.md')).includes(CLEAR));
});

test('a 0.1 install that had excerpts off is marked and masked, and its setting is left alone', () => {
  const cardFile = installV01({ excerpts: 'none' });
  const notice = JSON.parse(startup());
  assert.ok(!notice.systemMessage.includes('repassés'));
  const step = readJson(markerFile())['v0.2'];
  assert.equal(step.excerpts_reset, false);
  assert.equal(step.cards_cleared, 0);
  assert.equal(step.cards_masked, 1);
  assert.match(read(cardFile), /Le mdp c'est \[secret\]/);
  assert.equal(step.reviews_masked, 1);
  assert.ok(!read(telemetry('reviews', '2026-11-30.md')).includes(CLEAR));
});

test('a migration cut short after the reset still says it at the next run', () => {
  const cardFile = installV01();
  writeJson(markerFile(), { version: 1, 'v0.2': { pending: true, excerpts_reset: true } });
  writeJson(settingsFile(), { ...readJson(settingsFile()), prompt_excerpts: 'none' });
  assert.match(JSON.parse(startup()).systemMessage, /repassés à aucun extrait/);
  const step = readJson(markerFile())['v0.2'];
  assert.equal(step.pending, undefined);
  assert.equal(step.excerpts_reset, true);
  assert.ok(!read(cardFile).includes(CLEAR));
  assert.equal(readJson(cardFile).conversation.subject, null);
});

test('the consent line says the text was erased or masked only when it was', () => {
  installV01();
  const cardFile = telemetry('sessions', 'session-migrate-0001.json');
  const card = readJson(cardFile);
  card.conversation.subject = null;
  card.conversation.excerpts = [];
  card.conversation.excerpts_kept = true;
  card.conversation.correction_refs = card.conversation.correction_refs.map(r => ({ ...r, text: null }));
  writeJson(cardFile, card);
  rmSync(telemetry('reviews'), { recursive: true });
  const notice = JSON.parse(startup()).systemMessage;
  assert.match(notice, /repassés à aucun extrait\. Dites/);
  assert.ok(!/effacé|masqué/.test(notice.replace('courts extraits masqués', '')));
  const step = readJson(markerFile())['v0.2'];
  assert.deepEqual([step.cards_cleared, step.cards_masked, step.reviews_masked], [0, 0, 0]);
});

test('a fresh install is marked when its settings are first written, and an unreadable file waits', () => {
  startup();
  assert.equal(existsSync(sandbox.kitDir), false);
  cli('consent', '--yes');
  assert.ok(readJson(markerFile())['v0.2']);
  assert.equal(readJson(markerFile())['v0.2'].excerpts_reset, false);

  rmSync(markerFile());
  writeFileSync(settingsFile(), '{ "prompt_excerpts": "short", ');
  startup();
  assert.equal(existsSync(markerFile()), false);
  assert.equal(read(settingsFile()), '{ "prompt_excerpts": "short", ');
});

test('the reset of short excerpts keeps the keys of the settings file it does not know', () => {
  installV01();
  const before = readJson(settingsFile());
  writeJson(settingsFile(), { ...before, my_note: 'garde-moi', memory_watcher: { ...before.memory_watcher, custom_flag: true } });
  startup();
  const after = readJson(settingsFile());
  assert.equal(after.prompt_excerpts, 'none');
  assert.equal(after.my_note, 'garde-moi');
  assert.equal(after.memory_watcher.custom_flag, true);
  assert.equal(after.retention_days, before.retention_days);
});
