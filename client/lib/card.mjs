// Builds a session card (schema documented in docs/card-schema.md) from a neutral trace.
// Pure and deterministic: no file access, no model call, no clock unless one is passed in.

import { classifyPrompt, excerpt, hasVerificationCriterion } from './conversation.mjs';
import { redact } from './redact.mjs';

export const CARD_SCHEMA = 1;
export const GENERATOR = 'telemetry-brain-kit';

// A gap under five minutes is work in progress, a gap under ninety minutes is someone
// reading or away for a moment, anything longer is a session left open.
export const ACTIVE_GAP_MS = 5 * 60 * 1000;
export const DORMANT_GAP_MS = 90 * 60 * 1000;

const MAX_EXCERPTS = 10;
const MAX_CORRECTION_REFS = 50;
const MAX_NAMED_TOOLS = 40;
const MAX_BRAIN_FILES = 30;
const READ_TOOLS = new Set(['Read', 'Grep', 'Glob', 'NotebookRead', 'LS']);
const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
const AGENT_TOOLS = new Set(['Agent', 'Task']);

const minutes = ms => Math.round(ms / 60000);
const pct = (part, whole) => (whole > 0 ? Math.round((1000 * part) / whole) / 10 : 0);

function localDate(ms) {
  const d = new Date(ms);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function normalizeSlashes(p) {
  return String(p).replace(/\\/g, '/').replace(/\/+$/, '');
}

function lastSegment(p) {
  const parts = normalizeSlashes(p).split('/').filter(Boolean);
  return parts.length ? parts[parts.length - 1] : null;
}

function relativeTo(root, p) {
  const r = normalizeSlashes(root);
  const full = normalizeSlashes(p);
  const lowerRoot = r.toLowerCase();
  const lowerFull = full.toLowerCase();
  if (lowerFull === lowerRoot) return '.';
  return lowerFull.startsWith(lowerRoot + '/') ? full.slice(r.length + 1) : null;
}

function capNamedCounts(byName) {
  const names = Object.keys(byName).sort((a, b) => byName[b].calls - byName[a].calls || a.localeCompare(b));
  if (names.length <= MAX_NAMED_TOOLS) return byName;
  const out = {};
  const other = { calls: 0, errors: 0 };
  names.forEach((name, i) => {
    if (i < MAX_NAMED_TOOLS) out[name] = byName[name];
    else {
      other.calls += byName[name].calls;
      other.errors += byName[name].errors;
    }
  });
  out.other = other;
  return out;
}

// `cache_creation_1h` is the part of `cache_creation` kept one hour: it is never added to a total.
function emptyTokens() {
  return { input: 0, output: 0, cache_read: 0, cache_creation: 0, cache_creation_1h: 0 };
}

function addTokens(target, usage) {
  target.input += usage.input;
  target.output += usage.output;
  target.cache_read += usage.cache_read;
  target.cache_creation += usage.cache_creation;
  target.cache_creation_1h += usage.cache_creation_1h || 0;
}

const totalTokens = t => t.input + t.output + t.cache_read + t.cache_creation;

export function buildCard(trace, context = {}) {
  const {
    promptExcerpts = 'none',
    brainPath = null,
    tildify = p => p,
    isHeavyCommand = null,
    now = Date.now(),
    recovered = false,
    platform = process.platform,
    repo = null,
    folderLabel = lastSegment,
  } = context;
  const keepExcerpts = promptExcerpts !== 'none';

  let start = null;
  let end = null;
  let previousTime = null;
  let activeMs = 0;
  let waitMs = 0;
  let dormantMs = 0;
  let waits = 0;
  let dormantGaps = 0;

  const prompts = { human: 0, headless: 0, automated: 0, interrupts: 0 };
  const promptLengths = [];
  const conversation = { corrections: 0, rephrasings: 0, validations: 0 };
  const excerpts = [];
  const correctionRefs = [];
  let openCost = null;
  let previousHumanText = null;
  let firstHumanText = null;
  let subject = null;

  let responses = 0;
  const tokens = emptyTokens();
  const byModel = {};
  let contextEnd = 0;
  let contextPeak = 0;
  const compactions = { total: 0, auto: 0, pre_tokens_max: 0 };

  const toolNameById = new Map();
  const byName = {};
  const mcp = {};
  let toolsTotal = 0;
  let toolErrors = 0;
  const permissions = { accepted: 0, rejected: 0, rejected_by: {} };

  const skillsLaunched = {};
  const slashCommands = {};
  const agentTypes = {};
  let agentsLaunched = 0;

  const brain = { reads: 0, writes: 0, shell_mentions: 0, captures: 0, end_of_day: false };
  const brainRead = new Set();
  const brainWritten = new Set();
  const brainNeedle = brainPath ? normalizeSlashes(brainPath).toLowerCase() : null;

  const commands = { shell_calls: 0, background: 0, heavy: isHeavyCommand ? 0 : null };

  const bump = (map, key, by = 1) => {
    map[key] = (map[key] || 0) + by;
  };
  const toolEntry = name => (byName[name] ||= { calls: 0, errors: 0 });
  const mcpServerOf = name => (name.startsWith('mcp__') ? name.split('__')[1] || 'unknown' : null);

  for (const event of trace.events) {
    if (event.t !== null && event.t !== undefined) {
      if (start === null || event.t < start) start = event.t;
      if (end === null || event.t > end) end = event.t;
      // Resumed or compacted sessions can replay older lines: a step back in time is ignored
      // instead of being subtracted from the active time.
      if (previousTime !== null && event.t >= previousTime) {
        const gap = event.t - previousTime;
        if (gap < ACTIVE_GAP_MS) {
          activeMs += gap;
          if (openCost) openCost.ms += gap;
        } else if (gap < DORMANT_GAP_MS) {
          waitMs += gap;
          waits++;
        } else {
          dormantMs += gap;
          dormantGaps++;
        }
      }
      if (previousTime === null || event.t > previousTime) previousTime = event.t;
    }

    switch (event.kind) {
      case 'prompt': {
        if (event.origin !== 'human') {
          prompts[event.origin === 'headless' ? 'headless' : 'automated']++;
          if (subject === null && keepExcerpts) subject = excerpt(redact(event.text), 80);
          break;
        }
        prompts.human++;
        promptLengths.push(event.text.length);
        openCost = null;
        if (firstHumanText === null) {
          firstHumanText = event.text;
          if (keepExcerpts) subject = excerpt(redact(event.text), 80);
        }
        const verdict = classifyPrompt(event.text, previousHumanText);
        previousHumanText = event.text;
        if (verdict.correction) {
          conversation.corrections++;
          if (correctionRefs.length < MAX_CORRECTION_REFS) {
            correctionRefs.push({ at: event.t !== null && event.t !== undefined ? new Date(event.t).toISOString() : null, family: verdict.family, text: keepExcerpts ? excerpt(redact(event.text)) : null });
          }
        }
        if (verdict.rephrasing) conversation.rephrasings++;
        if (verdict.validation) conversation.validations++;
        if (verdict.correction || verdict.rephrasing) {
          openCost = { kind: verdict.correction ? 'correction' : 'rephrasing', text: event.text, responses: 0, ms: 0 };
          if (excerpts.length < MAX_EXCERPTS) excerpts.push(openCost);
        }
        break;
      }
      case 'interrupt':
        prompts.interrupts++;
        break;
      case 'slash_command':
        bump(slashCommands, event.name);
        break;
      case 'response': {
        responses++;
        if (openCost) openCost.responses++;
        addTokens(tokens, event.usage);
        const model = (byModel[event.model] ||= { ...emptyTokens(), responses: 0 });
        addTokens(model, event.usage);
        model.responses++;
        if (event.helper) {
          addTokens(tokens, event.helper.usage);
          addTokens((byModel[event.helper.model] ||= { ...emptyTokens(), responses: 0 }), event.helper.usage);
        }
        const contextTokens = event.context_tokens ?? (event.usage.input + event.usage.cache_read + event.usage.cache_creation);
        if (contextTokens > 0) contextEnd = contextTokens;
        if (contextTokens > contextPeak) contextPeak = contextTokens;
        break;
      }
      case 'compaction':
        compactions.total++;
        if (event.trigger === 'auto') compactions.auto++;
        if (event.pre_tokens && event.pre_tokens > compactions.pre_tokens_max) compactions.pre_tokens_max = event.pre_tokens;
        break;
      case 'tool_call': {
        toolsTotal++;
        toolEntry(event.name).calls++;
        if (event.id) toolNameById.set(event.id, event.name);
        const server = mcpServerOf(event.name);
        if (server) (mcp[server] ||= { calls: 0, errors: 0 }).calls++;
        const input = event.input || {};
        if (event.name === 'Skill' && input.skill) {
          bump(skillsLaunched, input.skill);
          const short = input.skill.split(':').pop();
          if (short === 'capture') brain.captures++;
          if (short === 'end-of-day') brain.end_of_day = true;
        }
        if (AGENT_TOOLS.has(event.name)) {
          agentsLaunched++;
          bump(agentTypes, input.subagent_type || 'unknown');
        }
        if (SHELL_TOOLS.has(event.name)) {
          commands.shell_calls++;
          if (input.background) commands.background++;
          if (isHeavyCommand && typeof input.command === 'string' && isHeavyCommand(input.command)) commands.heavy++;
          if (brainNeedle && typeof input.command === 'string' && normalizeSlashes(input.command).toLowerCase().includes(brainNeedle)) brain.shell_mentions++;
        }
        if (brainPath && typeof input.path === 'string') {
          const rel = relativeTo(brainPath, input.path);
          if (rel !== null) {
            if (WRITE_TOOLS.has(event.name)) {
              brain.writes++;
              brainWritten.add(rel);
            } else if (READ_TOOLS.has(event.name)) {
              brain.reads++;
              brainRead.add(rel);
            }
          }
        }
        break;
      }
      case 'tool_result': {
        const name = event.id ? toolNameById.get(event.id) : null;
        if (event.permission) {
          if (event.permission.accepted) permissions.accepted++;
          else {
            permissions.rejected++;
            bump(permissions.rejected_by, event.permission.by);
          }
        }
        const refused = event.permission && !event.permission.accepted;
        if (event.error && !refused) {
          toolErrors++;
          if (name) {
            toolEntry(name).errors++;
            const server = mcpServerOf(name);
            if (server && mcp[server]) mcp[server].errors++;
          }
        }
        break;
      }
      default:
        break;
    }
  }

  const sub = trace.subagents || { transcripts: 0, scanned: 0, partial: false, responses: 0, tokens: emptyTokens(), tools_total: 0, tool_errors: 0, by_type: {} };
  const allTokens = emptyTokens();
  addTokens(allTokens, tokens);
  addTokens(allTokens, sub.tokens);
  const promptSide = tokens.input + tokens.cache_read + tokens.cache_creation;
  const cwd = trace.cwd || null;
  const lineage = trace.lineage || {};

  return {
    schema: CARD_SCHEMA,
    generator: GENERATOR,
    source: trace.source,
    session_id: trace.session_id,
    generated_at: new Date(now).toISOString(),
    recovered,
    partial: Boolean(sub.partial),
    client: {
      entrypoint: (trace.client && trace.client.entrypoint) || null,
      version: (trace.client && trace.client.version) || null,
      platform,
    },
    project: {
      label: cwd ? folderLabel(cwd) : null,
      repo: typeof repo === 'string' && repo ? repo : null,
      cwd: cwd ? tildify(cwd) : null,
      cwd_count: trace.cwd_count || (cwd ? 1 : 0),
      branch: trace.branch || null,
    },
    time: {
      start: start !== null ? new Date(start).toISOString() : null,
      end: end !== null ? new Date(end).toISOString() : null,
      date: start !== null ? localDate(start) : null,
      wall_min: start !== null && end !== null ? minutes(end - start) : 0,
      active_min: minutes(activeMs),
      wait_min: minutes(waitMs),
      dormant_min: minutes(dormantMs),
      waits,
      dormant_gaps: dormantGaps,
    },
    prompts: {
      ...prompts,
      chars: {
        total: promptLengths.reduce((a, b) => a + b, 0),
        median: median(promptLengths),
        max: promptLengths.length ? Math.max(...promptLengths) : 0,
      },
    },
    turns: {
      responses,
      per_human_prompt: prompts.human ? Math.round((10 * responses) / prompts.human) / 10 : null,
    },
    conversation: {
      ...conversation,
      first_prompt: firstHumanText === null ? null : {
        chars: firstHumanText.length,
        has_verification_criterion: hasVerificationCriterion(firstHumanText),
      },
      subject,
      excerpts: keepExcerpts
        ? excerpts.map(e => ({ kind: e.kind, text: excerpt(redact(e.text)), responses_after: e.responses, active_min_after: minutes(e.ms) }))
        : [],
      excerpts_kept: keepExcerpts,
      correction_refs: correctionRefs,
    },
    tools: {
      total: toolsTotal,
      errors: toolErrors,
      error_rate_pct: pct(toolErrors, toolsTotal),
      by_name: capNamedCounts(byName),
      mcp,
    },
    permissions: { ...permissions, modes: trace.permission_modes || [] },
    skills: { launched: skillsLaunched, slash_commands: slashCommands },
    subagents: {
      launched: agentsLaunched,
      by_type: agentTypes,
      transcripts: sub.transcripts,
      scanned: sub.scanned,
      responses: sub.responses,
      tokens: { ...emptyTokens(), ...sub.tokens, total: totalTokens(sub.tokens), by_model: sub.by_model || {} },
      tools_total: sub.tools_total,
      tool_errors: sub.tool_errors,
    },
    tokens: {
      ...tokens,
      total: totalTokens(tokens),
      cache_share_pct: pct(tokens.cache_read, promptSide),
      by_model: byModel,
      total_with_subagents: totalTokens(allTokens),
    },
    context: {
      end_tokens: contextEnd,
      peak_tokens: contextPeak,
      compactions: compactions.total,
      compactions_auto: compactions.auto,
      compaction_pre_tokens_max: compactions.pre_tokens_max,
    },
    brain: {
      configured: Boolean(brainPath),
      ...brain,
      files_read: [...brainRead].sort().slice(0, MAX_BRAIN_FILES),
      files_written: [...brainWritten].sort().slice(0, MAX_BRAIN_FILES),
    },
    commands,
    lineage: {
      replayed_entries: lineage.replayed_entries || 0,
      derived_from: Array.isArray(lineage.derived_from) ? lineage.derived_from : [],
    },
    memory: { peak_footprint_mb: null },
  };
}

export function isEmptyCard(card) {
  return card.prompts.human + card.prompts.headless + card.prompts.automated === 0;
}
