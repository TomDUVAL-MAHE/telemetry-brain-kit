import { copyFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { readJson, statSafe, writeJson, writeText } from './fsx.mjs';
import { cardsDir, contractFile, kitDir, sessionCardsDir, stateDir } from './paths.mjs';
import { ensureSettingsFile } from './settings.mjs';

export const CONTRACT_VERSION = 1;

const CARDS_README = `# Télémétrie locale

Ce dossier est écrit par le plugin telemetry-brain-kit. Il ne quitte jamais ce poste.

- \`sessions/\` : une fiche par session de travail avec l'assistant (durées, prompts, outils, tokens).
- \`index.html\` : la page de lecture, à ouvrir dans un navigateur. Elle ne charge rien depuis Internet.
- \`machine.json\` : le relevé du poste (système, outils, mémoire).
- \`reviews/\` : les revues de la semaine.
- \`exports/\` : les résumés que vous avez demandé à exporter.

Pour mettre en pause, purger ou désinstaller : demandez à l'assistant « télémétrie », ou lisez le README du plugin.
`;

function copyMissingCards(fromBase, toBase) {
  const from = sessionCardsDir(fromBase);
  const to = sessionCardsDir(toBase);
  let names;
  try {
    names = readdirSync(from);
  } catch {
    return 0;
  }
  let copied = 0;
  for (const name of names) {
    if (!name.endsWith('.json') || statSafe(join(to, name))) continue;
    try {
      copyFileSync(join(from, name), join(to, name));
      copied++;
    } catch { /* an unreadable card is rebuilt from its log later */ }
  }
  return copied;
}

// Every entry point calls this, not only the session-start hook: a plugin installed in the
// middle of a session must still announce itself to the brain and have its folders ready.
export function bootstrap() {
  mkdirSync(kitDir(), { recursive: true });
  mkdirSync(stateDir(), { recursive: true });
  const settings = ensureSettingsFile();
  const cards = cardsDir();
  mkdirSync(sessionCardsDir(cards), { recursive: true });
  if (!statSafe(join(cards, 'README.md'))) writeText(join(cards, 'README.md'), CARDS_README);

  const previous = readJson(contractFile(), null);
  let migrated = 0;
  if (previous && typeof previous.cards_path === 'string' && previous.cards_path !== cards) {
    migrated = copyMissingCards(previous.cards_path, cards);
  }
  const contract = { version: CONTRACT_VERSION, enabled: settings.enabled, cards_path: cards };
  if (!previous || previous.version !== contract.version || previous.enabled !== contract.enabled || previous.cards_path !== contract.cards_path) {
    writeJson(contractFile(), contract);
  }
  return { settings, cards, migrated };
}
