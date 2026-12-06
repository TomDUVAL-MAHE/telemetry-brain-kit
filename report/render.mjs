// Generates the local reading page: one self-contained HTML file next to the cards, with
// its data inlined. No server, no remote resource, and a policy tag that forbids both.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { aggregate, sessionRows } from '../client/lib/aggregate.mjs';
import { readJson, writeText } from '../client/lib/fsx.mjs';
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

export function buildReportData({ now = Date.now() } = {}) {
  const all = readCards();
  const until = localDate(now);
  const windows = {};
  for (const [name, days] of Object.entries(WINDOWS)) {
    const since = days ? daysAgo(days - 1, now) : null;
    const cards = since ? all.filter(card => card.time.date >= since && card.time.date <= until) : all;
    windows[name] = {
      summary: aggregate(cards, since ? { since, until } : {}),
      sessions: sessionRows(cards, 60),
      excerpts: costliestCorrections(cards),
    };
  }
  const settings = loadSettings();
  return {
    generated_at: new Date(now).toISOString(),
    windows,
    machine: readJson(machineFile(), null),
    settings: { prompt_excerpts: settings.prompt_excerpts, retention_days: settings.retention_days },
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
