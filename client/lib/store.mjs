import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { isHeavyCommand } from '../guard/classify.mjs';
import { listTranscripts, peekSessionCwd, peekSessionStart, readEntryUuids, readSessionTrace } from '../sources/claude-code.mjs';
import { buildCard, isEmptyCard } from './card.mjs';
import { readConsent } from './consent.mjs';
import { readJson, statSafe, withLock, writeJson } from './fsx.mjs';
import { brainPath, cardsDir, sessionCardsDir, settingsFile, stateDir, tildify } from './paths.mjs';
import { folderLabel, repoLabel } from './project.mjs';
import { redact } from './redact.mjs';
import { isPathInScope } from './settings.mjs';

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
    if (st && st.size <= MAX_ANCESTOR_BYTES) ancestors.push({ id: sessionId, file: entry.file, birth: entry.birth_ms || 0 });
  }
  if (!ancestors.length) return null;
  ancestors.sort((a, b) => a.birth - b.birth);
  const uuids = new Set();
  const used = [];
  for (const ancestor of ancestors.slice(0, MAX_ANCESTORS)) {
    try {
      for (const uuid of readEntryUuids(ancestor.file)) uuids.add(uuid);
      used.push(ancestor.id);
    } catch { /* an unreadable ancestor only means no dedupe against it */ }
  }
  return uuids.size ? { uuids, used } : null;
}

function consentSince() {
  const since = Date.parse(readConsent().since || '');
  return Number.isFinite(since) ? since : null;
}

// A session that began before the person agreed is never read, even if it goes on after:
// its creation date, or else the time of its first line, is all that is looked at. Its
// entry keeps no file path, so no later session reads it as an ancestor either.
function startedBeforeConsent(transcript, since) {
  if (since === null) return false;
  if (transcript.birth_ms && transcript.birth_ms < since) return true;
  // A log with no dated line at its head shows no start; any dated event before the
  // agreement is still dropped by the pause that covers that time.
  const start = peekSessionStart(transcript.file);
  return start !== null && start < since;
}

function processTranscript(transcript, { index, settings, base, brain, peaks, recovered, subagentBudgetMs, since }) {
  const entry = {
    file: transcript.file, mtime_ms: transcript.mtime_ms, size: transcript.size,
    birth_ms: transcript.birth_ms, status: 'error', first_uuid: null, date: null, ancestors: [],
  };
  try {
    if (startedBeforeConsent(transcript, since)) return { ...entry, file: null, status: 'before_consent' };
    if (!isPathInScope(peekSessionCwd(transcript.file), settings)) {
      entry.status = 'out_of_scope';
      removeCard(base, transcript.session_id);
      return entry;
    }
    let trace = readSessionTrace(transcript.file, { subagentBudgetMs });
    entry.first_uuid = trace.lineage.first_uuid;
    const ancestry = ancestorUuids(transcript, trace, index);
    if (ancestry) {
      trace = readSessionTrace(transcript.file, { skipUuids: ancestry.uuids, subagentBudgetMs });
      entry.ancestors = ancestry.used;
    }
    trace = withoutPausedEvents(trace, pauseIntervals(index, since));
    const card = buildCard(trace, {
      promptExcerpts: settings.prompt_excerpts, brainPath: brain, tildify, isHeavyCommand, recovered, repo: repoLabel(trace.cwd), folderLabel,
    });
    if (isEmptyCard(card)) {
      entry.status = 'empty';
      removeCard(base, transcript.session_id);
      return entry;
    }
    const perDay = trace.cwd ? peaks[tildify(trace.cwd)] || peaks[trace.cwd] : null;
    const peak = perDay && card.time.date ? perDay[card.time.date] : null;
    if (Number.isFinite(peak)) card.memory.peak_footprint_mb = Math.round(peak);
    writeJson(cardFile(base, transcript.session_id), card);
    entry.status = 'card';
    entry.date = card.time.date;
  } catch {
    entry.status = 'error';
  }
  return entry;
}

// A pause can start without any command: the person edits the settings file, or breaks it.
// Every entry point therefore compares the settings with the index and records the pause
// itself, dated from the moment the file was last written.
export function syncPauseState(settings, { now = Date.now() } = {}) {
  const pausedInIndex = Boolean(loadIndex().paused_at);
  if (pausedInIndex === !settings.enabled) return;
  const st = statSafe(settingsFile());
  const edited = st ? Math.min(now, Math.floor(st.mtimeMs)) : now;
  updateIndex(index => {
    if (!settings.enabled && !index.paused_at) index.paused_at = new Date(edited).toISOString();
    else if (settings.enabled && index.paused_at) {
      const from = Date.parse(index.paused_at);
      index.pauses = [...(index.pauses || []), { from: index.paused_at, to: new Date(edited > from ? edited : now).toISOString() }].slice(-200);
      index.paused_at = null;
    }
  });
}

function pauseIntervals(index, since = null) {
  const intervals = (index.pauses || []).map(p => [Date.parse(p.from), Date.parse(p.to)]);
  if (index.paused_at) intervals.push([Date.parse(index.paused_at), Infinity]);
  // Nothing from before the agreement, not even lines a later session copied from an older one.
  if (since !== null) intervals.push([0, since - 1]);
  // A purge works like a pause that covers everything before it: a session that goes on
  // after the purge keeps only what happened since.
  if (index.purged_at) intervals.push([0, Date.parse(index.purged_at)]);
  return intervals.filter(([from, to]) => Number.isFinite(from) && !Number.isNaN(to));
}

// What happened during a pause stays unrecorded, even inside a session that started before
// the pause or went on after it: its events are dropped before the card is built.
function withoutPausedEvents(trace, intervals) {
  if (!intervals.length) return trace;
  const paused = t => t !== null && t !== undefined && intervals.some(([from, to]) => t >= from && t <= to);
  const events = trace.events.filter(event => !paused(event.t));
  if (events.length === trace.events.length) return trace;
  const subagents = { ...trace.subagents, transcripts: 0, scanned: 0, responses: 0, tools_total: 0, tool_errors: 0, by_type: {}, tokens: { input: 0, output: 0, cache_read: 0, cache_creation: 0 } };
  return { ...trace, events, subagents };
}

function needsProcessing(transcript, index, since = null) {
  const known = index.sessions[transcript.session_id];
  if (index.purged_at && transcript.mtime_ms <= Date.parse(index.purged_at)) return false;
  // A log last written before the agreement is not even opened.
  if (since !== null && transcript.mtime_ms < since) return false;
  return !known || known.mtime_ms !== transcript.mtime_ms || known.size !== transcript.size;
}

// Sessions are read most recent first, so a parent can come after its fork. When that
// happens the fork is read again: it can now skip the lines it copied from the parent.
function forksToReread(parentId, parent, index) {
  if (!parent.first_uuid) return [];
  return Object.entries(index.sessions)
    .filter(([id, entry]) => id !== parentId && entry.status === 'card' && entry.first_uuid === parent.first_uuid
      && (entry.birth_ms || 0) > (parent.birth_ms || 0) && !(entry.ancestors || []).includes(parentId))
    .map(([id, entry]) => ({ session_id: id, file: entry.file, mtime_ms: entry.mtime_ms, size: entry.size, birth_ms: entry.birth_ms }));
}

export function processSession(file, { settings, recovered = false, subagentBudgetMs = 1500 } = {}) {
  const st = statSafe(file);
  if (!st) return null;
  const base = cardsDir();
  mkdirSync(sessionCardsDir(base), { recursive: true });
  const index = loadIndex();
  const transcript = {
    session_id: file.replace(/\\/g, '/').split('/').pop().replace(/\.jsonl$/, ''),
    file, mtime_ms: Math.floor(st.mtimeMs), size: st.size, birth_ms: birthOf(file),
  };
  const since = consentSince();
  if (!needsProcessing(transcript, index, since)) return index.sessions[transcript.session_id] || null;
  const entry = processTranscript(transcript, { index, settings, base, brain: brainPath(), peaks: readPeaks(), recovered, subagentBudgetMs, since });
  updateIndex(fresh => {
    fresh.sessions[transcript.session_id] = entry;
  });
  return entry;
}

// Builds the card of every session log that changed since it was last read. This is both
// the normal path and the safety net: a session whose end hook never ran is picked up here.
export function catchUp({ settings, maxSessions = 400, budgetMs = 20000, first = null, projectsDir, now = Date.now } = {}) {
  const base = cardsDir();
  mkdirSync(sessionCardsDir(base), { recursive: true });
  const index = loadIndex();
  const since = consentSince();
  const listed = listTranscripts(projectsDir);
  const present = new Set(listed.map(t => t.session_id));
  const pending = listed.filter(t => needsProcessing(t, index, since));
  pending.sort((a, b) => b.mtime_ms - a.mtime_ms);
  const queue = pending.slice(0, maxSessions).map(t => ({ ...t, birth_ms: birthOf(t.file) }));
  if (first) {
    const at = queue.findIndex(t => t.file === first);
    if (at > 0) queue.unshift(...queue.splice(at, 1));
  }

  const started = now();
  const brain = brainPath();
  const peaks = readPeaks();
  const results = {};
  const reread = new Set();
  let cards = 0;
  let fromPending = 0;
  while (queue.length && now() - started <= budgetMs) {
    const transcript = queue.shift();
    const entry = processTranscript(transcript, {
      index, settings, base, brain, peaks, recovered: transcript.file !== first, subagentBudgetMs: 1500, since,
    });
    if (!reread.has(transcript.session_id)) fromPending++;
    if (entry.status === 'card' && results[transcript.session_id]?.status !== 'card') cards++;
    index.sessions[transcript.session_id] = entry;
    results[transcript.session_id] = entry;
    if (entry.status === 'card') {
      for (const fork of forksToReread(transcript.session_id, entry, index)) {
        if (reread.has(fork.session_id)) continue;
        reread.add(fork.session_id);
        queue.push(fork);
      }
    }
  }
  const processed = Object.keys(results).length;
  const gone = listed.length ? Object.keys(index.sessions).filter(id => !present.has(id)) : [];
  if (processed || gone.length) {
    updateIndex(fresh => {
      Object.assign(fresh.sessions, results);
      for (const id of gone) delete fresh.sessions[id];
    });
  }
  return { processed, cards, remaining: Math.max(0, pending.length - fromPending) };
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

// Returns the number of cards that held prompt text, not of the cards only marked.
export function scrubPromptText({ base = cardsDir() } = {}) {
  let scrubbed = 0;
  for (const card of readCards({ base })) {
    const refs = card.conversation.correction_refs || [];
    const held = Boolean(card.conversation.subject || card.conversation.excerpts.length || refs.some(r => r.text));
    if (!held && card.conversation.excerpts_kept === false) continue;
    card.conversation.subject = null;
    card.conversation.excerpts = [];
    card.conversation.excerpts_kept = false;
    if (refs.length) card.conversation.correction_refs = refs.map(r => ({ ...r, text: null }));
    writeJson(cardFile(base, card.session_id), card);
    if (held) scrubbed++;
  }
  return scrubbed;
}

// Cards written before masking existed, or before a new pattern was added, are masked in
// place: the page copies their text again at every refresh.
export function redactStoredText({ base = cardsDir() } = {}) {
  let changed = 0;
  for (const card of readCards({ base })) {
    const subject = redact(card.conversation.subject);
    const excerpts = card.conversation.excerpts.map(e => ({ ...e, text: redact(e.text) }));
    const before = card.conversation.correction_refs || [];
    const refs = before.map(r => ({ ...r, text: redact(r.text) }));
    if (subject === card.conversation.subject && excerpts.every((e, i) => e.text === card.conversation.excerpts[i].text)
      && refs.every((r, i) => r.text === before[i].text)) continue;
    card.conversation.subject = subject;
    card.conversation.excerpts = excerpts;
    if (refs.length) card.conversation.correction_refs = refs;
    writeJson(cardFile(base, card.session_id), card);
    changed++;
  }
  return changed;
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
  for (const name of ['index.html', 'machine.json', 'instincts.json']) rmSync(join(base, name), { force: true });
  mkdirSync(sessionCardsDir(base), { recursive: true });
  updateIndex(index => {
    index.sessions = {};
    index.purged_at = new Date(now).toISOString();
    index.last_machine = null;
  });
  return removed;
}
