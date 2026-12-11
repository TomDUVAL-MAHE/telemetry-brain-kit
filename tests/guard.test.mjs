import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { decide } from '../client/guard/guard.mjs';
import { normalizeSettings } from '../client/lib/settings.mjs';
import { makeTempDir, removeDir } from './helpers/transcript.mjs';

const NOW = Date.parse('2026-03-02T12:00:00.000Z');
const SCRIPTS = { test: 'jest', build: 'tsc -p .', dev: 'vite', lint: 'eslint .' };
const readScript = (dir, name) => SCRIPTS[name] ?? null;

let stateDir;
beforeEach(() => { stateDir = makeTempDir(); });
afterEach(() => removeDir(stateDir));

function makeTable(rows) {
  return new Map(rows.map(row => [row.pid, { started: `start-${row.pid}`, elapsed_s: 60, stopped: false, ...row }]));
}

const BASE_ROWS = [
  { pid: 1, ppid: 0, command: '/sbin/init' },
  { pid: 100, ppid: 1, command: 'claude' },
  { pid: 101, ppid: 100, command: '/bin/bash -c node hook.mjs' },
  { pid: 200, ppid: 1, command: 'claude --resume session-000002' },
  { pid: 201, ppid: 200, command: '/bin/bash -c sleep 100' },
];

function deps(extraRows = [], overrides = {}) {
  const table = makeTable([...BASE_ROWS, ...extraRows]);
  return {
    settings: normalizeSettings({}),
    stateDir,
    listProcesses: () => table,
    readScript,
    now: NOW,
    hookParentPid: 100,
    ...overrides,
  };
}

function input(command, overrides = {}) {
  return {
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command },
    cwd: '/home/sam/work/shop-api',
    session_id: 'session-000001',
    ...overrides,
  };
}

const reasonOf = out => out && out.hookSpecificOutput.permissionDecisionReason;
const readLog = () => readFileSync(join(stateDir, 'guard-log.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
const writeStops = stops => writeFileSync(join(stateDir, 'watcher-stops.json'), JSON.stringify({ stops }));
const readStops = () => JSON.parse(readFileSync(join(stateDir, 'watcher-stops.json'), 'utf8')).stops;

test('rule A denies an uncapped runner and gives the corrected command', () => {
  const out = decide(input('npx jest --ci 2>&1 | tail -20'), deps());
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  const reason = reasonOf(out);
  assert.match(reason, /jest/);
  assert.match(reason, /mémoire/);
  assert.ok(reason.includes('npx jest --ci 2>&1 --maxWorkers=2 | tail -20'));
  assert.ok(!reason.includes('\u2014'));
});

test('rule A uses max_workers from the settings', () => {
  const out = decide(input('npm test'), deps([], { settings: normalizeSettings({ heavy_guard: { max_workers: 3 } }) }));
  assert.ok(reasonOf(out).includes('npm test -- --maxWorkers=3'));
});

test('a capped runner with no other heavy command passes', () => {
  assert.equal(decide(input('npx jest --maxWorkers=2'), deps()), null);
});

test('rule B denies while a heavy process lives under another session', () => {
  const out = decide(input('npm run build'), deps([
    { pid: 202, ppid: 201, command: 'npm run build', elapsed_s: 125 },
    { pid: 203, ppid: 202, command: 'node /home/sam/work/web/node_modules/.bin/tsc -p .' },
  ]));
  const reason = reasonOf(out);
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.ok(reason.includes('`npm run build`'));
  assert.ok(reason.includes('il y a 2 min'));
  assert.ok(!reason.includes('suspendue'));
  assert.match(reason, /ni build, ni test, ni installation/);
  assert.match(reason, /plus tard/);
});

test('rule B quotes a long command shortened to 90 characters', () => {
  const long = `cargo build --release ${'--features extra '.repeat(10)}`.trim();
  const reason = reasonOf(decide(input('cargo test'), deps([{ pid: 202, ppid: 201, command: long }])));
  const quoted = /`([^`]+)`/.exec(reason)[1];
  assert.equal(quoted.length, 90);
  assert.ok(quoted.endsWith('…'));
});

test('a suspended occupant is reported as suspended', () => {
  const reason = reasonOf(decide(input('npm ci'), deps([{ pid: 202, ppid: 201, command: 'cargo test', stopped: true }])));
  assert.match(reason, /actuellement suspendue/);
});

test('a heavy process outside any session does not block', () => {
  assert.equal(decide(input('npm run build'), deps([{ pid: 300, ppid: 1, command: 'npm run build' }])), null);
});

test('dev servers, watch modes and shells that mention a build do not block', () => {
  const rows = [
    { pid: 202, ppid: 201, command: 'npm run dev' },
    { pid: 203, ppid: 202, command: 'node /home/sam/work/web/node_modules/.bin/vite' },
    { pid: 204, ppid: 201, command: 'node node_modules/.bin/tsc --watch' },
    { pid: 205, ppid: 201, command: 'npx vitest watch' },
    { pid: 206, ppid: 201, command: '/bin/bash -c npm run build && npm run dev' },
  ];
  assert.equal(decide(input('npm run build'), deps(rows)), null);
});

test('the hook own ancestry is ignored', () => {
  const rows = [{ pid: 150, ppid: 100, command: 'cargo build' }, { pid: 151, ppid: 150, command: 'node hook.mjs' }];
  assert.equal(decide(input('npm run build'), deps(rows, { hookParentPid: 151 })), null);
});

test('a reservation keeps no secret from the command it quotes', () => {
  assert.equal(decide(input('API_TOKEN=abc123secret npm run build'), deps()), null);
  const saved = JSON.parse(readFileSync(join(stateDir, 'heavy-reservations.json'), 'utf8')).reservations;
  assert.equal(saved[0].command, 'API_TOKEN=[secret] npm run build');
});

test('reservations stop two sessions starting at the same moment', () => {
  assert.equal(decide(input('npm run build'), deps()), null);
  const saved = JSON.parse(readFileSync(join(stateDir, 'heavy-reservations.json'), 'utf8')).reservations;
  assert.deepEqual(saved, [{ session_id: 'session-000001', when: new Date(NOW).toISOString(), command: 'npm run build' }]);

  const other = decide(input('cargo test', { session_id: 'session-000002' }), deps([], { hookParentPid: 201, now: NOW + 5000 }));
  assert.equal(other.hookSpecificOutput.permissionDecision, 'deny');
  assert.ok(reasonOf(other).includes('`npm run build`'));
  assert.match(reasonOf(other), /réservée par une autre session il y a 5 s/);

  const later = decide(input('cargo test', { session_id: 'session-000002' }), deps([], { hookParentPid: 201, now: NOW + 31000 }));
  assert.equal(later, null);
});

test('a session is never blocked by its own reservation', () => {
  assert.equal(decide(input('npm run build'), deps()), null);
  assert.equal(decide(input('npm test -- --maxWorkers=2'), deps([], { now: NOW + 1000 })), null);
});

test('max_heavy 0 turns rule B off', () => {
  const settings = normalizeSettings({ heavy_guard: { max_heavy: 0 } });
  assert.equal(decide(input('npm run build'), deps([{ pid: 202, ppid: 201, command: 'cargo build' }], { settings })), null);
  assert.equal(existsSync(join(stateDir, 'heavy-reservations.json')), false);
});

test('max_heavy above 1 lets that many heavy commands run', () => {
  const settings = normalizeSettings({ heavy_guard: { max_heavy: 2 } });
  assert.equal(decide(input('npm run build'), deps([{ pid: 202, ppid: 201, command: 'cargo build' }], { settings })), null);
  const out = decide(input('npm run build'), deps([
    { pid: 202, ppid: 201, command: 'cargo build' },
    { pid: 203, ppid: 201, command: 'go test ./...' },
  ], { settings }));
  assert.match(reasonOf(out), /Au plus 2 commandes lourdes/);
});

test('enabled false turns both rules off', () => {
  const settings = normalizeSettings({ heavy_guard: { enabled: false } });
  assert.equal(decide(input('npx jest'), deps([], { settings })), null);
  assert.equal(decide(input('npm run build'), deps([{ pid: 202, ppid: 201, command: 'cargo build' }], { settings })), null);
});

test('the notice goes to the right session only, once, and keeps the others', () => {
  writeStops([
    { session_pid: 100, session_started: 'start-100', command: 'npx vitest run', minutes: 5, when: '2026-03-02T11:58:00.000Z' },
    { session_pid: 200, session_started: 'start-200', command: 'cargo test', minutes: 5, when: '2026-03-02T11:58:00.000Z' },
    { session_pid: 100, session_started: 'start-old', command: 'npm run build', minutes: 5, when: '2026-03-01T11:58:00.000Z' },
  ]);
  const out = decide(input('git status', { hook_event_name: 'PostToolUse' }), deps());
  assert.equal(out.hookSpecificOutput.hookEventName, 'PostToolUse');
  const notice = out.hookSpecificOutput.additionalContext;
  assert.match(notice, /^<telemetry-brain-kit-memory>/);
  assert.match(notice, /<\/telemetry-brain-kit-memory>$/);
  assert.ok(notice.includes('`npx vitest run`'));
  assert.ok(!notice.includes('cargo test'));
  assert.ok(!notice.includes('npm run build'));
  assert.match(notice, /budget mémoire/);
  assert.match(notice, /pas un défaut du code/);
  assert.match(notice, /une ligne/);
  assert.match(notice, /--maxWorkers=2/);
  assert.ok(!notice.includes('\u2014'));
  assert.deepEqual(readStops().map(s => s.command), ['cargo test', 'npm run build']);
  assert.equal(decide(input('git status', { hook_event_name: 'PostToolUse' }), deps()), null);
});

test('the notice is also delivered on PreToolUse and PostToolUseFailure', () => {
  writeStops([{ session_pid: 100, session_started: 'start-100', command: 'npx jest', minutes: 5, when: '2026-03-02T11:58:00.000Z' }]);
  const pre = decide(input('ls'), deps());
  assert.equal(pre.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.match(pre.hookSpecificOutput.additionalContext, /`npx jest`/);
  writeStops([{ session_pid: 100, session_started: 'start-100', command: 'npx jest', minutes: 5, when: '2026-03-02T11:58:00.000Z' }]);
  const failure = decide(input('ls', { hook_event_name: 'PostToolUseFailure' }), deps());
  assert.equal(failure.hookSpecificOutput.hookEventName, 'PostToolUseFailure');
});

test('the notice is appended to a denial', () => {
  writeStops([{ session_pid: 100, session_started: 'start-100', command: 'npm run build', minutes: 5, when: '2026-03-02T11:58:00.000Z' }]);
  const out = decide(input('npx jest'), deps());
  const reason = reasonOf(out);
  assert.ok(reason.includes('npx jest --maxWorkers=2'));
  assert.ok(reason.indexOf('<telemetry-brain-kit-memory>') > reason.indexOf('npx jest --maxWorkers=2'));
  assert.equal(out.hookSpecificOutput.additionalContext, undefined);
  assert.deepEqual(readStops(), []);
});

test('the notice is still relayed when the guard is disabled', () => {
  writeStops([{ session_pid: 100, session_started: 'start-100', command: 'npx jest', minutes: 5, when: '2026-03-02T11:58:00.000Z' }]);
  const out = decide(input('npx jest'), deps([], { settings: normalizeSettings({ heavy_guard: { enabled: false } }) }));
  assert.match(out.hookSpecificOutput.additionalContext, /telemetry-brain-kit-memory/);
});

test('without a stops file no process is listed', () => {
  let calls = 0;
  const listProcesses = () => {
    calls++;
    return new Map();
  };
  assert.equal(decide(input('ls', { hook_event_name: 'PostToolUse' }), deps([], { listProcesses })), null);
  writeFileSync(join(stateDir, 'watcher-stops.json'), JSON.stringify({ stops: [] }));
  assert.equal(decide(input('ls', { hook_event_name: 'PostToolUse' }), deps([], { listProcesses })), null);
  assert.equal(calls, 0);
});

test('the guard log records names only', () => {
  decide(input('npx jest /home/sam/work/shop-api/src --ci'), deps());
  decide(input('cd /home/sam/work/shop-api && npm run build'), deps([{ pid: 202, ppid: 201, command: 'cargo build' }]));
  const lines = readLog();
  assert.deepEqual(lines, [
    { when: new Date(NOW).toISOString(), rule: 'workers', program: 'jest', script: null },
    { when: new Date(NOW).toISOString(), rule: 'heavy', program: 'npm', script: 'build' },
  ]);
  const raw = readFileSync(join(stateDir, 'guard-log.jsonl'), 'utf8');
  assert.ok(!raw.includes('/home/sam'));
  assert.ok(!raw.includes('--ci'));
});

test('an internal error gives no opinion', () => {
  const failing = () => { throw new Error('boom'); };
  assert.equal(decide(input('npm test'), deps([], { readScript: failing })), null);
  assert.equal(decide(input('npm run build'), deps([], { listProcesses: failing })), null);
  writeStops([{ session_pid: 100, session_started: 'start-100', command: 'npx jest', minutes: 5, when: '2026-03-02T11:58:00.000Z' }]);
  assert.equal(decide(input('ls', { hook_event_name: 'PostToolUse' }), deps([], { listProcesses: failing })), null);
  assert.equal(decide(null, deps()), null);
});

test('tools other than Bash and PowerShell are ignored', () => {
  writeStops([{ session_pid: 100, session_started: 'start-100', command: 'npx jest', minutes: 5, when: '2026-03-02T11:58:00.000Z' }]);
  assert.equal(decide(input('npx jest', { tool_name: 'Read' }), deps()), null);
  assert.equal(readStops().length, 1);
  const ps = decide(input('npx.cmd jest', { tool_name: 'PowerShell', cwd: 'C:\\work\\app' }), deps());
  assert.ok(reasonOf(ps).includes('npx.cmd jest --maxWorkers=2'));
});

test('with the memory-watcher hook cut, notices stay where they are and a denial carries none', () => {
  writeStops([{ session_pid: 100, session_started: 'start-100', command: 'npm run build', minutes: 5, when: '2026-03-02T11:58:00.000Z' }]);
  assert.equal(decide(input('git status', { hook_event_name: 'PostToolUse' }), deps([], { notices: false })), null);
  const reason = reasonOf(decide(input('npx jest'), deps([], { notices: false })));
  assert.ok(reason.includes('npx jest --maxWorkers=2'));
  assert.ok(!reason.includes('<telemetry-brain-kit-memory>'));
  assert.equal(readStops().length, 1);
});
