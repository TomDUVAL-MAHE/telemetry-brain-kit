// Deterministic material for the weekly review. It only gathers evidence; the wording of
// each suggestion, and the decision to apply it, stay with the assistant and the person.

import { forEachLine, statSafe } from './fsx.mjs';
import { similarity } from './conversation.mjs';

export const LARGE_CONTEXT_TOKENS = 150000;
const REPEATED_TASK_SESSIONS = 3;
const REPEATED_TASK_SIMILARITY = 0.5;
const UNUSED_SKILL_WINDOW_DAYS = 30;
// An MCP server is flagged when at least this share of its calls failed over the week, with
// enough calls and errors for the share to mean something.
export const MCP_FAILING = Object.freeze({ min_calls: 10, min_errors: 3, error_rate_pct: 20 });

const shortSkillName = name => String(name).split(':').pop();

function repeatedTasks(cards) {
  const subjects = cards
    .filter(card => card.conversation.subject && card.prompts.human > 0)
    .map(card => ({ text: card.conversation.subject, date: card.time.date }));
  const groups = [];
  for (const subject of subjects) {
    const group = groups.find(g => similarity(g.sample, subject.text) >= REPEATED_TASK_SIMILARITY);
    if (group) {
      group.count++;
      group.dates.add(subject.date);
    } else groups.push({ sample: subject.text, count: 1, dates: new Set([subject.date]) });
  }
  return groups
    .filter(g => g.count >= REPEATED_TASK_SESSIONS)
    .sort((a, b) => b.count - a.count)
    .slice(0, 5)
    .map(g => ({ sample: g.sample, sessions: g.count, days: g.dates.size }));
}

export function readGuardLog(file, sinceMs) {
  const counts = {};
  if (!statSafe(file)) return [];
  forEachLine(file, line => {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      return;
    }
    if (!entry || Date.parse(entry.when) < sinceMs) return;
    const key = `${entry.rule}|${entry.program || entry.script || 'unknown'}`;
    counts[key] = (counts[key] || 0) + 1;
  });
  return Object.entries(counts)
    .map(([key, count]) => ({ rule: key.split('|')[0], program: key.split('|')[1], count }))
    .sort((a, b) => b.count - a.count);
}

export function buildReview({ weekCards, monthCards = weekCards, installedSkills = [], guardRefusals = [], window }) {
  const findings = [];
  const humanPrompts = weekCards.reduce((sum, card) => sum + card.prompts.human, 0);

  const corrections = weekCards.reduce((sum, card) => sum + card.conversation.corrections, 0);
  if (corrections >= 3) {
    const excerpts = weekCards.flatMap(card => card.conversation.excerpts.filter(e => e.kind === 'correction').map(e => ({ ...e, date: card.time.date, project: card.project.label })));
    excerpts.sort((a, b) => b.responses_after - a.responses_after);
    findings.push({
      kind: 'rule_to_write',
      evidence: {
        corrections,
        sessions: weekCards.filter(card => card.conversation.corrections > 0).length,
        per_100_prompts: humanPrompts ? Math.round((1000 * corrections) / humanPrompts) / 10 : 0,
        costliest: excerpts.slice(0, 6),
        excerpts_kept: weekCards.every(card => card.conversation.excerpts_kept !== false),
      },
    });
  }

  const repeated = repeatedTasks(weekCards);
  if (repeated.length) findings.push({ kind: 'skill_to_create', evidence: { repeated_openings: repeated } });

  const launched = new Set(monthCards.flatMap(card => Object.keys(card.skills.launched).map(shortSkillName)));
  const unused = [...new Set(installedSkills.map(shortSkillName))].filter(name => !launched.has(name)).sort();
  if (unused.length && monthCards.length >= 5) {
    findings.push({ kind: 'skill_to_remove', evidence: { never_launched: unused, window_days: UNUSED_SKILL_WINDOW_DAYS, sessions_read: monthCards.length } });
  }

  const tools = {};
  for (const card of weekCards) {
    for (const [name, counts] of Object.entries(card.tools.by_name)) {
      const t = (tools[name] ||= { calls: 0, errors: 0 });
      t.calls += counts.calls;
      t.errors += counts.errors;
    }
  }
  const failing = Object.entries(tools)
    .filter(([, t]) => t.errors >= 5 && t.errors / t.calls >= 0.15)
    .map(([name, t]) => ({ name, calls: t.calls, errors: t.errors, error_rate_pct: Math.round((1000 * t.errors) / t.calls) / 10 }))
    .sort((a, b) => b.errors - a.errors);
  const rejected = {};
  for (const card of weekCards) for (const [by, count] of Object.entries(card.permissions.rejected_by)) rejected[by] = (rejected[by] || 0) + count;
  const heavy = weekCards.reduce((sum, card) => sum + (card.commands.heavy || 0), 0);
  if (failing.length || guardRefusals.length || Object.keys(rejected).length) {
    findings.push({ kind: 'command_to_restrict', evidence: { failing_tools: failing.slice(0, 5), guard_refusals: guardRefusals.slice(0, 8), permission_rejections: rejected, heavy_commands: heavy } });
  }

  const servers = {};
  for (const card of weekCards) {
    for (const [server, counts] of Object.entries(card.tools.mcp || {})) {
      const entry = (servers[server] ||= { calls: 0, errors: 0 });
      entry.calls += counts.calls;
      entry.errors += counts.errors;
    }
  }
  const failingServers = Object.entries(servers)
    .map(([server, t]) => ({ server, calls: t.calls, errors: t.errors, error_rate_pct: t.calls ? Math.round((1000 * t.errors) / t.calls) / 10 : 0 }))
    .filter(t => t.calls >= MCP_FAILING.min_calls && t.errors >= MCP_FAILING.min_errors && t.error_rate_pct >= MCP_FAILING.error_rate_pct)
    .sort((a, b) => b.error_rate_pct - a.error_rate_pct || b.errors - a.errors);
  if (failingServers.length) findings.push({ kind: 'mcp_failing', evidence: { servers: failingServers.slice(0, 5), threshold: { ...MCP_FAILING } } });

  const large = weekCards
    .filter(card => card.context.peak_tokens >= LARGE_CONTEXT_TOKENS || card.context.compactions > 0)
    .map(card => ({ date: card.time.date, project: card.project.label, peak_tokens: card.context.peak_tokens, compactions: card.context.compactions, human_prompts: card.prompts.human }))
    .sort((a, b) => b.peak_tokens - a.peak_tokens);
  if (large.length) findings.push({ kind: 'context_too_large', evidence: { threshold_tokens: LARGE_CONTEXT_TOKENS, sessions: large.slice(0, 8), share_pct: Math.round((1000 * large.length) / weekCards.length) / 10 } });

  return {
    window,
    basis: { sessions: weekCards.length, human_prompts: humanPrompts },
    findings,
  };
}
