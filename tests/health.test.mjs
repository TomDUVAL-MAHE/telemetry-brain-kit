import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readJson, writeJson } from '../client/lib/fsx.mjs';
import {
  HOOK_ERRORS_MAX_BYTES, hookErrorsArchive, hookErrorsFile, hooksSeenFile, noteHookRun, readHookErrors, recordHookError, silentHooks,
} from '../client/lib/health.mjs';
import { buildReview } from '../client/lib/review.mjs';
import { normalizeSettings } from '../client/lib/settings.mjs';
import { makeSandbox } from './helpers/sandbox.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const HOOK = join(ROOT, 'client', 'hook.mjs');
const CLI = join(ROOT, 'client', 'cli.mjs');
const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;

let sandbox;
beforeEach(() => {
  sandbox = makeSandbox();
  sandbox.consent();
  sandbox.use();
});
afterEach(() => sandbox.cleanup());

function hook(input) {
  const result = spawnSync(process.execPath, [HOOK], { env: sandbox.childEnv, input: JSON.stringify(input), encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.stderr);
  sandbox.waitForWorker();
  return result.stdout;
}

function cli(...args) {
  return spawnSync(process.execPath, [CLI, ...args], { env: sandbox.childEnv, encoding: 'utf8', timeout: 60000 });
}

test('a hook error is journaled masked and short, and nothing is journaled without consent', () => {
  const error = Object.assign(new Error(`cannot open ${join(sandbox.home, 'notes')} with token=abcd1234efgh ${'x'.repeat(400)}`), { code: 'EACCES' });
  assert.equal(recordHookError('SessionEnd', error), true);
  const [entry] = readHookErrors(0);
  assert.equal(entry.event, 'SessionEnd');
  assert.equal(entry.code, 'EACCES');
  assert.ok(entry.message.startsWith('cannot open ~/notes with token=[secret]'), entry.message);
  assert.ok(entry.message.length <= 200);
  assert.ok(!readFileSync(hookErrorsFile(), 'utf8').includes(sandbox.home));

  sandbox.consent('refused');
  assert.equal(recordHookError('SessionEnd', new Error('later')), false);
  assert.equal(readHookErrors(0).length, 1);
});

test('the error journal rotates past its size: two files at most', () => {
  for (let i = 0; HOOK_ERRORS_MAX_BYTES * 2 + 4096 > (existsSync(hookErrorsArchive()) ? 2 : 1) * HOOK_ERRORS_MAX_BYTES && i < 2000; i++) {
    recordHookError('PreToolUse', new Error(`failure ${i} ${'y'.repeat(150)}`));
  }
  assert.ok(existsSync(hookErrorsArchive()));
  assert.ok(readFileSync(hookErrorsFile()).length <= HOOK_ERRORS_MAX_BYTES + 400);
  assert.ok(readFileSync(hookErrorsArchive()).length <= HOOK_ERRORS_MAX_BYTES + 400);
  const all = readHookErrors(0);
  assert.ok(all.length > 300);
  assert.match(all[0].message, /^failure \d+/);
});

test('a hook that fails still exits 0 and journals its error, which doctor shows', () => {
  mkdirSync(sandbox.kitDir, { recursive: true });
  writeFileSync(join(sandbox.kitDir, 'telemetry'), 'not a folder');
  assert.equal(hook({ hook_event_name: 'SessionEnd', session_id: 'session-health-0001' }), '');
  const errors = readHookErrors(0);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].event, 'SessionEnd');

  const doctor = cli('doctor', '--json');
  const check = JSON.parse(doctor.stdout).checks.find(c => c.name === 'erreurs des hooks');
  assert.equal(check.ok, false);
  assert.match(check.detail, /1 erreur sur 7 jours/);
});

test('each hook event notes when it ran, once an hour at most', () => {
  hook({ hook_event_name: 'SessionEnd', session_id: 'session-health-0002' });
  const first = readJson(hooksSeenFile());
  assert.ok(first.seen.SessionEnd);
  assert.equal(first.tracking_since, first.seen.SessionEnd);
  hook({ hook_event_name: 'SessionEnd', session_id: 'session-health-0003' });
  assert.deepEqual(readJson(hooksSeenFile()), first);

  const now = Date.parse(first.seen.SessionEnd) + 2 * HOUR_MS;
  noteHookRun('SessionEnd', { now });
  noteHookRun('NotAHookEvent', { now });
  const later = readJson(hooksSeenFile());
  assert.equal(later.seen.SessionEnd, new Date(now).toISOString());
  assert.equal(later.tracking_since, first.tracking_since);
  assert.deepEqual(Object.keys(later.seen), ['SessionEnd']);
});

test('without consent the hooks note nothing', () => {
  sandbox.consent('refused');
  hook({ hook_event_name: 'SessionEnd', session_id: 'session-health-0004' });
  assert.equal(existsSync(hooksSeenFile()), false);
});

test('a hook is silent only when active, consented and missed by sessions over three days', () => {
  const now = Date.parse('2026-12-11T12:00:00.000Z');
  const ago = days => new Date(now - days * DAY_MS).toISOString();
  const consent = { status: 'accepted', at: ago(60), since: ago(60) };
  const settings = normalizeSettings({});
  const card = (daysAgo, shell = 0) => ({ time: { end: ago(daysAgo) }, commands: { shell_calls: shell } });
  writeJson(hooksSeenFile(), { version: 1, tracking_since: ago(30), seen: { SessionStart: ago(0.5), SessionEnd: ago(10), PreToolUse: ago(10) } });

  // Sessions without shell commands since: only the end-of-session hook missed them.
  let silent = silentHooks({ settings, cards: [card(5), card(2)], consent, now });
  assert.deepEqual(silent, [{ hook: 'session-end', last_seen: ago(10), sessions_since: 2 }]);

  // A shell command in one of them: the guard and the watcher missed it too.
  silent = silentHooks({ settings, cards: [card(5, 3)], consent, now });
  assert.deepEqual(silent.map(h => h.hook), ['session-end', 'heavy-guard', 'memory-watcher']);

  // The session in progress, a week off, a hook cut, a pause or no consent: nothing to say.
  assert.deepEqual(silentHooks({ settings, cards: [card(0.01, 3)], consent, now }), []);
  assert.deepEqual(silentHooks({ settings, cards: [], consent, now }), []);
  assert.deepEqual(silentHooks({ settings: normalizeSettings({ hooks: { profile: 'minimal', disabled: ['session-end'] } }), cards: [card(5, 3)], consent, now }), []);
  assert.deepEqual(silentHooks({ settings: normalizeSettings({ enabled: false }), cards: [card(5)], consent, now }), []);
  assert.deepEqual(silentHooks({ settings, cards: [card(5)], consent: { status: 'refused' }, now }), []);

  // Counting starts with the tracking: an upgrade is not a silence.
  writeJson(hooksSeenFile(), { version: 1, tracking_since: ago(1), seen: {} });
  assert.deepEqual(silentHooks({ settings, cards: [card(5), card(2)], consent, now }), []);
});

test('doctor starts the tracking on a fresh install and finds no silent hook', () => {
  const result = cli('doctor', '--json');
  const checks = Object.fromEntries(JSON.parse(result.stdout).checks.map(c => [c.name, c]));
  assert.equal(checks['hooks muets'].ok, true);
  assert.equal(checks['erreurs des hooks'].ok, true);
  assert.ok(readJson(hooksSeenFile()).tracking_since);
});

test('the weekly review flags an MCP server that fails past the documented threshold', () => {
  const card = mcp => ({
    time: { date: '2026-03-02' }, project: { label: 'shop-api' }, prompts: { human: 4 },
    conversation: { corrections: 0, excerpts: [], subject: null, excerpts_kept: true },
    skills: { launched: {} }, tools: { by_name: {}, mcp }, permissions: { rejected_by: {} },
    commands: { heavy: 0 }, context: { peak_tokens: 1000, compactions: 0 },
  });
  const review = buildReview({
    weekCards: [
      card({ tracker: { calls: 6, errors: 2 }, wiki: { calls: 30, errors: 2 }, chat: { calls: 4, errors: 3 } }),
      card({ tracker: { calls: 6, errors: 2 } }),
    ],
    window: { days: 7 },
  });
  const finding = review.findings.find(f => f.kind === 'mcp_failing');
  assert.deepEqual(finding.evidence.servers, [{ server: 'tracker', calls: 12, errors: 4, error_rate_pct: 33.3 }]);
  assert.deepEqual(finding.evidence.threshold, { min_calls: 10, min_errors: 3, error_rate_pct: 20 });
  assert.equal(buildReview({ weekCards: [card({ wiki: { calls: 30, errors: 2 } })], window: { days: 7 } }).findings.length, 0);
});
