// One-time changes for an install made by an older version. Version 0.1 kept short prompt
// excerpts by default and masked nothing: at the first run of this version, short excerpts go
// back to none, the excerpts already in the cards are erased, and the rest of the text on disk
// is masked. It runs even without consent, since it
// only reduces what is kept and never reads a session log.

import { readFileSync, readdirSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { readJson, statSafe, writeJson, writeText } from './fsx.mjs';
import { cardsDir, migrationsFile, reportFile, settingsFile } from './paths.mjs';
import { writeReport } from '../../report/render.mjs';
import { redact } from './redact.mjs';
import { redactStoredText, scrubPromptText } from './store.mjs';

const STEP = 'v0.2';

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function readMigrations() {
  const saved = readJson(migrationsFile(), null);
  return isPlainObject(saved) ? saved : { version: 1 };
}

function maskReviews(base) {
  const dir = join(base, 'reviews');
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  let masked = 0;
  for (const name of names) {
    if (!name.endsWith('.md')) continue;
    const file = join(dir, name);
    try {
      const text = readFileSync(file, 'utf8');
      const clean = redact(text);
      if (clean === text) continue;
      writeText(file, clean);
      masked++;
    } catch { /* an unreadable review is left as it is */ }
  }
  return masked;
}

// The settings are rewritten with their former date: an older edit, such as a pause made by
// hand, keeps the date it was made. Only the one key changes: the others, even unknown ones,
// stay as the person wrote them.
function resetExcerpts(raw) {
  const before = statSafe(settingsFile());
  writeJson(settingsFile(), { ...raw, prompt_excerpts: 'none' });
  if (before) utimesSync(settingsFile(), before.atime, before.mtime);
}

// Nothing to do on a machine with no settings file, and a settings file that cannot be read
// is never rewritten: the step is tried again once it is repaired. The marker is written
// last, so a step cut short runs again in full.
export function migrate({ now = Date.now() } = {}) {
  if (!statSafe(settingsFile())) return null;
  const done = readMigrations();
  if (done[STEP] && !done[STEP].pending) return null;
  const raw = readJson(settingsFile(), undefined);
  if (!isPlainObject(raw)) return null;
  // The reset is noted before it is made: a run cut short still lets the consent line say it.
  const excerptsReset = raw.prompt_excerpts === 'short' || Boolean(done[STEP]?.excerpts_reset);
  if (raw.prompt_excerpts === 'short') {
    writeJson(migrationsFile(), { ...done, [STEP]: { pending: true, excerpts_reset: true } });
    resetExcerpts(raw);
  }
  const base = cardsDir();
  // Excerpts turned off are erased from the cards, as a later choice of none would do.
  const cleared = excerptsReset ? scrubPromptText({ base }) : 0;
  const cards = redactStoredText({ base });
  const reviews = maskReviews(base);
  const page = Boolean(statSafe(reportFile(base)));
  if (page) writeReport();
  const step = { at: new Date(now).toISOString(), excerpts_reset: excerptsReset, cards_cleared: cleared, cards_masked: cards, reviews_masked: reviews, page_rewritten: page };
  writeJson(migrationsFile(), { ...done, [STEP]: step });
  return step;
}

// Said in the line that asks for consent, so the person learns that their former choice
// changed. Erasing and masking are said only when they happened.
export function resetNotice() {
  const step = readMigrations()[STEP];
  if (!step?.excerpts_reset) return '';
  const erased = step.cards_cleared > 0;
  const masked = step.cards_masked > 0 || step.reviews_masked > 0;
  const done = erased && masked ? ', les extraits déjà gardés ont été effacés et le reste du texte gardé masqué'
    : erased ? ', et les extraits déjà gardés ont été effacés'
      : masked ? ', et le texte déjà gardé a été masqué' : '';
  return ` Vos réglages gardaient de courts extraits de prompts : ils sont repassés à aucun extrait${done}.`;
}
