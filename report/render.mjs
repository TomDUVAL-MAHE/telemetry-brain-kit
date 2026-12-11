// Generates the local reading page: one self-contained HTML file next to the cards, with
// its data inlined. No server, no remote resource, and a policy tag that forbids both.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { aggregate, sessionRows } from '../client/lib/aggregate.mjs';
import { readJson, writeText } from '../client/lib/fsx.mjs';
import { readInstincts } from '../client/lib/instincts.mjs';
import { loadPrices } from '../client/lib/prices.mjs';
import { cardsDir, machineFile, reportFile, settingsFile, tildify } from '../client/lib/paths.mjs';
import { loadSettings } from '../client/lib/settings.mjs';
import { daysAgo, loadIndex, localDate, readCards } from '../client/lib/store.mjs';

const TEMPLATE = join(dirname(fileURLToPath(import.meta.url)), 'template.html');
const PLACEHOLDER = '/*__REPORT_DATA__*/';
const WINDOWS = { 7: 7, 30: 30, 90: 90, all: null };

function costliestCorrections(cards) {
  return cards
    .flatMap(card => card.conversation.excerpts
      .filter(e => e.kind === 'correction')
      .map(e => ({ date: card.time.date, project: card.project.label, text: e.text, responses_after: e.responses_after })))
    .sort((a, b) => b.responses_after - a.responses_after)
    .slice(0, 8);
}

// Counters only: the page shows a correction's wording only when short excerpts are kept.
function recurringCorrections(excerptsKept) {
  const instincts = (readInstincts() || { instincts: [] }).instincts;
  const counts = { proposed: 0, candidate: 0, accepted: 0, rejected: 0 };
  for (const instinct of instincts) if (Object.hasOwn(counts, instinct.status)) counts[instinct.status]++;
  return {
    total: instincts.length,
    counts,
    open: instincts.filter(i => i.status === 'proposed' || i.status === 'candidate').slice(0, 8).map(i => ({
      family: i.family, status: i.status, occurrences: i.occurrences, sessions: i.sessions,
      projects: i.projects.length, confidence: i.confidence, sample: excerptsKept ? i.sample : null,
    })),
  };
}

export function buildReportData({ now = Date.now() } = {}) {
  const all = readCards();
  const until = localDate(now);
  const windows = {};
  // The page names no remote address, not even the one the prices were read from.
  const prices = { ...loadPrices(), source: null };
  for (const [name, days] of Object.entries(WINDOWS)) {
    const since = days ? daysAgo(days - 1, now) : null;
    const cards = since ? all.filter(card => card.time.date >= since && card.time.date <= until) : all;
    windows[name] = {
      summary: aggregate(cards, since ? { since, until, prices } : { prices }),
      sessions: sessionRows(cards, 60, prices),
      excerpts: costliestCorrections(cards),
    };
  }
  const settings = loadSettings();
  return {
    generated_at: new Date(now).toISOString(),
    windows,
    machine: readJson(machineFile(), null),
    settings: { prompt_excerpts: settings.prompt_excerpts, retention_days: settings.retention_days },
    instincts: recurringCorrections(settings.prompt_excerpts !== 'none'),
    cards_folder: tildify(cardsDir()),
    settings_file: tildify(settingsFile()),
    last_review: loadIndex().last_review,
  };
}

// The data sits inside a script tag: "<" is escaped so no card text can close the tag or
// open another one.
export function renderReport(data) {
  const payload = JSON.stringify(data).replace(/</g, '\\u003c');
  return readFileSync(TEMPLATE, 'utf8').replace(PLACEHOLDER, () => payload);
}

export function writeReport(options = {}) {
  const file = reportFile();
  writeText(file, renderReport(buildReportData(options)));
  return file;
}
