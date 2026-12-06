import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { listTranscripts, readEntryUuids, readSessionTrace } from '../sources/claude-code.mjs';
import { buildCard, isEmptyCard } from './card.mjs';
import { readJson, statSafe, withLock, writeJson } from './fsx.mjs';
import { brainPath, cardsDir, sessionCardsDir, stateDir, tildify } from './paths.mjs';
import { isPathInScope } from './settings.mjs';

let isHeavyCommand = null;
try {
  ({ isHeavyCommand } = await import('../guard/classify.mjs'));
} catch { /* cards are still built without the heavy-command count */ }

const INDEX_VERSION = 1;
const MAX_ANCESTORS = 3;
const MAX_ANCESTOR_BYTES = 256 * 1024 * 1024;

export function indexFile() {
  return join(stateDir(), 'index.json');
}

export function loadIndex() {
  const index = readJson(indexFile(), null);
  if (!index || index.version !== INDEX_VERSION || typeof index.sessions !== 'object' || index.sessions === null) {
    return { version: INDEX_VERSION, installed_at: new Date().toISOString(), sessions: {}, last_review: null, last_reminder: null, last_machine: null, purged_at: null };
  }
  return index;
}

export function saveIndex(index) {
  writeJson(indexFile(), index);
}

export function updateIndex(mutate) {
  return withLock(indexFile(), () => {
    const index = loadIndex();
    const result = mutate(index);
    saveIndex(index);
    return result === undefined ? index : result;
  });
}

function cardFile(base, sessionId) {
  return join(sessionCardsDir(base), `${sessionId.replace(/[^A-Za-z0-9._-]/g, '_')}.json`);
}

function removeCard(base, sessionId) {
  rmSync(cardFile(base, sessionId), { force: true });
}

function readPeaks() {
  const peaks = readJson(join(stateDir(), 'watcher-peaks.json'), null);
  return peaks && typeof peaks === 'object' ? peaks : {};
}

function birthOf(file) {
  const st = statSafe(file);
  if (!st) return 0;
  return Math.floor(st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs);
}

// A forked or resumed session starts with a copy of its parent's lines. They are counted in
// the parent's card, so the fork skips every entry an older related log already holds.
function ancestorUuids(transcript, trace, index) {
  const related = new Set(trace.lineage.derived_from);
  const ancestors = [];
  for (const [sessionId, entry] of Object.entries(index.sessions)) {
    if (sessionId === transcript.session_id || !entry.file) continue;
    const sameRoot = trace.lineage.first_uuid && entry.first_uuid === trace.lineage.first_uuid;
    if (!sameRoot && !related.has(sessionId)) continue;
    if ((entry.birth_ms || 0) >= transcript.birth_ms && !related.has(sessionId)) continue;
    const st = statSafe(entry.file);
    if (st && st.size <= MAX_ANCESTOR_BYTES) ancestors.push({ file: entry.file, birth: entry.birth_ms || 0 });
  }
  if (!ancestors.length) return null;
  ancestors.sort((a, b) => a.birth - b.birth);
  const uuids = new Set();
  for (const ancestor of ancestors.slice(0, MAX_ANCESTORS)) {
    try {
      for (const uuid of readEntryUuids(ancestor.file)) uuids.add(uuid);
    } catch { /* an unreadable ancestor only means no dedupe against it */ }
  }
  return uuids.size ? uuids : null;
}

function processTranscript(transcript, { index, settings, base, brain, peaks, recovered, subagentBudgetMs }) {
  const entry = {
    file: transcript.file, mtime_ms: transcript.mtime_ms, size: transcript.size,
    birth_ms: transcript.birth_ms, status: 'error', first_uuid: null, date: null,
  };
  try {
    let trace = readSessionTrace(transcript.file, { subagentBudgetMs });
    entry.first_uuid = trace.lineage.first_uuid;
    const skipUuids = ancestorUuids(transcript, trace, index);
    if (skipUuids) trace = readSessionTrace(transcript.file, { skipUuids, subagentBudgetMs });

    if (!isPathInScope(trace.cwd, settings)) {
      entry.status = 'out_of_scope';
      removeCard(base, transcript.session_id);
      return entry;
    }
    const card = buildCard(trace, {
      promptExcerpts: settings.prompt_excerpts, brainPath: brain, tildify, isHeavyCommand, recovered,
    });
    if (isEmptyCard(card)) {
      entry.status = 'empty';
      removeCard(base, transcript.session_id);
      return entry;
    }
    const peak = trace.cwd && card.time.date && peaks[trace.cwd] ? peaks[trace.cwd][card.time.date] : null;
    if (Number.isFinite(peak)) card.memory.peak_footprint_mb = Math.round(peak);
    writeJson(cardFile(base, transcript.session_id), card);
    entry.status = 'card';
    entry.date = card.time.date;
  } catch {
    entry.status = 'error';
  }
  return entry;
}

// A session whose last activity falls inside a pause stays unrecorded: that is what the
// person asked for, even though its log is still on disk when the plugin resumes.
function duringPause(mtimeMs, index) {
  if (index.paused_at && mtimeMs >= Date.parse(index.paused_at)) return true;
  return (index.pauses || []).some(p => mtimeMs >= Date.parse(p.from) && mtimeMs <= Date.parse(p.to));
}

function needsProcessing(transcript, index) {
  const known = index.sessions[transcript.session_id];
  if (index.purged_at && transcript.mtime_ms <= Date.parse(index.purged_at)) return false;
  if (duringPause(transcript.mtime_ms, index)) return false;
  return !known || known.mtime_ms !== transcript.mtime_ms || known.size !== transcript.size;
}

// Builds the card of every session log that changed since it was last read. This is both
// the normal path and the safety net: a session whose end hook never ran is picked up here.
export function catchUp({ settings, maxSessions = 300, budgetMs = 20000, first = null, projectsDir, now = Date.now } = {}) {
  const base = cardsDir();
  mkdirSync(sessionCardsDir(base), { recursive: true });
  const index = loadIndex();
  const pending = listTranscripts(projectsDir).filter(t => needsProcessing(t, index));
  pending.sort((a, b) => b.mtime_ms - a.mtime_ms);
  const batch = pending.slice(0, maxSessions).map(t => ({ ...t, birth_ms: birthOf(t.file) }));
  batch.sort((a, b) => a.birth_ms - b.birth_ms);
  if (first) {
    const at = batch.findIndex(t => t.file === first);
    if (at > 0) batch.unshift(...batch.splice(at, 1));
  }

  const started = now();
  const brain = brainPath();
  const peaks = readPeaks();
  const results = {};
  let cards = 0;
  for (const transcript of batch) {
    if (now() - started > budgetMs) break;
    const entry = processTranscript(transcript, {
      index, settings, base, brain, peaks, recovered: transcript.file !== first, subagentBudgetMs: 3000,
    });
    index.sessions[transcript.session_id] = entry;
    results[transcript.session_id] = entry;
    if (entry.status === 'card') cards++;
  }
  const processed = Object.keys(results).length;
  if (processed) updateIndex(fresh => Object.assign(fresh.sessions, results));
  return { processed, cards, remaining: pending.length - processed };
}

export function readCards({ since = null, until = null, base = cardsDir() } = {}) {
  let names;
  try {
    names = readdirSync(sessionCardsDir(base));
  } catch {
    return [];
  }
  const cards = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const card = readJson(join(sessionCardsDir(base), name), null);
    if (!card || card.schema !== 1 || !card.time || !card.time.date) continue;
    if (since && card.time.date < since) continue;
    if (until && card.time.date > until) continue;
    cards.push(card);
  }
  cards.sort((a, b) => String(a.time.start).localeCompare(String(b.time.start)));
  return cards;
}

export function localDate(ms = Date.now()) {
  const d = new Date(ms);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function daysAgo(days, now = Date.now()) {
  return localDate(now - days * 24 * 3600 * 1000);
}

export function applyRetention(settings, { base = cardsDir(), now = Date.now() } = {}) {
  if (!settings.retention_days) return 0;
  const limit = daysAgo(settings.retention_days, now);
  let removed = 0;
  for (const card of readCards({ until: limit, base })) {
    if (card.time.date < limit) {
      removeCard(base, card.session_id);
      removed++;
    }
  }
  return removed;
}

// After a purge the logs kept by the AI tool are still on disk: remembering when the purge
// happened keeps the next catch-up from rebuilding what the person just deleted.
export function purgeCards({ base = cardsDir(), now = Date.now() } = {}) {
  const removed = readCards({ base }).length;
  for (const name of ['sessions', 'reviews', 'exports']) rmSync(join(base, name), { recursive: true, force: true });
  for (const name of ['index.html', 'machine.json']) rmSync(join(base, name), { force: true });
  mkdirSync(sessionCardsDir(base), { recursive: true });
  updateIndex(index => {
    index.sessions = {};
    index.purged_at = new Date(now).toISOString();
    index.last_machine = null;
  });
  return removed;
}
