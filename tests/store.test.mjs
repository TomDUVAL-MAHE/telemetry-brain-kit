import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { bootstrap } from '../client/lib/bootstrap.mjs';
import { readJson, sleepSync, writeJson } from '../client/lib/fsx.mjs';
import { brainConfigFile, cardsDir, contractFile, settingsFile } from '../client/lib/paths.mjs';
import { loadSettings, saveSettings } from '../client/lib/settings.mjs';
import { applyRetention, catchUp, loadIndex, purgeCards, readCards } from '../client/lib/store.mjs';
import { makeSandbox } from './helpers/sandbox.mjs';
import { TranscriptBuilder } from './helpers/transcript.mjs';

let sandbox;
beforeEach(() => {
  sandbox = makeSandbox();
  sandbox.use();
});
afterEach(() => sandbox.cleanup());

function session(options, prompt = 'Add a search box, tests must pass') {
  const b = new TranscriptBuilder(options);
  b.human(prompt).wait(30).response();
  return b;
}

test('bootstrap writes the contract file, the settings file and the cards folder', () => {
  const { cards, settings } = bootstrap();

  assert.equal(cards, join(sandbox.kitDir, 'telemetry'));
  assert.deepEqual(readJson(contractFile()), { version: 1, enabled: true, cards_path: cards });
  assert.equal(readJson(settingsFile()).retention_days, settings.retention_days);
  assert.ok(existsSync(join(cards, 'README.md')));
});

test('cards move under the brain once the brain installer has recorded its path', () => {
  bootstrap();
  session({ sessionId: 'session-before-brain' }).writeTo(sandbox.projectsDir);
  catchUp({ settings: loadSettings() });

  const brain = join(sandbox.root, 'my brain');
  mkdirSync(brain, { recursive: true });
  writeJson(brainConfigFile(), { version: 1, brain_path: brain });
  const { cards, migrated } = bootstrap();

  assert.equal(cards, join(brain, 'system', 'telemetry'));
  assert.equal(migrated, 1);
  assert.equal(readJson(contractFile()).cards_path, cards);
  assert.equal(readCards().length, 1);
});

test('a brain path that no longer exists falls back to the kit folder', () => {
  writeJson(brainConfigFile(), { version: 1, brain_path: join(sandbox.root, 'gone') });
  assert.equal(cardsDir(), join(sandbox.kitDir, 'telemetry'));
});

test('catch-up builds one card per session log and only re-reads logs that changed', () => {
  const { settings } = bootstrap();
  const a = session({ sessionId: 'session-a' });
  const fileA = a.writeTo(sandbox.projectsDir);
  session({ sessionId: 'session-b', cwd: '/home/sam/work/web-front' }).writeTo(sandbox.projectsDir);
  new TranscriptBuilder({ sessionId: 'session-empty' }).raw({ type: 'custom-title', customTitle: 'made-up' }).writeTo(sandbox.projectsDir);

  assert.deepEqual(catchUp({ settings }), { processed: 3, cards: 2, remaining: 0 });
  assert.deepEqual(readCards().map(c => c.session_id).sort(), ['session-a', 'session-b']);
  assert.equal(loadIndex().sessions['session-empty'].status, 'empty');
  assert.deepEqual(catchUp({ settings }), { processed: 0, cards: 0, remaining: 0 });

  a.wait(60).human('One more thing').wait(5).response();
  writeFileSync(fileA, a.text());
  const later = new Date(Date.now() + 5000);
  utimesSync(fileA, later, later);
  assert.equal(catchUp({ settings }).processed, 1);
  assert.equal(readCards().find(c => c.session_id === 'session-a').prompts.human, 2);
});

test('the session that just ended is read first and is not marked as recovered', () => {
  const { settings } = bootstrap();
  session({ sessionId: 'session-old' }).writeTo(sandbox.projectsDir);
  const ended = session({ sessionId: 'session-ended' }).writeTo(sandbox.projectsDir);
  catchUp({ settings, first: ended });

  const byId = Object.fromEntries(readCards().map(c => [c.session_id, c]));
  assert.equal(byId['session-ended'].recovered, false);
  assert.equal(byId['session-old'].recovered, true);
});

test('a log deleted by the AI tool leaves its card in place and leaves the index', () => {
  const { settings } = bootstrap();
  const kept = session({ sessionId: 'session-kept' }).writeTo(sandbox.projectsDir);
  const dropped = session({ sessionId: 'session-log-deleted' }).writeTo(sandbox.projectsDir);
  catchUp({ settings });
  rmSync(dropped);
  catchUp({ settings });

  assert.deepEqual(Object.keys(loadIndex().sessions), ['session-kept']);
  assert.equal(readCards().length, 2);
  assert.ok(existsSync(kept));
});

test('include and exclude paths decide which sessions get a card', () => {
  bootstrap();
  const settings = saveSettings({ include_paths: ['/home/sam/work'], exclude_paths: ['/home/sam/work/private'] });
  session({ sessionId: 'session-in', cwd: '/home/sam/work/shop-api' }).writeTo(sandbox.projectsDir);
  session({ sessionId: 'session-out', cwd: '/home/sam/perso/notes' }).writeTo(sandbox.projectsDir);
  session({ sessionId: 'session-excluded', cwd: '/home/sam/work/private/diary' }).writeTo(sandbox.projectsDir);
  catchUp({ settings });

  assert.deepEqual(readCards().map(c => c.session_id), ['session-in']);
  assert.equal(loadIndex().sessions['session-out'].status, 'out_of_scope');
});

test('a forked session does not count the lines it copied from its parent', () => {
  const { settings } = bootstrap();
  const parent = session({ sessionId: 'session-parent' });
  const parentFile = parent.writeTo(sandbox.projectsDir);
  const old = new Date(Date.now() - 3600 * 1000);
  utimesSync(parentFile, old, old);
  catchUp({ settings });

  const fork = new TranscriptBuilder({ sessionId: 'session-fork' });
  fork.raw({ type: 'derived-from', sessionId: 'session-fork', sessions: [{ id: 'session-parent', type: 'fork', via: 'made-up' }], v: 1 });
  for (const entry of parent.entries) fork.raw({ ...entry, sessionId: 'session-fork' });
  fork.wait(600).human('prompt of the fork only').wait(5).response();
  fork.writeTo(sandbox.projectsDir);
  catchUp({ settings });

  const card = readCards().find(c => c.session_id === 'session-fork');
  assert.equal(card.prompts.human, 1);
  assert.equal(card.lineage.replayed_entries, parent.entries.length);
});

test('a fork read before its parent is read again once the parent is known', () => {
  const { settings } = bootstrap();
  const parent = session({ sessionId: 'session-parent-late' });
  const parentFile = parent.writeTo(sandbox.projectsDir);
  const old = new Date(Date.now() - 3600 * 1000);
  utimesSync(parentFile, old, old);
  sleepSync(30);
  const fork = new TranscriptBuilder({ sessionId: 'session-fork-early' });
  for (const entry of parent.entries) fork.raw({ ...entry, sessionId: 'session-fork-early' });
  fork.wait(600).human('prompt of the fork only').wait(5).response();
  fork.writeTo(sandbox.projectsDir);

  const result = catchUp({ settings });
  const byId = Object.fromEntries(readCards().map(c => [c.session_id, c]));
  assert.equal(result.cards, 2);
  assert.equal(byId['session-parent-late'].prompts.human, 1);
  assert.equal(byId['session-fork-early'].prompts.human, 1);
  assert.deepEqual(loadIndex().sessions['session-fork-early'].ancestors, ['session-parent-late']);
  assert.deepEqual(catchUp({ settings }), { processed: 0, cards: 0, remaining: 0 });
});

test('a session outside the chosen folders is set aside without reading its subagents', () => {
  bootstrap();
  const settings = saveSettings({ include_paths: ['/home/sam/work'] });
  const outside = session({ sessionId: 'session-outside', cwd: '/home/sam/perso/notes' });
  const file = outside.writeTo(sandbox.projectsDir);
  mkdirSync(join(file.replace(/\.jsonl$/, ''), 'subagents'), { recursive: true });
  writeFileSync(join(file.replace(/\.jsonl$/, ''), 'subagents', 'agent-x.jsonl'), 'x'.repeat(1000));
  catchUp({ settings });

  assert.equal(loadIndex().sessions['session-outside'].status, 'out_of_scope');
  assert.equal(loadIndex().sessions['session-outside'].first_uuid, null);
});

test('a purge is not undone by the next catch-up, and new work still gets a card', () => {
  const { settings } = bootstrap();
  session({ sessionId: 'session-purged' }).writeTo(sandbox.projectsDir);
  catchUp({ settings });
  assert.equal(purgeCards({ now: Date.now() + 2000 }), 1);
  assert.deepEqual(catchUp({ settings }), { processed: 0, cards: 0, remaining: 0 });
  assert.equal(readCards().length, 0);

  const fresh = session({ sessionId: 'session-after-purge' }).writeTo(sandbox.projectsDir);
  const later = new Date(Date.now() + 10000);
  utimesSync(fresh, later, later);
  assert.equal(catchUp({ settings }).cards, 1);
});

test('retention removes cards older than the chosen number of days, zero keeps everything', () => {
  bootstrap();
  session({ sessionId: 'session-ancient', start: '2025-01-10T12:00:00.000Z' }).writeTo(sandbox.projectsDir);
  session({ sessionId: 'session-recent', start: '2026-03-01T12:00:00.000Z' }).writeTo(sandbox.projectsDir);
  catchUp({ settings: loadSettings() });
  const now = Date.parse('2026-03-02T12:00:00.000Z');

  assert.equal(applyRetention(saveSettings({ retention_days: 0 }), { now }), 0);
  assert.equal(applyRetention(saveSettings({ retention_days: 90 }), { now }), 1);
  assert.deepEqual(readCards().map(c => c.session_id), ['session-recent']);
});

test('a broken settings file falls back to safe defaults and a broken log does not stop the others', () => {
  bootstrap();
  writeFileSync(settingsFile(), '{ not json');
  const settings = loadSettings();
  assert.equal(settings.enabled, true);
  assert.equal(settings.prompt_excerpts, 'short');

  const good = session({ sessionId: 'session-good' }).writeTo(sandbox.projectsDir);
  appendFileSync(good, '{"type":"user","message":{"role":"user","content":"cut off in the mid');
  catchUp({ settings });
  assert.equal(readCards().length, 1);
  assert.ok(readFileSync(good, 'utf8').endsWith('mid'));
});
