// Health of the hooks: the errors a hook ran into, and when each hook event last ran, so that
// `doctor` can tell a quiet hook from a broken one. Written only with consent.

import { appendFileSync, mkdirSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isUninstalled } from './bootstrap.mjs';
import { readConsent } from './consent.mjs';
import { forEachLine, readJson, statSafe, writeJson } from './fsx.mjs';
import { stateDir, userHome } from './paths.mjs';
import { redact } from './redact.mjs';
import { hookActive } from './settings.mjs';

const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
// Past this size the journal becomes `hook-errors.1.jsonl`, replacing the previous one: two
// files at most, about 128 KB in all.
export const HOOK_ERRORS_MAX_BYTES = 64 * 1024;
export const HOOK_ERRORS_WINDOW_DAYS = 7;
// A hook is said to be silent when it has not run for this many days while sessions that
// should have woken it went by.
export const HOOK_SILENT_DAYS = 3;
const MAX_MESSAGE = 200;

// The events each hook acts on. The guard and the watcher only run on shell commands.
const HOOK_EVENTS = Object.freeze({
  'session-start': ['SessionStart'],
  'session-end': ['SessionEnd'],
  'heavy-guard': ['PreToolUse'],
  'memory-watcher': ['PreToolUse', 'PostToolUse', 'PostToolUseFailure'],
});
const SHELL_HOOKS = new Set(['heavy-guard', 'memory-watcher']);

export function hookErrorsFile() {
  return join(stateDir(), 'hook-errors.jsonl');
}

export function hookErrorsArchive() {
  return join(stateDir(), 'hook-errors.1.jsonl');
}

export function hooksSeenFile() {
  return join(stateDir(), 'hooks-seen.json');
}

const withoutHome = text => [...new Set([userHome(), homedir()])].filter(Boolean).reduce((out, home) => out.split(home).join('~'), text);

const recording = () => !isUninstalled() && readConsent().status === 'accepted';

// The message is the only text kept: home folder shortened, secrets masked, cut short. The
// input of the hook is never written.
export function recordHookError(event, error, { now = Date.now() } = {}) {
  try {
    if (!recording()) return false;
    const file = hookErrorsFile();
    mkdirSync(stateDir(), { recursive: true });
    const st = statSafe(file);
    if (st && st.size > HOOK_ERRORS_MAX_BYTES) renameSync(file, hookErrorsArchive());
    const message = redact(withoutHome(String((error && error.message) || error || 'unknown'))).slice(0, MAX_MESSAGE);
    const entry = { when: new Date(now).toISOString(), event: typeof event === 'string' ? event.slice(0, 40) : null, code: (error && typeof error.code === 'string' && error.code) || null, message };
    appendFileSync(file, JSON.stringify(entry) + '\n');
    return true;
  } catch {
    return false;
  }
}

export function readHookErrors(sinceMs) {
  const entries = [];
  for (const file of [hookErrorsArchive(), hookErrorsFile()]) {
    if (!statSafe(file)) continue;
    forEachLine(file, line => {
      try {
        const entry = JSON.parse(line);
        if (entry && Date.parse(entry.when) >= sinceMs) entries.push(entry);
      } catch { /* a torn line is skipped */ }
    });
  }
  return entries.sort((a, b) => String(b.when).localeCompare(String(a.when)));
}

function readSeen() {
  const saved = readJson(hooksSeenFile(), null);
  return saved && typeof saved === 'object' && saved.seen && typeof saved.seen === 'object' ? saved : null;
}

// Written at most once an hour per event: the guard runs before every shell command.
export function noteHookRun(event, { now = Date.now() } = {}) {
  try {
    if (typeof event !== 'string' || !Object.values(HOOK_EVENTS).some(events => events.includes(event))) return;
    const saved = readSeen();
    const last = saved ? Date.parse(saved.seen[event] || '') : NaN;
    if (Number.isFinite(last) && now - last < HOUR_MS) return;
    const iso = new Date(now).toISOString();
    writeJson(hooksSeenFile(), { version: 1, tracking_since: (saved && saved.tracking_since) || iso, seen: { ...(saved ? saved.seen : {}), [event]: iso } });
  } catch { /* the next run tries again */ }
}

// Called by `doctor`: on an install that never noted a run, counting starts now, so an
// upgrade or a fresh install never reads as a silent hook.
export function startTracking({ now = Date.now() } = {}) {
  if (readSeen() || !recording()) return;
  writeJson(hooksSeenFile(), { version: 1, tracking_since: new Date(now).toISOString(), seen: {} });
}

// A hook is silent when it is active and consented, has not run for HOOK_SILENT_DAYS days,
// and a session that should have woken it ended since, an hour ago or more (the session in
// progress does not count). The guard and the watcher only need sessions with shell commands.
export function silentHooks({ settings, cards, consent, now = Date.now() }) {
  const saved = readSeen();
  if (!saved || !settings.enabled || consent.status !== 'accepted') return [];
  const start = Math.max(Date.parse(saved.tracking_since || '') || now, Date.parse(consent.since || consent.at || '') || 0);
  const silent = [];
  for (const [name, events] of Object.entries(HOOK_EVENTS)) {
    if (!hookActive(settings, name)) continue;
    const seen = events.map(e => Date.parse(saved.seen[e] || '')).filter(Number.isFinite);
    const lastSeen = seen.length ? Math.max(...seen) : null;
    const reference = Math.max(lastSeen ?? 0, start);
    if (now - reference < HOOK_SILENT_DAYS * DAY_MS) continue;
    const missed = cards.filter(card => {
      const end = Date.parse(card.time.end || '');
      if (!Number.isFinite(end) || end <= reference || end > now - HOUR_MS) return false;
      return !SHELL_HOOKS.has(name) || card.commands.shell_calls > 0;
    });
    if (missed.length) silent.push({ hook: name, last_seen: lastSeen === null ? null : new Date(lastSeen).toISOString(), sessions_since: missed.length });
  }
  return silent;
}
