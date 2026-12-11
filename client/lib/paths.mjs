import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

// Test and trial override for the home that holds `.brain-kit`. It never moves the place
// where the AI tool keeps its own session logs.
export const HOME_OVERRIDE_ENV = 'TELEMETRY_BRAIN_KIT_HOME';

export function userHome() {
  return process.env[HOME_OVERRIDE_ENV] || homedir();
}

export function kitDir() {
  return join(userHome(), '.brain-kit');
}

export function brainConfigFile() {
  return join(kitDir(), 'config.json');
}

export function contractFile() {
  return join(kitDir(), 'telemetry.json');
}

export function settingsFile() {
  return join(kitDir(), 'telemetry-settings.json');
}

// The person's own prices, read before the ones shipped with the plugin.
export function pricesFile() {
  return join(kitDir(), 'telemetry-prices.json');
}

// Left behind by a clean uninstall: while it exists, hooks do nothing, so a plugin that is
// still installed cannot quietly rebuild what the person asked to remove.
export function uninstalledFile() {
  return join(kitDir(), 'telemetry-uninstalled.json');
}

export function stateDir() {
  return join(kitDir(), 'telemetry-state');
}

export function consentFile() {
  return join(stateDir(), 'consent.json');
}

// One-time changes already made to an install from an older version.
export function migrationsFile() {
  return join(stateDir(), 'migrations.json');
}

export function claudeConfigDir() {
  return process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
}

export function claudeProjectsDir() {
  return join(claudeConfigDir(), 'projects');
}

function readJsonQuiet(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function isDirectory(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function brainPath() {
  const config = readJsonQuiet(brainConfigFile());
  const candidate = config && typeof config.brain_path === 'string' ? config.brain_path : '';
  if (!candidate || !isAbsolute(candidate) || !isDirectory(candidate)) return null;
  return candidate;
}

export function cardsDir() {
  const brain = brainPath();
  return brain ? join(brain, 'system', 'telemetry') : join(kitDir(), 'telemetry');
}

export function sessionCardsDir(base = cardsDir()) {
  return join(base, 'sessions');
}

export function reportFile(base = cardsDir()) {
  return join(base, 'index.html');
}

// Recurring corrections, schema in docs/instincts-schema.md.
export function instinctsFile(base = cardsDir()) {
  return join(base, 'instincts.json');
}

export function machineFile(base = cardsDir()) {
  return join(base, 'machine.json');
}

export function exists(p) {
  return existsSync(p);
}

// Shortens a path for display and storage: the home prefix becomes `~`, so a card never
// carries the account name of the person.
export function tildify(p) {
  if (typeof p !== 'string' || !p) return p;
  // Windows paths are case-insensitive: the same home can be written with another casing.
  const fold = x => (/^[a-zA-Z]:[\\/]/.test(x) ? x.toLowerCase() : x);
  for (const home of new Set([homedir(), userHome()])) {
    if (!home) continue;
    const prefix = fold(home);
    const candidate = fold(p);
    if (candidate === prefix || candidate.startsWith(prefix + '/') || candidate.startsWith(prefix + '\\')) {
      return '~' + p.slice(home.length);
    }
  }
  return p;
}
