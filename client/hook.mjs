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

// Kept in a small journal that `doctor` reads; never shown in the session.
async function noteError(event, error) {
  try {
    const { recordHookError } = await import('./lib/health.mjs');
    recordHookError(event, error);
  } catch { /* nothing more can be done from a hook */ }
}

// windowsHide keeps a console window from flashing at every session start and end.
function startDetached(script, args = []) {
  try {
    const child = spawn(process.execPath, [join(HERE, script), ...args], {
      detached: true, stdio: 'ignore', windowsHide: true,
    });
    child.unref();
    return null;
  } catch (error) {
    return error; // the next session start catches up
  }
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

// Shown once per session at most: only a fresh start asks, not a resume, a clear or a compaction.
async function consentNotice(input, settings) {
  if (input.source && input.source !== 'startup') return null;
  const { cardsDir } = await import('./lib/paths.mjs');
  // An install from before consent existed may already be set to keep short excerpts.
  const text = settings.prompt_excerpts === 'short' ? 'avec de courts extraits masqués de vos prompts' : 'sans texte de prompt';
  const { excerptsWereReset } = await import('./lib/migrate.mjs');
  const reset = excerptsWereReset() ? ' Vos réglages gardaient de courts extraits de prompts : ils sont repassés à aucun extrait, et le texte déjà gardé a été masqué.' : '';
  return {
    systemMessage: `telemetry-brain-kit attend votre accord : s'il est donné, il écrira sur ce poste une fiche par session commencée après l'accord (durées, nombre de prompts, outils, tokens, ${text}) dans ${cardsDir()}, ne lira jamais les sessions tenues avant, et rien ne sortira du poste.${reset} Dites « accepte la télémétrie » ou « refuse la télémétrie ».`,
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: "Télémétrie locale (telemetry-brain-kit) : la personne vient de voir une ligne qui lui demande son accord. Ne réponds pas à sa place : n'accepte et ne refuse qu'après sa réponse explicite, avec le skill telemetry (commande consent).",
    },
  };
}

// Setting up still runs during a pause: it records the pause and tells the brain about it.
async function onSessionStart(input, settings, active) {
  if (!active('session-start') && !active('memory-watcher')) return null;
  const { bootstrap } = await import('./lib/bootstrap.mjs');
  bootstrap();
  if (!settings.enabled) return null;
  if (active('session-start')) {
    const failed = startDetached('worker.mjs');
    if (failed) await noteError('SessionStart', failed);
  }
  if (active('memory-watcher')) {
    try {
      const { ensureWatcher } = await import('./watcher/launch.mjs');
      ensureWatcher(settings);
    } catch (error) {
      await noteError('SessionStart', error); // the watcher is optional
    }
  }
  if (!active('session-start') || (input.source && input.source !== 'startup')) return null;
  const { loadIndex, updateIndex } = await import('./lib/store.mjs');
  const reminder = weeklyReminder(loadIndex(), settings);
  if (!reminder) return null;
  updateIndex(index => {
    index.last_reminder = new Date().toISOString();
  });
  return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: reminder } };
}

async function onSessionEnd(input, settings, active) {
  if (!active('session-end')) return null;
  const { bootstrap } = await import('./lib/bootstrap.mjs');
  bootstrap();
  if (!settings.enabled) return null;
  const transcript = input.transcript_path || input.transcriptPath;
  const failed = startDetached('worker.mjs', typeof transcript === 'string' && transcript ? ['--transcript', transcript] : []);
  if (failed) await noteError('SessionEnd', failed);
  return null;
}

async function onToolEvent(input, settings, active) {
  if (!settings.enabled) return null;
  const guard = active('heavy-guard');
  const notices = active('memory-watcher');
  if (!guard && !notices) return null;
  const { decide } = await import('./guard/guard.mjs');
  return decide(input, { settings: { ...settings, heavy_guard: { ...settings.heavy_guard, enabled: settings.heavy_guard.enabled && guard } }, notices });
}

export async function handle(input) {
  const { isUninstalled } = await import('./lib/bootstrap.mjs');
  if (isUninstalled()) return null;
  let migrationError = null;
  try {
    const { migrate } = await import('./lib/migrate.mjs');
    migrate();
  } catch (error) {
    migrationError = error; // tried again at the next run
  }
  // The settings are read once, here: pause, hook profile and hooks cut by name. Consent is
  // checked first, and a pause stops every hook whatever the profile says.
  const { hookActive, loadSettings } = await import('./lib/settings.mjs');
  const settings = loadSettings();
  const { readConsent } = await import('./lib/consent.mjs');
  const consent = readConsent();
  if (consent.status !== 'accepted') {
    return input.hook_event_name === 'SessionStart' && consent.status === 'pending' ? consentNotice(input, settings) : null;
  }
  if (migrationError) await noteError(input.hook_event_name, migrationError);
  const { noteHookRun } = await import('./lib/health.mjs');
  noteHookRun(input.hook_event_name);
  const active = name => hookActive(settings, name);
  switch (input.hook_event_name) {
    case 'SessionStart':
      return onSessionStart(input, settings, active);
    case 'SessionEnd':
      return onSessionEnd(input, settings, active);
    case 'PreToolUse':
    case 'PostToolUse':
    case 'PostToolUseFailure':
      return onToolEvent(input, settings, active);
    default:
      return null;
  }
}

if (isMainModule(import.meta.url)) {
  const input = readInput();
  handle(input).then(print, error => noteError(input.hook_event_name, error)).finally(() => process.exit(0));
}
