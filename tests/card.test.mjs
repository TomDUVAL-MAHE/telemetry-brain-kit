import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildCard, isEmptyCard } from '../client/lib/card.mjs';
import { classifyPrompt, hasVerificationCriterion } from '../client/lib/conversation.mjs';
import { tildify } from '../client/lib/paths.mjs';
import { listTranscripts, readEntryUuids, readSessionTrace } from '../client/sources/claude-code.mjs';
import { TranscriptBuilder, makeTempDir, removeDir, writeSubagent } from './helpers/transcript.mjs';

function cardFrom(builder, context = {}, traceOptions = {}) {
  const dir = makeTempDir();
  try {
    const file = builder.writeTo(dir);
    return buildCard(readSessionTrace(file, traceOptions), { now: Date.parse('2026-03-02T18:00:00Z'), ...context });
  } finally {
    removeDir(dir);
  }
}

test('counts each API response once even when it is written on several lines', () => {
  const b = new TranscriptBuilder();
  b.human('Add a health endpoint and a test for it.');
  b.wait(10).response({
    usage: { input_tokens: 100, output_tokens: 400, cache_read_input_tokens: 3000, cache_creation_input_tokens: 500 },
    tools: [{ id: 't1', name: 'Read', input: { file_path: '/home/sam/work/shop-api/app.js' } }, { id: 't2', name: 'Bash', input: { command: 'npm test' } }],
  });
  b.wait(5).toolResult('t1').toolResult('t2', { error: true });
  b.wait(10).response({ model: 'claude-test-2', usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
  const card = cardFrom(b);

  assert.equal(card.schema, 1);
  assert.equal(card.turns.responses, 2);
  assert.equal(card.tokens.output, 420);
  assert.equal(card.tokens.input, 110);
  assert.equal(card.tokens.cache_read, 3000);
  assert.equal(card.tokens.total, 110 + 420 + 3000 + 500);
  assert.deepEqual(Object.keys(card.tokens.by_model).sort(), ['claude-test-1', 'claude-test-2']);
  assert.equal(card.tokens.by_model['claude-test-1'].responses, 1);
  assert.equal(card.tokens.cache_share_pct, Math.round((1000 * 3000) / 3610) / 10);
  assert.equal(card.context.peak_tokens, 3600);
  assert.equal(card.context.end_tokens, 10);
  assert.equal(card.tools.total, 2);
  assert.equal(card.tools.errors, 1);
  assert.equal(card.tools.error_rate_pct, 50);
  assert.deepEqual(card.tools.by_name.Bash, { calls: 1, errors: 1 });
  assert.equal(card.commands.shell_calls, 1);
});

test('tells human prompts from harness text, automated turns and interrupts', () => {
  const b = new TranscriptBuilder({ entrypoint: 'claude-desktop' });
  b.human('Rename the invoice module, tests must pass.', { reminder: true });
  b.wait(5).response();
  b.wait(5).meta('Base directory for this skill: made-up body');
  b.wait(5).automated('<task-notification>made-up</task-notification>');
  b.wait(5).automated('A peer session says hello', 'peer');
  b.wait(5).interrupt();
  b.wait(5).slashCommand('clear');
  b.wait(5).human('old terminal build without origin fields', { tagged: false });
  b.wait(5).headless('headless prompt sent by a script');
  const card = cardFrom(b, { promptExcerpts: 'short' });

  assert.equal(card.prompts.human, 2);
  assert.equal(card.prompts.automated, 2);
  assert.equal(card.prompts.headless, 1);
  assert.equal(card.prompts.interrupts, 1);
  assert.deepEqual(card.skills.slash_commands, { clear: 1 });
  assert.equal(card.conversation.first_prompt.has_verification_criterion, true);
  assert.equal(card.conversation.subject, 'Rename the invoice module, tests must pass.');
  assert.equal(card.client.entrypoint, 'claude-desktop');
  assert.equal(card.prompts.chars.max, 'Rename the invoice module, tests must pass.'.length);
});

test('splits time into active, waiting and dormant, and ignores steps back in time', () => {
  const b = new TranscriptBuilder({ start: '2026-03-02T12:00:00.000Z' });
  b.human('first');
  b.wait(120).response();
  b.wait(20 * 60).human('second');
  b.wait(60).response();
  b.wait(3 * 3600).human('third');
  b.wait(-7200).response();
  b.wait(7200 + 60).response();
  const card = cardFrom(b);

  assert.equal(card.time.active_min, 4);
  assert.equal(card.time.wait_min, 20);
  assert.equal(card.time.dormant_min, 180);
  assert.equal(card.time.waits, 1);
  assert.equal(card.time.dormant_gaps, 1);
  assert.equal(card.time.start, '2026-03-02T12:00:00.000Z');
});

test('reads corrections, rephrasings and validations in French and English', () => {
  const b = new TranscriptBuilder();
  b.human('Ajoute une colonne total au tableau des commandes du mois');
  b.wait(5).response();
  b.wait(5).human('Ajoute une colonne total hors taxes au tableau des commandes du mois');
  b.wait(5).response();
  b.wait(5).human("Non, ce n'est pas ça, je t'ai demandé le total hors taxes");
  b.wait(5).response().wait(5).response();
  b.wait(5).human('Parfait, merci');
  b.wait(5).human("That's not what I asked, revert that");
  b.wait(5).human('ça marche pas');
  const card = cardFrom(b, { promptExcerpts: 'short' });

  assert.equal(card.conversation.corrections, 3);
  assert.equal(card.conversation.rephrasings, 1);
  assert.equal(card.conversation.validations, 1);
  assert.deepEqual(card.conversation.excerpts.map(e => e.kind), ['rephrasing', 'correction', 'correction', 'correction']);
  assert.equal(card.conversation.excerpts[1].responses_after, 2);
  assert.ok(card.conversation.excerpts.every(e => e.text.length <= 120));
});

test('masks secrets in the subject and the excerpts before cutting them short', () => {
  const key = `sk-ant-api03-${'a1B2'.repeat(10)}`;
  const b = new TranscriptBuilder();
  b.human(`Mets la clé ${key} dans le .env de sam@exemple.fr`);
  b.wait(5).response();
  b.wait(5).human(`Non, pas ça. ${'x'.repeat(96)} ${key} et le reste`);
  b.wait(5).response();
  const card = cardFrom(b, { promptExcerpts: 'short' });

  assert.equal(card.conversation.subject, 'Mets la clé [secret] dans le .env de [email]');
  assert.equal(card.conversation.excerpts.length, 1);
  assert.ok(card.conversation.excerpts[0].text.includes('[secret]'));
  assert.ok(!JSON.stringify(card).includes('sk-ant'));
  assert.ok(!JSON.stringify(card).includes('sam@'));
});

test('keeps no prompt text by default', () => {
  const b = new TranscriptBuilder();
  b.human('Non, pas ça : le secret est carotte-bleue');
  b.wait(5).response();
  const card = cardFrom(b);

  assert.equal(card.conversation.subject, null);
  assert.deepEqual(card.conversation.excerpts, []);
  assert.equal(card.conversation.excerpts_kept, false);
  assert.ok(!JSON.stringify(card).includes('carotte'));
});

test('keeps no prompt text at all when excerpts are turned off', () => {
  const b = new TranscriptBuilder();
  b.human('Non, pas ça : le secret est carotte-bleue');
  b.wait(5).response();
  const card = cardFrom(b, { promptExcerpts: 'none' });

  assert.equal(card.conversation.corrections, 1);
  assert.deepEqual(card.conversation.excerpts, []);
  assert.equal(card.conversation.subject, null);
  assert.equal(card.conversation.excerpts_kept, false);
  assert.ok(!JSON.stringify(card).includes('carotte'));
});

test('reports permission refusals apart from tool errors, and MCP calls per server', () => {
  const b = new TranscriptBuilder();
  b.human('Check the open tickets');
  b.wait(5).response({
    tools: [
      { id: 'a', name: 'mcp__tracker__list_issues', input: {} },
      { id: 'b', name: 'mcp__tracker__get_issue', input: {} },
      { id: 'c', name: 'Bash', input: { command: 'rm -rf build', run_in_background: true } },
      { id: 'd', name: 'Skill', input: { skill: 'kit:capture' } },
      { id: 'e', name: 'Agent', input: { subagent_type: 'explorer' } },
    ],
  });
  b.wait(1).toolResult('a', { decision: { decision: 'accept', source: 'config', reasonType: 'rule' } });
  b.wait(1).toolResult('b', { error: true, decision: { decision: 'accept', source: 'user_temporary' } });
  b.wait(1).toolResult('c', { error: true, decision: { decision: 'reject', source: 'hook', reasonType: 'hook' } });
  b.wait(1).toolResult('d').toolResult('e');
  b.wait(1).compaction({ trigger: 'auto', pre: 180000 });
  const card = cardFrom(b);

  assert.deepEqual(card.tools.mcp, { tracker: { calls: 2, errors: 1 } });
  assert.equal(card.tools.errors, 1);
  assert.equal(card.permissions.accepted, 2);
  assert.equal(card.permissions.rejected, 1);
  assert.deepEqual(card.permissions.rejected_by, { hook: 1 });
  assert.deepEqual(card.skills.launched, { 'kit:capture': 1 });
  assert.equal(card.subagents.launched, 1);
  assert.deepEqual(card.subagents.by_type, { explorer: 1 });
  assert.equal(card.commands.background, 1);
  assert.equal(card.context.compactions, 1);
  assert.equal(card.context.compactions_auto, 1);
  assert.equal(card.context.compaction_pre_tokens_max, 180000);
  assert.equal(card.brain.captures, 1);
});

test('counts brain reads and writes only under the configured brain path', () => {
  const brain = '/home/sam/second-brain';
  const b = new TranscriptBuilder();
  b.human('Note what we decided');
  b.wait(5).response({
    tools: [
      { id: 'r1', name: 'Read', input: { file_path: `${brain}/me/who-i-am.md` } },
      { id: 'r2', name: 'Grep', input: { path: `${brain}/projects`, pattern: 'x' } },
      { id: 'w1', name: 'Write', input: { file_path: `${brain}/journal/2026-03-02.md`, content: 'x' } },
      { id: 'o1', name: 'Read', input: { file_path: '/home/sam/second-brain-old/notes.md' } },
      { id: 's1', name: 'Bash', input: { command: `ls ${brain}/people` } },
      { id: 'k1', name: 'Skill', input: { skill: 'end-of-day' } },
    ],
  });
  const card = cardFrom(b, { brainPath: brain });

  assert.equal(card.brain.configured, true);
  assert.equal(card.brain.reads, 2);
  assert.equal(card.brain.writes, 1);
  assert.equal(card.brain.shell_mentions, 1);
  assert.equal(card.brain.end_of_day, true);
  assert.deepEqual(card.brain.files_read, ['me/who-i-am.md', 'projects']);
  assert.deepEqual(card.brain.files_written, ['journal/2026-03-02.md']);
  assert.equal(cardFrom(b).brain.reads, 0);
});

test('adds subagent logs to the session without mixing them into the parent counts', () => {
  const dir = makeTempDir();
  try {
    const parent = new TranscriptBuilder();
    parent.human('Explore the repo').wait(5).response({ tools: [{ id: 'ag', name: 'Agent', input: { subagent_type: 'explorer' } }] });
    const file = parent.writeTo(dir);
    const child = new TranscriptBuilder({ sessionId: parent.sessionId });
    child.headless('made-up subagent brief').wait(5).response({
      usage: { input_tokens: 7, output_tokens: 9, cache_read_input_tokens: 11, cache_creation_input_tokens: 13 },
      tools: [{ id: 'x', name: 'Read', input: {} }],
    });
    child.wait(1).toolResult('x', { error: true });
    writeSubagent(file, 'one', child, { agentType: 'explorer' });
    const card = buildCard(readSessionTrace(file));

    assert.equal(card.subagents.transcripts, 1);
    assert.equal(card.subagents.scanned, 1);
    assert.equal(card.subagents.responses, 1);
    assert.equal(card.subagents.tokens.total, 40);
    assert.equal(card.subagents.tool_errors, 1);
    assert.equal(card.tools.total, 1);
    assert.equal(card.tokens.total_with_subagents, card.tokens.total + 40);
    assert.equal(card.partial, false);
    assert.equal(buildCard(readSessionTrace(file, { subagentBudgetMs: -1 })).partial, true);
  } finally {
    removeDir(dir);
  }
});

test('skips the replayed prefix of a forked session', () => {
  const dir = makeTempDir();
  try {
    const first = new TranscriptBuilder({ sessionId: 'session-origin' });
    first.human('original prompt').wait(5).response({ usage: { output_tokens: 70 } });
    const originFile = first.writeTo(dir);

    const fork = new TranscriptBuilder({ sessionId: 'session-fork' });
    fork.raw({ type: 'derived-from', sessionId: 'session-fork', sessions: [{ id: 'session-origin', type: 'fork', via: 'made-up' }], v: 1 });
    for (const entry of first.entries) fork.raw({ ...entry, sessionId: 'session-fork' });
    fork.wait(600).human('prompt of the fork').wait(5).response({ usage: { output_tokens: 30 } });
    const forkFile = fork.writeTo(dir);

    const naive = buildCard(readSessionTrace(forkFile));
    const deduped = buildCard(readSessionTrace(forkFile, { skipUuids: readEntryUuids(originFile) }));

    assert.equal(naive.prompts.human, 2);
    assert.equal(deduped.prompts.human, 1);
    assert.equal(deduped.tokens.output, 30);
    assert.equal(deduped.lineage.replayed_entries, first.entries.length);
    assert.deepEqual(deduped.lineage.derived_from, ['session-origin']);
  } finally {
    removeDir(dir);
  }
});

test('survives broken lines, and a log without any prompt gives an empty card', () => {
  const b = new TranscriptBuilder();
  b.raw('not an object').raw({ type: 'custom-title', customTitle: 'made-up', sessionId: b.sessionId });
  const dir = makeTempDir();
  try {
    const file = b.writeTo(dir);
    const card = buildCard(readSessionTrace(file));
    assert.equal(isEmptyCard(card), true);
    assert.equal(card.time.start, null);
    const listed = listTranscripts(dir);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].session_id, b.sessionId);
    assert.deepEqual(listTranscripts(`${dir}-missing`), []);
  } finally {
    removeDir(dir);
  }
});

test('stores the working folder without the home prefix and handles Windows paths', () => {
  const b = new TranscriptBuilder({ cwd: 'C:\\Users\\sam\\work\\shop-api' });
  b.human('hello there').wait(5).response();
  const card = cardFrom(b, { tildify: p => p.replace('C:\\Users\\sam', '~') });

  assert.equal(card.project.label, 'shop-api');
  assert.equal(card.project.cwd, '~\\work\\shop-api');
  assert.ok(!JSON.stringify(card).includes('sam'));
});

test('reads the context size from the last pass and counts the helper model apart', () => {
  const b = new TranscriptBuilder();
  b.human('Plan the migration');
  b.wait(5).response({
    usage: {
      input_tokens: 30, output_tokens: 40, cache_read_input_tokens: 400, cache_creation_input_tokens: 0,
      iterations: [
        { type: 'message', input_tokens: 10, output_tokens: 15, cache_read_input_tokens: 190, cache_creation_input_tokens: 0 },
        { type: 'advisor_message', input_tokens: 5, output_tokens: 6, cache_read_input_tokens: 7, cache_creation_input_tokens: 0 },
        { type: 'message', input_tokens: 20, output_tokens: 25, cache_read_input_tokens: 210, cache_creation_input_tokens: 0 },
      ],
    },
  });
  b.entries[b.entries.length - 1].advisorModel = 'claude-helper-1';
  const card = cardFrom(b);

  assert.equal(card.context.end_tokens, 230);
  assert.equal(card.context.peak_tokens, 230);
  assert.equal(card.tokens.by_model['claude-test-1'].output, 40);
  assert.deepEqual(card.tokens.by_model['claude-helper-1'], { input: 5, output: 6, cache_read: 7, cache_creation: 0, cache_creation_1h: 0, responses: 0 });
  assert.equal(card.tokens.total, 470 + 18);
});

test('accented French wording is recognised, with composed or decomposed accents', () => {
  for (const text of ["Je t'ai déjà dit", "je n'ai pas demandé ça", 'reviens en arrière', 'défais ça', "c'est pas ça", 'encore cassé', "Je t\u2019ai demandé autre chose"]) {
    assert.equal(classifyPrompt(text).correction, true, text);
    assert.equal(classifyPrompt(text.normalize('NFD')).correction, true, `${text} (decomposed)`);
  }
  for (const text of ["c'est très bien", 'bien joué', 'génial, merci']) assert.equal(classifyPrompt(text).validation, true, text);
  assert.equal(classifyPrompt('plus précisément, le total par mois').rephrasing, true);
  assert.equal(hasVerificationCriterion('Le résultat doit répondre au critère suivant'), true);
  for (const text of ["Je te l'ai déjà dit", "Je t'avais demandé autre chose", "Tu t'es trompé de fichier", 'Pas du tout']) assert.equal(classifyPrompt(text).correction, true, text);
  assert.equal(classifyPrompt('Ajoute un bouton de recherche').correction, false);
  assert.equal(classifyPrompt('Non-régression : ajoute des tests').correction, false);
});

test('the home prefix is shortened whatever the casing of a Windows path', () => {
  const saved = process.env.TELEMETRY_BRAIN_KIT_HOME;
  process.env.TELEMETRY_BRAIN_KIT_HOME = 'C:\\Users\\Sam';
  try {
    assert.equal(tildify('c:\\users\\sam\\work\\shop-api'), '~\\work\\shop-api');
    assert.equal(tildify('C:\\Users\\Sam'), '~');
    assert.equal(tildify('C:\\Users\\Samuel\\work'), 'C:\\Users\\Samuel\\work');
  } finally {
    if (saved === undefined) delete process.env.TELEMETRY_BRAIN_KIT_HOME;
    else process.env.TELEMETRY_BRAIN_KIT_HOME = saved;
  }
});
