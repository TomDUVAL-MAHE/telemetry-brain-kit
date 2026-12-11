import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readJson, writeJson } from '../client/lib/fsx.mjs';
import { settingsFile } from '../client/lib/paths.mjs';
import { loadSettings, saveSettings } from '../client/lib/settings.mjs';
import { makeSandbox } from './helpers/sandbox.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'client', 'cli.mjs');

let sandbox;
beforeEach(() => {
  sandbox = makeSandbox();
  sandbox.consent();
  sandbox.use();
});
afterEach(() => sandbox.cleanup());

function cli(...args) {
  const result = spawnSync(process.execPath, [CLI, ...args], { env: sandbox.childEnv, encoding: 'utf8', timeout: 60000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}

const handWritten = () => ({
  ...readJson(settingsFile()),
  team_note: 'gardé à la main',
  memory_watcher: { ...readJson(settingsFile()).memory_watcher, colour: 'bleu' },
});

test('saving the settings keeps the keys the plugin does not know, at any depth', () => {
  saveSettings({});
  writeJson(settingsFile(), handWritten());
  saveSettings({ ...loadSettings(), retention_days: 30 });
  const saved = readJson(settingsFile());
  assert.equal(saved.retention_days, 30);
  assert.equal(saved.team_note, 'gardé à la main');
  assert.equal(saved.memory_watcher.colour, 'bleu');
  assert.equal(saved.unreadable, undefined);
});

test('a pause, a resume, a settings set and a hook change keep the unknown keys', () => {
  cli('status');
  writeJson(settingsFile(), handWritten());
  cli('pause');
  cli('resume');
  cli('settings', 'set', 'retention_days', '60');
  cli('hooks', '--disable', 'heavy-guard');
  const saved = readJson(settingsFile());
  assert.equal(saved.retention_days, 60);
  assert.deepEqual(saved.hooks.disabled, ['heavy-guard']);
  assert.equal(saved.team_note, 'gardé à la main');
  assert.equal(saved.memory_watcher.colour, 'bleu');
});
