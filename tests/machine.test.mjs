import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { aiConfigurations, collectMachineSnapshot, installedSkills, toolVersions } from '../client/lib/machine.mjs';
import { buildReview } from '../client/lib/review.mjs';
import { makeSandbox } from './helpers/sandbox.mjs';

let sandbox;
beforeEach(() => {
  sandbox = makeSandbox();
  sandbox.use();
});
afterEach(() => sandbox.cleanup());

function skill(root, ...parts) {
  const dir = join(root, ...parts);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), '---\nname: made-up\n---\n');
}

test('tool versions are read from the first number each tool prints, missing tools are null', async () => {
  const versions = await toolVersions(async tool => {
    if (tool === 'git') return 'git version 2.44.0\n';
    if (tool === 'node') return 'v20.11.1';
    if (tool === 'code') return 'no number here';
    throw new Error('not found');
  });
  assert.equal(versions.git, '2.44.0');
  assert.equal(versions.node, '20.11.1');
  assert.equal(versions.code, 'present');
  assert.equal(versions.docker, null);
});

test('installed skills are folders with a SKILL.md, containers are looked into but not listed', () => {
  const skills = join(sandbox.claudeDir, 'skills');
  skill(skills, 'capture');
  skill(skills, 'shared', 'meeting-notes');
  mkdirSync(join(skills, 'empty-folder'), { recursive: true });
  const brain = join(sandbox.root, 'brain');
  skill(brain, 'system', 'skills', 'end-of-day');

  assert.deepEqual(installedSkills({ claudeDir: sandbox.claudeDir, brain }), ['capture', 'end-of-day', 'meeting-notes']);
});

test('AI configurations are listed by name only, never by content', () => {
  mkdirSync(join(sandbox.claudeDir, 'agents'), { recursive: true });
  writeFileSync(join(sandbox.claudeDir, 'agents', 'helper.md'), 'made-up agent');
  mkdirSync(join(sandbox.claudeDir, 'plugins'), { recursive: true });
  writeFileSync(join(sandbox.claudeDir, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'kit@market': [{}] } }));
  writeFileSync(join(sandbox.home, '.claude.json'), JSON.stringify({ mcpServers: { tracker: { env: { TOKEN: 'secret-value-123' } } } }));
  mkdirSync(join(sandbox.home, '.codex'));
  const ai = aiConfigurations({ home: sandbox.home, claudeDir: sandbox.claudeDir, brain: null });

  assert.deepEqual(ai.claude_code.agents, ['helper']);
  assert.deepEqual(ai.claude_code.plugins, ['kit@market']);
  assert.deepEqual(ai.claude_code.mcp_servers, ['tracker']);
  assert.equal(ai.codex.present, true);
  assert.equal(ai.copilot.present, false);
  assert.ok(!JSON.stringify(ai).includes('secret-value-123'));
});

test('the machine snapshot describes the system without any account name', async () => {
  const snapshot = await collectMachineSnapshot({ run: () => { throw new Error('not found'); }, cards: [{ project: { cwd: '~/work/shop-api' } }, { project: { cwd: '~/work/web-front' } }] });

  assert.equal(snapshot.schema, 1);
  assert.equal(snapshot.system.platform, process.platform);
  assert.ok(snapshot.system.cpu_count > 0);
  assert.ok(snapshot.system.memory_total_gb > 0);
  assert.deepEqual(snapshot.workspaces, [{ folder: '~/work', sessions: 2 }]);
  assert.equal(snapshot.hostname, undefined);
  assert.equal(snapshot.user, undefined);
});

test('the review only reports what the cards support', () => {
  const card = (overrides = {}) => ({
    time: { date: '2026-03-02' }, project: { label: 'shop-api' }, prompts: { human: 4 },
    conversation: { corrections: 0, excerpts: [], subject: null, excerpts_kept: true },
    skills: { launched: {} }, tools: { by_name: {} }, permissions: { rejected_by: {} },
    commands: { heavy: 0 }, context: { peak_tokens: 1000, compactions: 0 }, ...overrides,
  });
  const quiet = buildReview({ weekCards: [card(), card(), card()], installedSkills: ['capture'], window: { days: 7 } });
  assert.deepEqual(quiet.findings, []);
  assert.deepEqual(quiet.basis, { sessions: 3, human_prompts: 12 });

  const busy = buildReview({
    weekCards: [
      card({ conversation: { corrections: 3, excerpts: [{ kind: 'correction', text: 'made-up', responses_after: 5 }], subject: 'Run the billing tests and fix what breaks', excerpts_kept: true } }),
      card({ conversation: { corrections: 0, excerpts: [], subject: 'Run the billing tests then fix what breaks', excerpts_kept: true }, context: { peak_tokens: 200000, compactions: 1 } }),
      card({ conversation: { corrections: 0, excerpts: [], subject: 'Please run the billing tests and fix what breaks', excerpts_kept: true }, tools: { by_name: { Bash: { calls: 20, errors: 8 } } } }),
    ],
    monthCards: Array.from({ length: 5 }, () => card({ skills: { launched: { 'kit:capture': 2 } } })),
    installedSkills: ['capture', 'never-used'],
    guardRefusals: [{ rule: 'workers', program: 'jest', count: 3 }],
    window: { days: 7 },
  });
  const byKind = Object.fromEntries(busy.findings.map(f => [f.kind, f.evidence]));
  assert.deepEqual(Object.keys(byKind).sort(), ['command_to_restrict', 'context_too_large', 'rule_to_write', 'skill_to_create', 'skill_to_remove']);
  assert.equal(byKind.rule_to_write.corrections, 3);
  assert.equal(byKind.skill_to_create.repeated_openings[0].sessions, 3);
  assert.deepEqual(byKind.skill_to_remove.never_launched, ['never-used']);
  assert.equal(byKind.command_to_restrict.failing_tools[0].name, 'Bash');
  assert.equal(byKind.context_too_large.sessions[0].peak_tokens, 200000);
});
