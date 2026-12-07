// The export is what a person may show or hand to someone else. It is built from the same
// aggregate as the page, minus anything that names a prompt, a file, a folder or a session.

import { join } from 'node:path';
import { aggregate } from './aggregate.mjs';
import { writeJson, writeText } from './fsx.mjs';
import { cardsDir } from './paths.mjs';

export const EXPORT_SCHEMA = 1;

const fr = n => new Intl.NumberFormat('fr-FR').format(Math.round(n));

const sum = (rows, key) => rows.reduce((total, row) => total + (row[key] || 0), 0);

// Connector tools carry the connector's name, which can be the name of a product or of a
// client: they are folded into one anonymous line.
function builtInTools(tools) {
  const kept = tools.filter(tool => !tool.name.startsWith('mcp__'));
  const connectors = tools.filter(tool => tool.name.startsWith('mcp__'));
  if (connectors.length) kept.push({ name: 'connecteurs MCP', calls: sum(connectors, 'calls'), errors: sum(connectors, 'errors') });
  return kept;
}

export function buildExport(cards, { since, until, now = Date.now() } = {}) {
  const summary = aggregate(cards, { since, until });
  return {
    schema: EXPORT_SCHEMA,
    kind: 'telemetry-brain-kit-export',
    generated_at: new Date(now).toISOString(),
    note: 'Résumé agrégé, sans texte de prompt, sans chemin de fichier, sans nom de projet, de connecteur ou de skill, sans identifiant de session.',
    window: summary.window,
    totals: summary.totals,
    by_day: summary.by_day,
    by_model: summary.by_model,
    tools: builtInTools(summary.tools),
    mcp: { servers: summary.mcp.length, calls: sum(summary.mcp, 'calls'), errors: sum(summary.mcp, 'errors') },
    skills: { distinct: summary.skills.launched.length, launches: sum(summary.skills.launched, 'count') },
    entrypoints: summary.entrypoints,
    permissions: summary.permissions,
    conversation: { ...summary.conversation, excerpts_kept: undefined },
    context: summary.context,
    brain: summary.brain,
    memory: summary.memory,
    projects_count: summary.by_project.length,
  };
}

export function exportMarkdown(data) {
  const t = data.totals;
  const lines = [
    "# Résumé d'usage",
    '',
    `Période : du ${data.window.since || '?'} au ${data.window.until || '?'}.`,
    '',
    data.note,
    '',
    '## En chiffres',
    '',
    `- Sessions : ${fr(t.sessions)}, sur ${fr(t.active_days)} jours actifs et ${fr(data.projects_count)} projets.`,
    `- Temps actif : ${fr(t.active_min)} min. Attente : ${fr(t.wait_min)} min.`,
    `- Prompts écrits : ${fr(t.human_prompts)}. Réponses de l'assistant : ${fr(t.responses)}. Interruptions : ${fr(t.interrupts)}.`,
    `- Outils : ${fr(t.tools)} appels, ${String(t.tool_error_rate_pct).replace('.', ',')} % d'erreurs.`,
    `- Tokens : ${fr(t.tokens.total_with_subagents)}, dont ${String(t.cache_share_pct).replace('.', ',')} % du contexte relu depuis le cache.`,
    `- Compactions : ${fr(t.compactions)}. Sous-agents lancés : ${fr(t.subagents_launched)}.`,
    '',
    '## Façon de discuter',
    '',
    `- Corrections : ${fr(data.conversation.corrections)}, soit ${String(data.conversation.corrections_per_100_prompts).replace('.', ',')} pour 100 prompts.`,
    `- Reformulations : ${fr(data.conversation.rephrasings)}. Validations : ${fr(data.conversation.validations)}.`,
    `- Premier prompt avec un critère de vérification : ${String(data.conversation.first_prompt_with_criterion_pct).replace('.', ',')} % des sessions.`,
    '',
    '## Modèles',
    '',
    ...data.by_model.map(m => `- ${m.model} : ${fr(m.total)} tokens, ${fr(m.responses)} réponses.`),
    '',
    '## Outils les plus appelés',
    '',
    ...data.tools.slice(0, 10).map(tool => `- ${tool.name} : ${fr(tool.calls)} appels, ${fr(tool.errors)} erreurs.`),
    '',
  ];
  return lines.join('\n');
}

export function writeExport(cards, options = {}) {
  const data = buildExport(cards, options);
  const stamp = new Date(options.now || Date.now()).toISOString().slice(0, 10);
  const base = join(options.base || cardsDir(), 'exports', `usage-export-${stamp}`);
  writeJson(`${base}.json`, data);
  writeText(`${base}.md`, exportMarkdown(data));
  return { json: `${base}.json`, markdown: `${base}.md`, data };
}
