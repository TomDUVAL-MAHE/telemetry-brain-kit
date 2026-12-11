// Recurring corrections, the "instincts" (schema in docs/instincts-schema.md). The file is a
// fold of the correction references held by the cards, plus the decisions the person already
// made: rebuilding it from the same cards always gives the same file. No model, no network,
// and no prompt text unless the person keeps short excerpts.

import { createHash } from 'node:crypto';
import { isComparable, similarity } from './conversation.mjs';
import { readJson, statSafe, withLock, writeJson } from './fsx.mjs';
import { cardsDir, instinctsFile } from './paths.mjs';
import { withoutAccountName } from './project.mjs';
import { redact } from './redact.mjs';
import { readCards } from './store.mjs';

export const INSTINCTS_SCHEMA = 1;
export const PROMOTION = Object.freeze({ min_occurrences: 3, min_sessions: 2 });
// After the person rejects an instinct, its family stays quiet for a while, then needs a
// stronger signal to be proposed again.
export const AFTER_REJECTION = Object.freeze({ quiet_days: 30, factor: 2 });

const GENERATOR = 'telemetry-brain-kit';
const SUBJECT_SIMILARITY = 0.5;
const OPEN = new Set(['candidate', 'proposed']);
const CLOSED = new Set(['accepted', 'rejected']);
const STATUS_ORDER = ['proposed', 'candidate', 'accepted', 'rejected'];
const DAY_MS = 24 * 3600 * 1000;

const refKey = ref => `${ref.session_id}|${ref.at}`;
const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function cardRefs(cards, excerptsKept) {
  const refs = [];
  const seen = new Set();
  for (const card of cards) {
    for (const r of card.conversation.correction_refs || []) {
      if (!r || typeof r.family !== 'string') continue;
      const ref = {
        session_id: card.session_id,
        at: typeof r.at === 'string' ? r.at : null,
        project: withoutAccountName((card.project && (card.project.repo || card.project.label)) || null),
        repo: withoutAccountName((card.project && card.project.repo) || null),
        family: r.family,
        text: excerptsKept && typeof r.text === 'string' && r.text ? r.text : null,
      };
      if (seen.has(refKey(ref))) continue;
      seen.add(refKey(ref));
      refs.push(ref);
    }
  }
  return refs.sort((a, b) => String(a.at).localeCompare(String(b.at)) || a.session_id.localeCompare(b.session_id));
}

export function confidenceOf({ occurrences, sessions, lastSeen }, now = Date.now()) {
  const occ = Math.min(occurrences, 10) / 10;
  const ses = Math.min(sessions, 5) / 5;
  const age = lastSeen ? (now - Date.parse(lastSeen)) / DAY_MS : Infinity;
  const rec = Number.isFinite(age) ? Math.max(0, Math.min(1, (60 - age) / 53)) : 0;
  return Math.round(100 * (0.3 + 0.6 * (0.4 * occ + 0.4 * ses + 0.2 * rec))) / 100;
}

function newId(family, first, taken) {
  for (let n = 0; ; n++) {
    const id = 'ins-' + createHash('sha256').update(`${family}|${first.session_id}|${first.at}|${n || ''}`).digest('hex').slice(0, 12);
    if (!taken.has(id)) return id;
  }
}

// `rejectedAt` is the latest rejection in the family of an open instinct, if any.
function describe({ id, status, rule, family, refs, sample, decided_at }, now, rejectedAt = null) {
  const dated = refs.map(r => r.at).filter(Boolean).sort();
  const projects = [...new Set(refs.map(r => r.project).filter(Boolean))].sort();
  // Only git repositories make an instinct global: folders outside git do not count.
  const repos = new Set(refs.map(r => r.repo).filter(Boolean));
  const occurrences = refs.length;
  const sessions = new Set(refs.map(r => r.session_id)).size;
  const lastSeen = dated.length ? dated[dated.length - 1] : null;
  const sinceRejection = rejectedAt === null ? Infinity : (now - rejectedAt) / DAY_MS;
  const factor = rejectedAt === null ? 1 : AFTER_REJECTION.factor;
  const promoted = sinceRejection >= AFTER_REJECTION.quiet_days
    && occurrences >= factor * PROMOTION.min_occurrences && sessions >= factor * PROMOTION.min_sessions;
  return {
    id,
    status: OPEN.has(status) ? (promoted ? 'proposed' : 'candidate') : status,
    rule: status === 'accepted' && typeof rule === 'string' ? redact(rule) : null,
    family,
    occurrences,
    sessions,
    refs: refs.map(r => ({ session_id: r.session_id, at: r.at, project: r.project, repo: r.repo })),
    first_seen: dated.length ? dated[0] : null,
    last_seen: lastSeen,
    confidence: confidenceOf({ occurrences, sessions, lastSeen }, now),
    scope: repos.size >= 2 ? 'global' : 'project',
    project: projects.length === 1 ? projects[0] : null,
    projects,
    sample: typeof sample === 'string' && sample ? redact(sample) : null,
    decided_at: CLOSED.has(status) ? decided_at || null : null,
  };
}

function sortInstincts(list) {
  return list.sort((a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) || b.confidence - a.confidence || a.id.localeCompare(b.id));
}

// Decided instincts keep the corrections they were decided on, even once the cards that held
// them are gone: only a purge removes a decision. Every other correction is grouped by
// family, and with excerpts kept, by a similar wording within the family.
export function buildInstincts(cards, previous = null, { excerptsKept = false, now = Date.now() } = {}) {
  const before = isPlainObject(previous) && Array.isArray(previous.instincts) ? previous.instincts.filter(i => isPlainObject(i) && typeof i.id === 'string') : [];
  const refs = cardRefs(cards, excerptsKept);
  const taken = new Set();

  const closed = before.filter(i => CLOSED.has(i.status) && typeof i.family === 'string');
  const claimedBy = new Map();
  for (const instinct of closed) {
    for (const r of Array.isArray(instinct.refs) ? instinct.refs : []) {
      if (r && !claimedBy.has(refKey(r))) claimedBy.set(refKey(r), instinct.id);
    }
  }
  const closedRefs = new Map(closed.map(i => [i.id, []]));
  const clusters = [];
  for (const ref of refs) {
    const owner = claimedBy.get(refKey(ref));
    if (owner) {
      closedRefs.get(owner).push(ref);
      continue;
    }
    const comparable = ref.text !== null && isComparable(ref.text);
    let cluster = comparable
      ? clusters.find(c => c.family === ref.family && c.sample !== null && similarity(c.sample, ref.text) >= SUBJECT_SIMILARITY)
      : clusters.find(c => c.family === ref.family && c.sample === null);
    if (!cluster) {
      cluster = { family: ref.family, sample: comparable ? ref.text : null, refs: [] };
      clusters.push(cluster);
    }
    cluster.refs.push(ref);
  }

  const instincts = [];
  const lastRejection = new Map();
  for (const instinct of closed) {
    if (taken.has(instinct.id)) continue;
    const onCards = new Map(closedRefs.get(instinct.id).map(r => [refKey(r), r]));
    const stored = (Array.isArray(instinct.refs) ? instinct.refs : [])
      .filter(r => isPlainObject(r) && typeof r.session_id === 'string')
      .map(r => onCards.get(refKey(r)) || { session_id: r.session_id, at: typeof r.at === 'string' ? r.at : null, project: typeof r.project === 'string' ? withoutAccountName(r.project) : null, repo: typeof r.repo === 'string' ? withoutAccountName(r.repo) : null });
    const kept = [...new Map([...stored, ...onCards.values()].map(r => [refKey(r), r])).values()]
      .sort((a, b) => String(a.at).localeCompare(String(b.at)) || a.session_id.localeCompare(b.session_id));
    // A decision outlives its references: an accepted rule never disappears.
    taken.add(instinct.id);
    instincts.push(describe({ ...instinct, refs: kept, sample: excerptsKept ? instinct.sample : null }, now));
    const decided = Date.parse(instinct.decided_at || '');
    if (instinct.status === 'rejected' && Number.isFinite(decided) && !(lastRejection.get(instinct.family) >= decided)) lastRejection.set(instinct.family, decided);
  }

  // An open group keeps the id of the earlier open instinct it shares the most corrections with.
  const earlierOpen = before.filter(i => OPEN.has(i.status)).map(i => ({ id: i.id, family: i.family, keys: new Set((Array.isArray(i.refs) ? i.refs : []).filter(Boolean).map(refKey)) }));
  for (const cluster of clusters) {
    let best = null;
    let bestShared = 0;
    for (const candidate of earlierOpen) {
      if (candidate.family !== cluster.family || taken.has(candidate.id)) continue;
      const shared = cluster.refs.filter(r => candidate.keys.has(refKey(r))).length;
      if (shared > bestShared) {
        best = candidate;
        bestShared = shared;
      }
    }
    const id = best ? best.id : newId(cluster.family, cluster.refs[0], taken);
    taken.add(id);
    instincts.push(describe({ id, status: 'candidate', rule: null, family: cluster.family, refs: cluster.refs, sample: cluster.sample, decided_at: null }, now, lastRejection.get(cluster.family) ?? null));
  }

  return {
    schema: INSTINCTS_SCHEMA,
    generator: GENERATOR,
    updated_at: new Date(now).toISOString(),
    excerpts_kept: Boolean(excerptsKept),
    promotion: { ...PROMOTION, after_rejection: { ...AFTER_REJECTION } },
    instincts: sortInstincts(instincts),
  };
}

// A decision without its id or its family could not be carried over: such a file counts as
// unreadable, so it is never rewritten without it.
const keepable = i => !isPlainObject(i) || !CLOSED.has(i.status) || (typeof i.id === 'string' && typeof i.family === 'string');

export function readInstincts(base = cardsDir()) {
  const saved = readJson(instinctsFile(base), null);
  return isPlainObject(saved) && saved.schema === INSTINCTS_SCHEMA && Array.isArray(saved.instincts) && saved.instincts.every(keepable) ? saved : null;
}

// A file on disk that cannot be read as schema 1, broken or written by a later version, is
// never rewritten: it may hold accepted rules. `doctor` says so.
export function instinctsUnreadable(base = cardsDir()) {
  return Boolean(statSafe(instinctsFile(base))) && !readInstincts(base);
}

// Called after the cards are written, kept and masked: at the end of a session and at every
// catch-up. Nothing is written while no correction has been seen, nor when nothing changed,
// nor over a file that cannot be read.
export function updateInstincts(settings, { base = cardsDir(), now = Date.now() } = {}) {
  const file = instinctsFile(base);
  return withLock(file, () => {
    if (instinctsUnreadable(base)) return null;
    const previous = readInstincts(base);
    const next = buildInstincts(readCards({ base }), previous, { excerptsKept: settings.prompt_excerpts !== 'none', now });
    const unchanged = previous
      ? previous.excerpts_kept === next.excerpts_kept && JSON.stringify(previous.instincts) === JSON.stringify(next.instincts)
      : !next.instincts.length;
    if (!unchanged) writeJson(file, next);
    return next;
  });
}

// Turning excerpts off empties the samples at once, before the next rebuild.
export function scrubInstinctText({ base = cardsDir() } = {}) {
  const file = instinctsFile(base);
  if (!statSafe(file)) return 0;
  return withLock(file, () => {
    const saved = readInstincts(base);
    if (!saved) return 0;
    const scrubbed = saved.instincts.filter(i => i.sample !== null).length;
    if (!scrubbed && !saved.excerpts_kept) return 0;
    writeJson(file, { ...saved, excerpts_kept: false, instincts: saved.instincts.map(i => ({ ...i, sample: null })) });
    return scrubbed;
  });
}

// The person's decision on an open instinct. Returns the instinct, or `{ error }`:
// `unknown` for an id not in the file, `decided` for an instinct already accepted or rejected.
export function decideInstinct(id, { accept, rule = null }, { base = cardsDir(), now = Date.now() } = {}) {
  const file = instinctsFile(base);
  return withLock(file, () => {
    const saved = readInstincts(base);
    const instinct = saved && saved.instincts.find(i => i.id === id);
    if (!instinct) return { error: 'unknown' };
    if (!OPEN.has(instinct.status)) return { error: 'decided', instinct };
    instinct.status = accept ? 'accepted' : 'rejected';
    instinct.rule = accept ? redact(String(rule)) : null;
    instinct.decided_at = new Date(now).toISOString();
    writeJson(file, { ...saved, updated_at: instinct.decided_at, instincts: sortInstincts(saved.instincts) });
    return { instinct };
  });
}
