// One reading of a set of cards, shared by the page, the skills and the export, so that two
// readers can never show two different numbers.

import { COST_NOTE, UNSPLIT_SUBAGENTS, cardCost, costValue } from './prices.mjs';

const pct = (part, whole) => (whole > 0 ? Math.round((1000 * part) / whole) / 10 : 0);

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function datesBetween(since, until) {
  const out = [];
  const cursor = new Date(`${since}T12:00:00`);
  const end = new Date(`${until}T12:00:00`);
  while (cursor <= end && out.length < 400) {
    const pad = n => String(n).padStart(2, '0');
    out.push(`${cursor.getFullYear()}-${pad(cursor.getMonth() + 1)}-${pad(cursor.getDate())}`);
    cursor.setDate(cursor.getDate() + 1);
  }
  return out;
}

function ranked(map, key, limit) {
  return Object.entries(map)
    .map(([name, value]) => ({ [key]: name, ...value }))
    .sort((a, b) => (b.calls ?? b.count ?? b.total ?? 0) - (a.calls ?? a.count ?? a.total ?? 0) || String(a[key]).localeCompare(String(b[key])))
    .slice(0, limit);
}

function addCost(target, known, unpriced) {
  target.cost_known_usd = (target.cost_known_usd || 0) + known;
  target.cost_unpriced_tokens = (target.cost_unpriced_tokens || 0) + unpriced;
}

// The running sum becomes `cost_usd`: null when nothing had a price, and
// `cost_unpriced_tokens` above 0 says the figure leaves some tokens out.
function settleCost(target) {
  const { cost_known_usd: known = 0, ...rest } = target;
  return { ...rest, cost_usd: costValue(known, rest.cost_unpriced_tokens || 0), cost_unpriced_tokens: rest.cost_unpriced_tokens || 0 };
}

export function aggregate(cards, { since, until, prices = null } = {}) {
  const dates = cards.map(c => c.time.date).sort();
  const from = since || dates[0] || null;
  const to = until || dates[dates.length - 1] || null;

  const totals = {
    sessions: cards.length, active_min: 0, wait_min: 0, dormant_min: 0,
    human_prompts: 0, automated_prompts: 0, headless_prompts: 0, interrupts: 0, responses: 0,
    tools: 0, tool_errors: 0, subagents_launched: 0, compactions: 0,
    shell_commands: 0, heavy_commands: 0,
    tokens: { input: 0, output: 0, cache_read: 0, cache_creation: 0, total: 0, total_with_subagents: 0 },
  };
  const byDay = {};
  const byProject = {};
  const byModel = {};
  const tools = {};
  const mcp = {};
  const skills = {};
  const slash = {};
  const entrypoints = {};
  const permissions = { accepted: 0, rejected: 0, rejected_by: {} };
  const conversation = { corrections: 0, rephrasings: 0, validations: 0, first_prompts: 0, first_prompts_with_criterion: 0 };
  const brain = { configured: false, sessions_with_read: 0, sessions_with_write: 0, reads: 0, writes: 0, captures: 0, end_of_day_days: new Set() };
  const promptMedians = [];
  const contextEnds = [];
  let contextPeakMax = 0;
  let sessionsWithCompaction = 0;
  let memoryPeak = null;
  let excerptsKept = true;
  const cost = { cost_known_usd: 0, cost_unpriced_tokens: 0 };
  const unpricedModels = new Set();

  for (const card of cards) {
    const t = card.time;
    const spent = cardCost(card, prices);
    addCost(cost, spent.known_usd, spent.unpriced_tokens);
    totals.active_min += t.active_min;
    totals.wait_min += t.wait_min;
    totals.dormant_min += t.dormant_min;
    totals.human_prompts += card.prompts.human;
    totals.automated_prompts += card.prompts.automated;
    totals.headless_prompts += card.prompts.headless;
    totals.interrupts += card.prompts.interrupts;
    totals.responses += card.turns.responses;
    totals.tools += card.tools.total;
    totals.tool_errors += card.tools.errors;
    totals.subagents_launched += card.subagents.launched;
    totals.compactions += card.context.compactions;
    totals.shell_commands += card.commands.shell_calls;
    totals.heavy_commands += card.commands.heavy || 0;
    for (const key of ['input', 'output', 'cache_read', 'cache_creation', 'total', 'total_with_subagents']) totals.tokens[key] += card.tokens[key] || 0;

    const day = (byDay[t.date] ||= { sessions: 0, active_min: 0, human_prompts: 0, tokens_total: 0, tool_errors: 0, corrections: 0 });
    day.sessions++;
    day.active_min += t.active_min;
    day.human_prompts += card.prompts.human;
    day.tokens_total += card.tokens.total_with_subagents;
    day.tool_errors += card.tools.errors;
    day.corrections += card.conversation.corrections;
    addCost(day, spent.known_usd, spent.unpriced_tokens);

    const label = card.project.label || 'unknown';
    const project = (byProject[label] ||= { sessions: 0, active_min: 0, human_prompts: 0, total: 0 });
    project.sessions++;
    project.active_min += t.active_min;
    project.human_prompts += card.prompts.human;
    project.total += card.tokens.total_with_subagents;
    addCost(project, spent.known_usd, spent.unpriced_tokens);

    const sub = card.subagents.tokens || {};
    const subagentModels = sub.by_model || (sub.total ? { [UNSPLIT_SUBAGENTS]: sub } : {});
    for (const [model, usage] of [...Object.entries(card.tokens.by_model), ...Object.entries(subagentModels)]) {
      const m = (byModel[model] ||= { input: 0, output: 0, cache_read: 0, cache_creation: 0, responses: 0, total: 0 });
      for (const key of ['input', 'output', 'cache_read', 'cache_creation', 'responses']) m[key] += usage[key] || 0;
      m.total = m.input + m.output + m.cache_read + m.cache_creation;
    }
    for (const [model, part] of Object.entries(spent.by_model)) {
      addCost((byModel[model] ||= { input: 0, output: 0, cache_read: 0, cache_creation: 0, responses: 0, total: 0 }), part.known_usd, part.unpriced_tokens);
      if (part.unpriced_tokens) unpricedModels.add(model);
    }
    for (const [name, counts] of Object.entries(card.tools.by_name)) {
      const tool = (tools[name] ||= { calls: 0, errors: 0 });
      tool.calls += counts.calls;
      tool.errors += counts.errors;
    }
    for (const [server, counts] of Object.entries(card.tools.mcp)) {
      const entry = (mcp[server] ||= { calls: 0, errors: 0 });
      entry.calls += counts.calls;
      entry.errors += counts.errors;
    }
    for (const [name, count] of Object.entries(card.skills.launched)) (skills[name] ||= { count: 0 }).count += count;
    for (const [name, count] of Object.entries(card.skills.slash_commands)) (slash[name] ||= { count: 0 }).count += count;
    const entry = card.client.entrypoint || 'unknown';
    entrypoints[entry] = (entrypoints[entry] || 0) + 1;

    permissions.accepted += card.permissions.accepted;
    permissions.rejected += card.permissions.rejected;
    for (const [by, count] of Object.entries(card.permissions.rejected_by)) permissions.rejected_by[by] = (permissions.rejected_by[by] || 0) + count;

    conversation.corrections += card.conversation.corrections;
    conversation.rephrasings += card.conversation.rephrasings;
    conversation.validations += card.conversation.validations;
    if (card.conversation.first_prompt) {
      conversation.first_prompts++;
      if (card.conversation.first_prompt.has_verification_criterion) conversation.first_prompts_with_criterion++;
    }
    if (card.conversation.excerpts_kept === false) excerptsKept = false;
    if (card.prompts.human) promptMedians.push(card.prompts.chars.median);

    if (card.brain.configured) brain.configured = true;
    if (card.brain.reads) brain.sessions_with_read++;
    if (card.brain.writes) brain.sessions_with_write++;
    brain.reads += card.brain.reads;
    brain.writes += card.brain.writes;
    brain.captures += card.brain.captures;
    if (card.brain.end_of_day) brain.end_of_day_days.add(t.date);

    if (card.context.end_tokens) contextEnds.push(card.context.end_tokens);
    if (card.context.peak_tokens > contextPeakMax) contextPeakMax = card.context.peak_tokens;
    if (card.context.compactions) sessionsWithCompaction++;
    const peak = card.memory && card.memory.peak_footprint_mb;
    if (Number.isFinite(peak) && (memoryPeak === null || peak > memoryPeak)) memoryPeak = peak;
  }

  const promptSide = totals.tokens.input + totals.tokens.cache_read + totals.tokens.cache_creation;
  const days = from && to ? datesBetween(from, to) : [];

  return {
    window: { since: from, until: to, days: days.length },
    totals: {
      ...totals,
      ...settleCost(cost),
      active_days: Object.keys(byDay).length,
      tool_error_rate_pct: pct(totals.tool_errors, totals.tools),
      cache_share_pct: pct(totals.tokens.cache_read, promptSide),
    },
    by_day: days.map(date => settleCost({ date, ...(byDay[date] || { sessions: 0, active_min: 0, human_prompts: 0, tokens_total: 0, tool_errors: 0, corrections: 0 }) })),
    by_project: ranked(byProject, 'label', 12).map(settleCost),
    by_model: ranked(byModel, 'model', 12).map(settleCost),
    cost: {
      note: COST_NOTE,
      checked_at: (prices && prices.checked_at) || null,
      source: (prices && prices.source) || null,
      prices_file: (prices && prices.file) || null,
      prices_override: (prices && prices.override) || null,
      unpriced_models: [...unpricedModels].sort(),
    },
    tools: ranked(tools, 'name', 15).map(t => ({ ...t, error_rate_pct: pct(t.errors, t.calls) })),
    mcp: ranked(mcp, 'server', 15),
    skills: { launched: ranked(skills, 'name', 30), slash_commands: ranked(slash, 'name', 15) },
    entrypoints,
    permissions,
    conversation: {
      corrections: conversation.corrections,
      rephrasings: conversation.rephrasings,
      validations: conversation.validations,
      corrections_per_100_prompts: pct(conversation.corrections, totals.human_prompts),
      prompt_chars_median: median(promptMedians),
      first_prompt_with_criterion_pct: pct(conversation.first_prompts_with_criterion, conversation.first_prompts),
      excerpts_kept: excerptsKept,
    },
    context: {
      end_tokens_median: median(contextEnds),
      end_tokens_max: contextEnds.length ? Math.max(...contextEnds) : 0,
      peak_tokens_max: contextPeakMax,
      sessions_with_compaction: sessionsWithCompaction,
    },
    brain: { ...brain, end_of_day_days: brain.end_of_day_days.size },
    memory: { peak_footprint_mb_max: memoryPeak },
  };
}

function sessionCost(card, prices) {
  const spent = cardCost(card, prices);
  return { cost_usd: costValue(spent.known_usd, spent.unpriced_tokens), cost_unpriced_tokens: spent.unpriced_tokens };
}

export function sessionRows(cards, limit = 60, prices = null) {
  return [...cards]
    .sort((a, b) => String(b.time.start).localeCompare(String(a.time.start)))
    .slice(0, limit)
    .map(card => ({
      id: String(card.session_id).slice(0, 8),
      date: card.time.date,
      start: card.time.start,
      project: card.project.label,
      branch: card.project.branch,
      entrypoint: card.client.entrypoint,
      active_min: card.time.active_min,
      human_prompts: card.prompts.human,
      responses: card.turns.responses,
      tools: card.tools.total,
      tool_errors: card.tools.errors,
      tokens_total: card.tokens.total_with_subagents,
      ...sessionCost(card, prices),
      cache_share_pct: card.tokens.cache_share_pct,
      context_end: card.context.end_tokens,
      compactions: card.context.compactions,
      corrections: card.conversation.corrections,
      subagents: card.subagents.launched,
      subject: card.conversation.subject,
      recovered: card.recovered,
    }));
}
