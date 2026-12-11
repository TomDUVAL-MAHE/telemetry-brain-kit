import { readJson, statSafe, writeJson } from './fsx.mjs';
import { settingsFile } from './paths.mjs';

// The names under which each hook of the plugin can be cut. They are part of the settings file
// and of the command line: never rename one.
//   session-start   catch-up of the cards and weekly review reminder, at the start of a session
//   session-end     card of the session that just ended
//   heavy-guard     refusal of heavy or uncapped commands before they run
//   memory-watcher  start of the memory watcher and relay of its notices; cut, the watcher stops
export const HOOK_NAMES = Object.freeze(['session-start', 'session-end', 'heavy-guard', 'memory-watcher']);
export const HOOK_PROFILES = Object.freeze({
  off: Object.freeze([]),
  minimal: Object.freeze(['session-end']),
  standard: HOOK_NAMES,
});

export const DEFAULT_SETTINGS = Object.freeze({
  version: 1,
  enabled: true,
  prompt_excerpts: 'none',
  retention_days: 180,
  include_paths: [],
  exclude_paths: [],
  weekly_review: { reminder: true, every_days: 7 },
  hooks: { profile: 'standard', disabled: [] },
  heavy_guard: { enabled: true, max_workers: 2, max_heavy: 1 },
  memory_watcher: {
    enabled: 'auto',
    budget_gb: 5,
    interval_s: 10,
    resume_after: 6,
    stop_after_min: 5,
    priorities: [],
  },
});

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function merge(defaults, overrides) {
  const out = {};
  for (const key of Object.keys(defaults)) {
    const base = defaults[key];
    const given = overrides ? overrides[key] : undefined;
    if (isPlainObject(base)) out[key] = merge(base, isPlainObject(given) ? given : null);
    else if (given === undefined || given === null) out[key] = Array.isArray(base) ? [...base] : base;
    else if (Array.isArray(base)) out[key] = Array.isArray(given) ? given.filter(x => typeof x === 'string' && x.trim()) : [...base];
    else if (typeof base === 'number') out[key] = Number.isFinite(Number(given)) ? Number(given) : base;
    else out[key] = given;
  }
  return out;
}

export function normalizeSettings(raw) {
  const merged = merge(DEFAULT_SETTINGS, isPlainObject(raw) ? raw : null);
  merged.enabled = merged.enabled !== false;
  if (merged.prompt_excerpts !== 'short') merged.prompt_excerpts = 'none';
  merged.retention_days = Math.max(0, Math.floor(merged.retention_days));
  if (!Object.hasOwn(HOOK_PROFILES, merged.hooks.profile)) merged.hooks.profile = 'standard';
  merged.hooks.disabled = HOOK_NAMES.filter(name => merged.hooks.disabled.includes(name));
  merged.heavy_guard.enabled = merged.heavy_guard.enabled !== false;
  merged.heavy_guard.max_workers = Math.max(1, Math.floor(merged.heavy_guard.max_workers));
  merged.heavy_guard.max_heavy = Math.max(0, Math.floor(merged.heavy_guard.max_heavy));
  merged.weekly_review.reminder = merged.weekly_review.reminder !== false;
  merged.weekly_review.every_days = Math.max(1, Math.floor(merged.weekly_review.every_days));
  const watcher = merged.memory_watcher;
  if (watcher.enabled !== true && watcher.enabled !== false) watcher.enabled = 'auto';
  watcher.budget_gb = Math.max(0.1, watcher.budget_gb);
  watcher.interval_s = Math.min(120, Math.max(2, watcher.interval_s));
  watcher.resume_after = Math.max(1, Math.floor(watcher.resume_after));
  watcher.stop_after_min = Math.max(0, watcher.stop_after_min);
  return merged;
}

// A settings file that exists but cannot be read is never replaced: the person edited it,
// and may have meant "paused" or "no excerpts". Until it is repaired the plugin takes the
// most private reading: paused, no prompt text.
export function loadSettings() {
  if (!statSafe(settingsFile())) return normalizeSettings(null);
  const raw = readJson(settingsFile(), undefined);
  if (isPlainObject(raw)) return normalizeSettings(raw);
  return { ...normalizeSettings(null), enabled: false, prompt_excerpts: 'none', unreadable: true };
}

// Keys the plugin does not know, at any depth, stay as the person wrote them: a key added by
// hand, or by a later version, survives a pause or a `settings set`.
function withUnknownKeys(raw, normalized, defaults) {
  if (!isPlainObject(raw)) return normalized;
  const out = { ...normalized };
  for (const [key, value] of Object.entries(raw)) {
    if (!Object.hasOwn(defaults, key)) out[key] = value;
    else if (isPlainObject(defaults[key]) && isPlainObject(value)) out[key] = withUnknownKeys(value, normalized[key], defaults[key]);
  }
  return out;
}

export function saveSettings(settings) {
  const normalized = normalizeSettings(settings);
  const raw = readJson(settingsFile(), null);
  const { unreadable, ...given } = isPlainObject(settings) ? settings : {};
  writeJson(settingsFile(), withUnknownKeys(given, withUnknownKeys(raw, normalized, DEFAULT_SETTINGS), DEFAULT_SETTINGS));
  return normalized;
}

// The settings file is meant to be read and edited by hand, so it is written in full the
// first time rather than left implicit.
export function ensureSettingsFile() {
  if (!statSafe(settingsFile())) saveSettings(DEFAULT_SETTINGS);
  return loadSettings();
}

// A hook acts when its profile includes it and it is not cut by name. Consent and pause are
// checked before, by the callers.
export function hookActive(settings, name) {
  const hooks = settings && isPlainObject(settings.hooks) ? settings.hooks : {};
  const profile = HOOK_PROFILES[hooks.profile] || HOOK_PROFILES.standard;
  return profile.includes(name) && !(Array.isArray(hooks.disabled) && hooks.disabled.includes(name));
}

export function activeHooks(settings) {
  return HOOK_NAMES.filter(name => hookActive(settings, name));
}

function normalizePath(p) {
  return String(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function isUnder(path, root) {
  const p = normalizePath(path);
  const r = normalizePath(root);
  return Boolean(r) && (p === r || p.startsWith(r + '/'));
}

export function isPathInScope(path, settings) {
  if (typeof path !== 'string' || !path) return settings.include_paths.length === 0;
  if (settings.exclude_paths.some(root => isUnder(path, root))) return false;
  if (settings.include_paths.length === 0) return true;
  return settings.include_paths.some(root => isUnder(path, root));
}
