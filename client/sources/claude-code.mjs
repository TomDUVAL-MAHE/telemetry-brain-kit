// Reader for Claude Code session logs. It turns one log file into a neutral trace (a flat
// list of events) and knows nothing about cards: another tool can get its own reader that
// produces the same trace.

import { readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { forEachLine, readJson, statSafe } from '../lib/fsx.mjs';
import { claudeProjectsDir } from '../lib/paths.mjs';

export const SOURCE_NAME = 'claude-code';

const INTERRUPT_PREFIX = '[Request interrupted by user';
const AUTOMATED_ORIGINS = new Set([
  'peer', 'task-notification', 'task_notification', 'host_synthetic', 'scheduled',
  'auto_continuation', 'system',
]);

function parseTime(value) {
  if (typeof value !== 'string') return null;
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : t;
}

function cleanText(text) {
  return String(text).normalize('NFC').replace(/\s+/g, ' ').trim();
}

function isInjectedText(text) {
  return /^\s*<[a-z][a-z0-9-]*>/i.test(text);
}

function slashCommandName(text) {
  const match = /<command-name>\s*\/?([^<\s]+)\s*<\/command-name>/.exec(text);
  return match ? match[1] : null;
}

// A user entry can carry several text blocks: harness reminders first, then what the person
// typed. Only the blocks that are not harness injections count as the prompt.
function promptTextOf(message) {
  const content = message && message.content;
  if (typeof content === 'string') return { text: content, hasToolResult: false };
  if (!Array.isArray(content)) return { text: '', hasToolResult: false };
  const parts = [];
  let hasToolResult = false;
  for (const block of content) {
    if (!block) continue;
    if (block.type === 'tool_result') hasToolResult = true;
    else if (block.type === 'text' && typeof block.text === 'string' && !isInjectedText(block.text)) parts.push(block.text);
  }
  return { text: parts.join('\n'), hasToolResult };
}

function promptOrigin(entry) {
  const kind = (entry.origin && entry.origin.kind) || entry.turnOrigin || null;
  if (kind === 'human') return 'human';
  if (kind === 'sdk') return 'headless';
  if (kind && AUTOMATED_ORIGINS.has(kind)) return 'automated';
  if (kind) return 'automated';
  if (entry.promptSource === 'system') return 'automated';
  return 'human';
}

function countersOf(u) {
  const n = v => (Number.isFinite(v) ? v : 0);
  return {
    input: n(u && u.input_tokens),
    output: n(u && u.output_tokens),
    cache_read: n(u && u.cache_read_input_tokens),
    cache_creation: n(u && u.cache_creation_input_tokens),
    cache_creation_1h: n(u && u.cache_creation && u.cache_creation.ephemeral_1h_input_tokens),
  };
}

const contextSize = c => c.input + c.cache_read + c.cache_creation;

// A response that called a server-side helper holds several iterations: the top-level usage
// is the sum of the main model's passes, so the real context size is the last pass alone,
// and the helper model's own usage only shows in its iteration.
function usageOf(message, helperModel) {
  const u = (message && message.usage) || {};
  const usage = countersOf(u);
  let context = contextSize(usage);
  const helper = countersOf(null);
  let hasHelper = false;
  if (Array.isArray(u.iterations) && u.iterations.length > 1) {
    for (const iteration of u.iterations) {
      const counters = countersOf(iteration);
      if (iteration && iteration.type === 'message') context = contextSize(counters);
      else {
        hasHelper = true;
        for (const key of Object.keys(helper)) helper[key] += counters[key];
      }
    }
  }
  return { usage, context, helper: hasHelper ? { model: helperModel || 'helper', usage: helper } : null };
}

function maxUsage(a, b) {
  return {
    input: Math.max(a.input, b.input),
    output: Math.max(a.output, b.output),
    cache_read: Math.max(a.cache_read, b.cache_read),
    cache_creation: Math.max(a.cache_creation, b.cache_creation),
    cache_creation_1h: Math.max(a.cache_creation_1h, b.cache_creation_1h),
  };
}

function toolInputSummary(name, input) {
  if (!input || typeof input !== 'object') return {};
  const summary = {};
  const path = input.file_path || input.path || input.notebook_path;
  if (typeof path === 'string') summary.path = path;
  if (typeof input.command === 'string') summary.command = input.command;
  if (name === 'Skill' && typeof input.skill === 'string') summary.skill = input.skill;
  if ((name === 'Agent' || name === 'Task') && typeof input.subagent_type === 'string') summary.subagent_type = input.subagent_type;
  if (input.run_in_background === true) summary.background = true;
  return summary;
}

function rejectionOf(entry) {
  const decision = entry.permissionDecision;
  if (!decision || typeof decision !== 'object' || !decision.decision) return null;
  const source = String(decision.source || 'other');
  let by = 'other';
  if (source === 'hook') by = 'hook';
  else if (source.startsWith('user')) by = 'user';
  else if (decision.reasonType === 'classifier') by = 'classifier';
  else if (decision.reasonType === 'safetyCheck') by = 'safety_check';
  else if (decision.reasonType === 'rule') by = 'rule';
  return { accepted: decision.decision === 'accept', by };
}

function parseLine(line) {
  if (!line || line.charCodeAt(0) !== 123) return null;
  try {
    const entry = JSON.parse(line);
    return entry && typeof entry === 'object' ? entry : null;
  } catch {
    return null;
  }
}

// One API response is written as several lines (one per content block) that repeat the same
// usage, and only the last one has the final output count. Usage is therefore merged per
// response id, keeping the highest value of each counter.
function readChain(file, { skipUuids = null } = {}) {
  const events = [];
  const responses = new Map();
  const meta = {
    entries: 0, replayed: 0, first_uuid: null, entrypoint: null, version: null,
    cwds: new Map(), branch: null, derived_from: [], permission_modes: new Set(),
  };

  forEachLine(file, line => {
    const entry = parseLine(line);
    if (!entry) return;
    if (entry.type === 'derived-from' && Array.isArray(entry.sessions)) {
      for (const s of entry.sessions) if (s && typeof s.id === 'string' && !meta.derived_from.includes(s.id)) meta.derived_from.push(s.id);
      return;
    }
    if (entry.uuid) {
      if (!meta.first_uuid) meta.first_uuid = entry.uuid;
      if (skipUuids && skipUuids.has(entry.uuid)) {
        meta.replayed++;
        return;
      }
    }
    meta.entries++;
    if (!meta.entrypoint && typeof entry.entrypoint === 'string') meta.entrypoint = entry.entrypoint.slice(0, 40);
    if (typeof entry.version === 'string' && entry.type !== 'api-request') meta.version = entry.version.slice(0, 20);
    if (typeof entry.cwd === 'string' && entry.cwd) meta.cwds.set(entry.cwd, (meta.cwds.get(entry.cwd) || 0) + 1);
    if (typeof entry.gitBranch === 'string' && entry.gitBranch) meta.branch = entry.gitBranch;
    if (typeof entry.permissionMode === 'string') meta.permission_modes.add(entry.permissionMode);

    const t = parseTime(entry.timestamp);
    const message = entry.message;

    if (entry.type === 'system' && entry.subtype === 'compact_boundary') {
      const cm = entry.compactMetadata || {};
      events.push({
        t, kind: 'compaction', trigger: typeof cm.trigger === 'string' ? cm.trigger : 'unknown',
        pre_tokens: Number.isFinite(cm.preTokens) ? cm.preTokens : null,
        post_tokens: Number.isFinite(cm.postTokens) ? cm.postTokens : null,
      });
      return;
    }

    if (entry.type === 'assistant' && message && message.role === 'assistant') {
      const id = message.id || entry.requestId || entry.uuid;
      const model = typeof message.model === 'string' ? message.model : 'unknown';
      if (model !== '<synthetic>') {
        const { usage, context, helper } = usageOf(message, typeof entry.advisorModel === 'string' ? entry.advisorModel : null);
        const known = responses.get(id);
        if (known) {
          known.usage = maxUsage(known.usage, usage);
          known.context_tokens = Math.max(known.context_tokens, context);
          if (helper) known.helper = helper;
        } else {
          const response = { t, kind: 'response', id, model, usage, context_tokens: context, helper };
          responses.set(id, response);
          events.push(response);
        }
      }
      if (Array.isArray(message.content)) {
        for (const block of message.content) {
          if (block && block.type === 'tool_use' && typeof block.name === 'string') {
            events.push({ t, kind: 'tool_call', id: block.id || null, name: block.name, input: toolInputSummary(block.name, block.input) });
          }
        }
      }
      return;
    }

    if (entry.type === 'user' && message && message.role === 'user') {
      const { text: rawText, hasToolResult } = promptTextOf(message);
      if (hasToolResult) {
        const verdict = rejectionOf(entry);
        for (const block of message.content) {
          if (block && block.type === 'tool_result') {
            events.push({ t, kind: 'tool_result', id: block.tool_use_id || null, error: block.is_error === true, permission: verdict });
          }
        }
        return;
      }
      const text = cleanText(rawText);
      if (text.startsWith(INTERRUPT_PREFIX)) {
        events.push({ t, kind: 'interrupt' });
        return;
      }
      const command = typeof message.content === 'string' ? slashCommandName(message.content) : null;
      if (command) {
        events.push({ t, kind: 'slash_command', name: command.slice(0, 60) });
        return;
      }
      const origin = promptOrigin(entry);
      const declared = Boolean((entry.origin && entry.origin.kind) || entry.turnOrigin);
      const harnessText = entry.isMeta || !text || isInjectedText(text);
      // Messages from another session or from a background task are flagged as harness text,
      // yet they do start a turn: they count as automated prompts when their origin says so.
      if (entry.isCompactSummary || entry.isSidechain || (harnessText && !(declared && origin === 'automated'))) {
        if (t !== null) events.push({ t, kind: 'tick' });
        return;
      }
      events.push({ t, kind: 'prompt', origin, text });
      return;
    }

    if (t !== null) events.push({ t, kind: 'tick' });
  });

  return { events, meta };
}

function listFilesDeep(dir, predicate, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) listFilesDeep(full, predicate, out);
    else if (predicate(entry.name)) out.push(full);
  }
  return out;
}

function emptyTokens() {
  return { input: 0, output: 0, cache_read: 0, cache_creation: 0, cache_creation_1h: 0 };
}

function addTokens(target, usage) {
  target.input += usage.input;
  target.output += usage.output;
  target.cache_read += usage.cache_read;
  target.cache_creation += usage.cache_creation;
  target.cache_creation_1h += usage.cache_creation_1h;
}

// Subagents write their own logs next to the parent log. The scan stops at `budgetMs` and
// says so, because a heavily orchestrated session can hold hundreds of megabytes.
function readSubagents(sessionDir, budgetMs) {
  const files = listFilesDeep(join(sessionDir, 'subagents'), name => name.endsWith('.jsonl')).sort();
  const summary = {
    transcripts: files.length, scanned: 0, partial: false, responses: 0,
    tokens: emptyTokens(), by_model: {}, tools_total: 0, tool_errors: 0, by_type: {},
  };
  if (!files.length) return summary;
  const started = Date.now();
  for (const file of files) {
    if (Date.now() - started > budgetMs) {
      summary.partial = true;
      break;
    }
    const agentMeta = readJson(file.replace(/\.jsonl$/, '.meta.json'), null);
    const type = agentMeta && typeof agentMeta.agentType === 'string' ? agentMeta.agentType.slice(0, 60) : 'unknown';
    summary.by_type[type] = (summary.by_type[type] || 0) + 1;
    try {
      const { events } = readChain(file);
      for (const event of events) {
        if (event.kind === 'response') {
          summary.responses++;
          addTokens(summary.tokens, event.usage);
          const model = (summary.by_model[event.model] ||= { ...emptyTokens(), responses: 0 });
          addTokens(model, event.usage);
          model.responses++;
          if (event.helper) {
            addTokens(summary.tokens, event.helper.usage);
            addTokens((summary.by_model[event.helper.model] ||= { ...emptyTokens(), responses: 0 }), event.helper.usage);
          }
        } else if (event.kind === 'tool_call') summary.tools_total++;
        else if (event.kind === 'tool_result' && event.error && !(event.permission && !event.permission.accepted)) summary.tool_errors++;
      }
      summary.scanned++;
    } catch {
      summary.partial = true;
    }
  }
  return summary;
}

export function sessionIdOf(file) {
  return basename(file).replace(/\.jsonl$/, '');
}

export function readSessionTrace(file, { skipUuids = null, subagentBudgetMs = Infinity } = {}) {
  const { events, meta } = readChain(file, { skipUuids });
  let cwd = null;
  let best = 0;
  for (const [candidate, count] of meta.cwds) {
    if (count > best) {
      best = count;
      cwd = candidate;
    }
  }
  return {
    source: SOURCE_NAME,
    session_id: sessionIdOf(file),
    events,
    client: { entrypoint: meta.entrypoint, version: meta.version },
    cwd,
    cwd_count: meta.cwds.size,
    branch: meta.branch,
    permission_modes: [...meta.permission_modes].sort(),
    lineage: { first_uuid: meta.first_uuid, replayed_entries: meta.replayed, derived_from: meta.derived_from },
    subagents: readSubagents(file.replace(/\.jsonl$/, ''), subagentBudgetMs),
  };
}

class StopReading extends Error {}

// Cheap look at where a session ran, so a session outside the chosen folders is set aside
// without reading its whole log and its subagents.
export function peekSessionCwd(file, maxLines = 400) {
  let cwd = null;
  let seen = 0;
  try {
    forEachLine(file, line => {
      const entry = parseLine(line);
      if (entry && typeof entry.cwd === 'string' && entry.cwd) {
        cwd = entry.cwd;
        throw new StopReading();
      }
      if (++seen >= maxLines) throw new StopReading();
    });
  } catch (error) {
    if (!(error instanceof StopReading)) throw error;
  }
  return cwd;
}

// Time of the first dated line, the start of the session, read without going further.
export function peekSessionStart(file, maxLines = 400) {
  let start = null;
  let seen = 0;
  try {
    forEachLine(file, line => {
      const entry = parseLine(line);
      const t = entry ? Date.parse(entry.timestamp) : NaN;
      if (Number.isFinite(t)) {
        start = t;
        throw new StopReading();
      }
      if (++seen >= maxLines) throw new StopReading();
    });
  } catch (error) {
    if (!(error instanceof StopReading)) throw error;
  }
  return start;
}

export function readEntryUuids(file) {
  const uuids = new Set();
  forEachLine(file, line => {
    const entry = parseLine(line);
    if (entry && entry.uuid) uuids.add(entry.uuid);
  });
  return uuids;
}

export function listTranscripts(projectsDir = claudeProjectsDir()) {
  const out = [];
  let projects;
  try {
    projects = readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    const dir = join(projectsDir, project.name);
    let names;
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue;
      const file = join(dir, name);
      const st = statSafe(file);
      if (!st || !st.isFile()) continue;
      out.push({ session_id: sessionIdOf(file), file, mtime_ms: Math.floor(st.mtimeMs), size: st.size });
    }
  }
  return out;
}
