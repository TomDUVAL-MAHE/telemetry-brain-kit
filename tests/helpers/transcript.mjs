// Builds made-up session logs in the shape Claude Code writes. No real session data is ever
// used in tests: every prompt, path and identifier below is invented.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

let counter = 0;
const nextId = prefix => `${prefix}-${String(++counter).padStart(6, '0')}`;

export function makeTempDir(prefix = 'tbk-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

// On Windows a folder cannot be removed while a detached worker still writes into it: retry,
// and leave a stray temp folder behind rather than fail a test on its cleanup.
export function removeDir(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 });
  } catch { /* harmless leftover in the temp folder */ }
}

export function encodeProjectDir(cwd) {
  return String(cwd).replace(/[^a-zA-Z0-9]/g, '-');
}

export class TranscriptBuilder {
  constructor({
    sessionId = nextId('session'),
    cwd = '/home/sam/work/shop-api',
    branch = 'main',
    entrypoint = 'cli',
    version = '2.1.300',
    start = '2026-03-02T12:00:00.000Z',
  } = {}) {
    this.sessionId = sessionId;
    this.cwd = cwd;
    this.branch = branch;
    this.entrypoint = entrypoint;
    this.version = version;
    this.clock = Date.parse(start);
    this.entries = [];
    this.lastUuid = null;
  }

  wait(seconds) {
    this.clock += seconds * 1000;
    return this;
  }

  base(type, extra = {}) {
    const uuid = extra.uuid || nextId('uuid');
    const entry = {
      type,
      uuid,
      parentUuid: this.lastUuid,
      sessionId: this.sessionId,
      timestamp: new Date(this.clock).toISOString(),
      cwd: this.cwd,
      gitBranch: this.branch,
      entrypoint: this.entrypoint,
      version: this.version,
      isSidechain: false,
      userType: 'external',
      ...extra,
    };
    this.lastUuid = uuid;
    this.entries.push(entry);
    return entry;
  }

  human(text, { tagged = true, reminder = false } = {}) {
    const content = reminder
      ? [{ type: 'text', text: '<system-reminder>made-up reminder</system-reminder>' }, { type: 'text', text }]
      : text;
    const origin = tagged ? { origin: { kind: 'human' }, turnOrigin: 'human', promptSource: 'sdk' } : {};
    this.base('user', { message: { role: 'user', content }, ...origin });
    return this;
  }

  headless(text) {
    this.base('user', { message: { role: 'user', content: text }, turnOrigin: 'sdk', promptSource: 'sdk' });
    return this;
  }

  automated(text, kind = 'task-notification') {
    this.base('user', { message: { role: 'user', content: text }, origin: { kind }, turnOrigin: kind.replace('-', '_') });
    return this;
  }

  meta(text) {
    this.base('user', { message: { role: 'user', content: text }, isMeta: true });
    return this;
  }

  slashCommand(name) {
    this.base('user', { message: { role: 'user', content: `<command-name>/${name}</command-name>` } });
    return this;
  }

  interrupt() {
    this.base('user', { message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } });
    return this;
  }

  // Writes one line per content block, all sharing the response id and repeating the usage,
  // with the final output count only on the last line: the shape that makes naive sums wrong.
  response({ id = nextId('msg'), model = 'claude-test-1', usage = {}, text = 'Done.', tools = [], skill = null } = {}) {
    const full = { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200, ...usage };
    const blocks = [];
    if (text) blocks.push({ type: 'text', text });
    for (const tool of tools) blocks.push({ type: 'tool_use', id: tool.id || nextId('tool'), name: tool.name, input: tool.input || {} });
    blocks.forEach((block, index) => {
      const last = index === blocks.length - 1;
      this.base('assistant', {
        requestId: `req-${id}`,
        ...(skill ? { attributionSkill: skill } : {}),
        message: {
          id, role: 'assistant', model, content: [block],
          stop_reason: last ? (tools.length ? 'tool_use' : 'end_turn') : null,
          usage: { ...full, output_tokens: last ? full.output_tokens : 1 },
        },
      });
    });
    return this;
  }

  toolResult(toolUseId, { error = false, decision = null } = {}) {
    this.base('user', {
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, is_error: error, content: error ? 'failed' : 'ok' }] },
      ...(decision ? { permissionDecision: decision } : {}),
    });
    return this;
  }

  compaction({ trigger = 'auto', pre = 150000, post = 20000 } = {}) {
    this.base('system', { subtype: 'compact_boundary', compactMetadata: { trigger, preTokens: pre, postTokens: post } });
    return this;
  }

  raw(entry) {
    this.entries.push(entry);
    return this;
  }

  text() {
    return this.entries.map(entry => JSON.stringify(entry)).join('\n') + '\n';
  }

  // Lays the log out the way the tool does: <projects>/<encoded cwd>/<session id>.jsonl
  writeTo(projectsDir) {
    const file = join(projectsDir, encodeProjectDir(this.cwd), `${this.sessionId}.jsonl`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, this.text());
    return file;
  }
}

export function writeSubagent(parentFile, name, builder, meta = { agentType: 'explorer' }) {
  const dir = join(parentFile.replace(/\.jsonl$/, ''), 'subagents');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `agent-${name}.jsonl`);
  writeFileSync(file, builder.text());
  writeFileSync(join(dir, `agent-${name}.meta.json`), JSON.stringify(meta));
  return file;
}
