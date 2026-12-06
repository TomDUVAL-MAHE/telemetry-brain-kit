#!/usr/bin/env node
// Single entry point of every hook. It never blocks or fails a session: whatever happens,
// it exits 0, and anything slow is handed to a detached worker.

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainModule } from './lib/fsx.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DAY_MS = 24 * 3600 * 1000;

function readInput() {
  try {
    const parsed = JSON.parse(readFileSync(0, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function print(output) {
  if (output) process.stdout.write(JSON.stringify(output));
}

// windowsHide keeps a console window from flashing at every session start and end.
function startDetached(script, args = []) {
  try {
    const child = spawn(process.execPath, [join(HERE, script), ...args], {
      detached: true, stdio: 'ignore', windowsHide: true,
    });
    child.unref();
  } catch { /* the next session start catches up */ }
}

function frenchDate(iso) {
  const d = new Date(iso);
  const pad = n => String(n).padStart(2, '0');
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
}

export function weeklyReminder(index, settings, now = Date.now()) {
  if (!settings.weekly_review.reminder) return null;
  const hasCards = Object.values(index.sessions).some(entry => entry.status === 'card');
  if (!hasCards) return null;
  const reference = Date.parse(index.last_review || index.installed_at || '');
  if (!Number.isFinite(reference) || now - reference < settings.weekly_review.every_days * DAY_MS) return null;
  const lastReminder = Date.parse(index.last_reminder || '');
  if (Number.isFinite(lastReminder) && now - lastReminder < DAY_MS) return null;
  const since = index.last_review
    ? `La dernière revue de la semaine date du ${frenchDate(index.last_review)}.`
    : "Aucune revue de la semaine n'a encore été faite.";
  return `Télémétrie locale (telemetry-brain-kit). ${since} Quand le moment s'y prête, propose à la personne en une ligne de lancer /telemetry-brain-kit:weekly-review. Ne la lance pas sans son accord.`;
}

async function onSessionStart(input) {
  const { bootstrap } = await import('./lib/bootstrap.mjs');
  const { settings } = bootstrap();
  if (!settings.enabled) return null;
  startDetached('worker.mjs');
  try {
    const { ensureWatcher } = await import('./watcher/launch.mjs');
    ensureWatcher(settings);
  } catch { /* the watcher is optional */ }
  if (input.source && input.source !== 'startup') return null;
  const { loadIndex, updateIndex } = await import('./lib/store.mjs');
  const reminder = weeklyReminder(loadIndex(), settings);
  if (!reminder) return null;
  updateIndex(index => {
    index.last_reminder = new Date().toISOString();
  });
  return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: reminder } };
}

async function onSessionEnd(input) {
  const { bootstrap } = await import('./lib/bootstrap.mjs');
  const { settings } = bootstrap();
  if (!settings.enabled) return null;
  const transcript = input.transcript_path || input.transcriptPath;
  startDetached('worker.mjs', typeof transcript === 'string' && transcript ? ['--transcript', transcript] : []);
  return null;
}

async function onToolEvent(input) {
  const { loadSettings } = await import('./lib/settings.mjs');
  if (!loadSettings().enabled) return null;
  const { decide } = await import('./guard/guard.mjs');
  return decide(input);
}

export async function handle(input) {
  const { isUninstalled } = await import('./lib/bootstrap.mjs');
  if (isUninstalled()) return null;
  switch (input.hook_event_name) {
    case 'SessionStart':
      return onSessionStart(input);
    case 'SessionEnd':
      return onSessionEnd(input);
    case 'PreToolUse':
    case 'PostToolUse':
    case 'PostToolUseFailure':
      return onToolEvent(input);
    default:
      return null;
  }
}

if (isMainModule(import.meta.url)) {
  handle(readInput()).then(print, () => {}).finally(() => process.exit(0));
}
