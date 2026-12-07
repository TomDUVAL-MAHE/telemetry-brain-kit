import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { decide } from '../client/guard/guard.mjs';
import { normalizeSettings } from '../client/lib/settings.mjs';
import { createWatcher, extractCommand, localDay, stopNotification } from '../client/watcher/core.mjs';
import { makeTempDir, removeDir } from './helpers/transcript.mjs';

const GB = 1024 ** 3;
const T0 = Date.parse('2026-03-02T12:00:00.000Z');
const SNAPSHOT = '/home/sam/.claude/shell-snapshots/snapshot-zsh-000001.sh';
const shellCommand = command => `/bin/zsh -c source ${SNAPSHOT} && eval '${command}' \\< /dev/null && pwd -P >| /tmp/sam-cwd`;

let stateDir;
beforeEach(() => { stateDir = makeTempDir('tbk-watcher-'); });
afterEach(() => removeDir(stateDir));

function proc(pid, ppid, command, extra = {}) {
  return { pid, ppid, command, started: `Mon Mar  2 10:00:${String(pid % 60).padStart(2, '0')} 2026`, elapsed_s: 600, stopped: false, ...extra };
}

const BASE = [
  proc(1, 0, '/sbin/launchd'),
  proc(100, 1, '/opt/sam/Assistant.app/Contents/Helpers/launcher /opt/sam/assistant/bin/claude --resume'),
  proc(101, 100, '/opt/sam/assistant/bin/claude --resume session-000001'),
  proc(110, 101, shellCommand('npm run build')),
  proc(111, 110, 'node /home/sam/work/shop-api/node_modules/.bin/tsc -p .'),
  proc(120, 101, 'node /home/sam/mcp/files-server.js'),
  proc(130, 110, 'claude -p review'),
  proc(131, 130, shellCommand('npm test')),
  proc(132, 131, 'node /home/sam/work/shop-api/node_modules/.bin/jest'),
  proc(200, 1, 'claude', { elapsed_s: 300 }),
  proc(210, 200, shellCommand('npx vitest run')),
  proc(211, 210, 'node /home/sam/work/blog/node_modules/.bin/vitest run'),
  proc(300, 1, '/usr/bin/python3 /home/sam/tools/server.py'),
];

function fakeSystem({ rows = BASE, level = 'normal', sizes = {}, cwd = {}, platform = 'darwin' } = {}) {
  const sys = {
    platform,
    canSuspend: platform !== 'win32',
    table: new Map(rows.map(r => [r.pid, { ...r }])),
    level,
    sizes: new Map(Object.entries(sizes).map(([pid, gb]) => [Number(pid), gb * GB])),
    cwd: new Map(Object.entries({ 101: '/home/sam/work/shop-api', 200: '/home/sam/work/blog', ...cwd }).map(([p, c]) => [Number(p), c])),
    signals: [],
    notes: [],
    onSignal: null,
    listProcesses: () => new Map([...sys.table].map(([pid, row]) => [pid, { ...row }])),
    pressure: () => ({ level: sys.level, detail: 'fake' }),
    footprints: pids => new Map(pids.filter(pid => sys.sizes.has(pid)).map(pid => [pid, sys.sizes.get(pid)])),
    cwdOf: pid => sys.cwd.get(pid) ?? null,
    notify: text => sys.notes.push(text),
    add: (...list) => list.forEach(r => sys.table.set(r.pid, { ...r })),
    remove: (...pids) => pids.forEach(pid => sys.table.delete(pid)),
    of: kind => sys.signals.filter(s => s.kind === kind).map(s => s.pid),
    clear: () => { sys.signals.length = 0; },
  };
  for (const kind of ['suspend', 'resume', 'terminate', 'kill']) {
    sys[kind] = pid => {
      if (sys.onSignal) sys.onSignal(kind, pid);
      sys.signals.push({ kind, pid });
      if (kind === 'kill') sys.table.delete(pid);
      return true;
    };
  }
  return sys;
}

function setup(options = {}, watcherOptions = {}, settings = {}) {
  const sys = fakeSystem(options);
  let clock = T0;
  const lines = [];
  const config = { memory_watcher: { budget_gb: 5, resume_after: 3, stop_after_min: 5, priorities: ['shop-api', 'blog'], ...settings } };
  const make = () => createWatcher({
    system: sys,
    readSettings: () => normalizeSettings(config),
    stateDir,
    now: () => clock,
    log: line => lines.push(line),
    selfPid: 999,
    ...watcherOptions,
  });
  const watcher = make();
  return {
    sys,
    watcher,
    make,
    lines,
    config,
    step(seconds = 10) {
      clock += seconds * 1000;
      return watcher.sample();
    },
    tickOnly(seconds) { clock += seconds * 1000; },
  };
}

const readState = () => JSON.parse(readFileSync(join(stateDir, 'watcher-state.json'), 'utf8'));
const readStops = () => JSON.parse(readFileSync(join(stateDir, 'watcher-stops.json'), 'utf8')).stops;
const logText = () => (existsSync(join(stateDir, 'watcher.log')) ? readFileSync(join(stateDir, 'watcher.log'), 'utf8') : '');

test('detection: the launcher is not a session, nested assistants and servers stay untouched', () => {
  const t = setup({ level: 'warn', sizes: { 101: 1, 111: 6, 200: 1 } });
  const status = t.watcher.status();
  assert.deepEqual(status.sessions.map(s => s.pid), [101, 200]);
  const first = status.sessions[0];
  assert.equal(first.footprint_mb, 7 * 1024);
  assert.equal(first.suspendable, 2);
  t.step();
  assert.deepEqual(t.sys.of('suspend'), [110, 111]);
  for (const pid of [100, 101, 120, 130, 131, 132, 200, 210, 211, 300]) assert.ok(!t.sys.of('suspend').includes(pid), `pid ${pid}`);
});

test('detection: the watcher, its ancestors and its descendants are protected', () => {
  const rows = [...BASE, proc(140, 101, shellCommand('npm run lint')), proc(999, 110, 'node /opt/sam/kit/client/watcher/daemon.mjs run'), proc(1000, 999, 'ps -ax')];
  const t = setup({ rows, level: 'warn', sizes: { 111: 6 } });
  t.step();
  assert.deepEqual(t.sys.of('suspend'), [140]);
});

test('detection: sessions outside the scope allowlist are invisible', () => {
  const t = setup({ level: 'warn', sizes: { 111: 6, 211: 6 } }, { scopePids: [200] });
  assert.deepEqual(t.watcher.status().sessions.map(s => s.pid), [200]);
  t.step();
  assert.deepEqual(t.sys.of('suspend'), [210, 211]);
});

test('rule 1: over budget under normal pressure is logged once per overrun, nothing suspended', () => {
  const t = setup({ sizes: { 111: 6 } });
  t.step();
  t.step();
  t.step();
  assert.equal(t.sys.signals.length, 0);
  assert.equal(logText().match(/over budget/g).length, 1);
  t.sys.sizes.set(111, 1 * GB);
  t.step();
  t.sys.sizes.set(111, 7 * GB);
  t.step();
  assert.equal(logText().match(/over budget/g).length, 2);
});

test('rule 2: twenty warn samples never suspend a session under budget', () => {
  const t = setup({ level: 'warn', sizes: { 111: 6, 211: 2 } });
  for (let i = 0; i < 20; i++) t.step();
  assert.deepEqual(t.sys.of('suspend'), [110, 111]);
  assert.ok(!t.sys.of('resume').length);
});

test('rule 2: the top-priority session is suspended too when over budget', () => {
  const t = setup({ level: 'warn', sizes: { 111: 6, 211: 6 } });
  t.step();
  assert.deepEqual(t.sys.of('suspend').sort(), [110, 111, 210, 211]);
});

test('rule 3: critical adds exactly one under-budget session, never the top one, with handover and back to warn', () => {
  const rows = [...BASE, proc(400, 1, 'claude'), proc(410, 400, shellCommand('cargo build')), proc(411, 410, 'cargo build')];
  const t = setup({ rows, level: 'critical', sizes: { 111: 1, 211: 1, 411: 1 }, cwd: { 400: '/home/sam/work/notes' } }, {}, { priorities: ['shop-api', 'blog', 'notes'] });
  t.step();
  assert.deepEqual(t.sys.of('suspend'), [410, 411]);
  t.step();
  t.step();
  assert.deepEqual(t.sys.of('suspend'), [410, 411]);
  t.sys.add(proc(500, 1, 'claude', { elapsed_s: 5 }), proc(510, 500, shellCommand('make')), proc(511, 510, 'make all'));
  t.sys.cwd.set(500, '/home/sam/work/scratch');
  t.sys.clear();
  t.step();
  assert.deepEqual(t.sys.of('resume'), [410, 411]);
  assert.deepEqual(t.sys.of('suspend'), [510, 511]);
  t.sys.clear();
  t.sys.level = 'warn';
  t.step();
  assert.deepEqual(t.sys.of('resume'), [510, 511]);
  assert.deepEqual(t.sys.of('suspend'), []);
});

test('rule 3: the top-priority session is never the extra one', () => {
  const rows = BASE.filter(r => ![200, 210, 211].includes(r.pid));
  const t = setup({ rows, level: 'critical', sizes: { 111: 1 } });
  t.step();
  assert.deepEqual(t.sys.signals, []);
});

test('rule 3: over-budget sessions plus one extra under critical', () => {
  const rows = [...BASE, proc(400, 1, 'claude'), proc(410, 400, shellCommand('cargo build'))];
  const t = setup({ rows, level: 'critical', sizes: { 111: 6, 211: 1, 410: 1 }, cwd: { 400: '/home/sam/work/notes' } }, {}, { priorities: ['shop-api', 'blog', 'notes'] });
  t.step();
  assert.deepEqual(t.sys.of('suspend').sort((a, b) => a - b), [110, 111, 410]);
  assert.deepEqual(readState().sessions.map(s => s.reason), ['over_budget', null, 'critical']);
});

test('rule 4: a session back under budget is resumed at once under warn', () => {
  const t = setup({ level: 'warn', sizes: { 111: 6 } });
  t.step();
  t.sys.sizes.set(111, 1 * GB);
  t.step();
  assert.deepEqual(t.sys.of('resume'), [110, 111]);
});

test('rule 5: new processes join an over-budget suspension, not a critical one', () => {
  const rows = [...BASE, proc(400, 1, 'claude'), proc(410, 400, shellCommand('cargo build'))];
  const t = setup({ rows, level: 'critical', sizes: { 111: 6, 211: 1, 410: 1 }, cwd: { 400: '/home/sam/work/notes' } }, {}, { priorities: ['shop-api', 'blog', 'notes'] });
  t.step();
  t.sys.clear();
  t.sys.add(proc(150, 101, shellCommand('npm run dev')), proc(420, 400, shellCommand('cargo test')));
  t.step();
  assert.deepEqual(t.sys.of('suspend'), [150]);
});

test('rule 1 hysteresis: one session resumed after resume_after normal samples, top priority first', () => {
  const t = setup({ level: 'warn', sizes: { 111: 6, 211: 6 } });
  t.step();
  t.sys.level = 'normal';
  t.sys.clear();
  t.step();
  t.step();
  assert.deepEqual(t.sys.of('resume'), []);
  t.step();
  assert.deepEqual(t.sys.of('resume'), [110, 111]);
  t.step();
  t.step();
  assert.deepEqual(t.sys.of('resume'), [110, 111]);
  t.step();
  assert.deepEqual(t.sys.of('resume'), [110, 111, 210, 211]);
  assert.deepEqual(t.sys.of('suspend'), []);
});

test('rule 6: stop at the bound writes the notice first, children first, then force-kills the rest', () => {
  const t = setup({ level: 'warn', sizes: { 111: 6 } }, {}, { stop_after_min: 1 });
  t.step();
  t.sys.onSignal = kind => {
    if (kind === 'terminate') assert.equal(readStops().length, 1);
  };
  for (let i = 0; i < 5; i++) t.step();
  assert.deepEqual(t.sys.of('terminate'), []);
  t.step();
  const after = t.sys.signals.slice(2);
  assert.deepEqual(after.filter(s => s.kind !== 'suspend'), [
    { kind: 'terminate', pid: 111 }, { kind: 'resume', pid: 111 },
    { kind: 'terminate', pid: 110 }, { kind: 'resume', pid: 110 },
  ]);
  assert.equal(t.sys.notes.length, 1);
  assert.match(t.sys.notes[0], /^Commande lourde de shop-api arrêtée : .* depuis 1 min\./);
  const [stop] = readStops();
  assert.deepEqual({ ...stop, when: undefined }, {
    session_pid: 101, session_started: BASE.find(r => r.pid === 101).started, command: 'npm run build', minutes: 1, when: undefined,
  });
  for (const pid of [130, 131, 132]) assert.ok(!t.sys.signals.some(s => s.pid === pid), `nested ${pid}`);
  t.sys.add(proc(114, 110, 'node /home/sam/work/shop-api/worker.js'));
  t.sys.clear();
  t.step(3);
  assert.deepEqual(t.sys.of('kill'), []);
  t.step(3);
  assert.deepEqual(t.sys.of('kill'), [114, 111, 110]);
  assert.equal(t.sys.notes.length, 1);
  assert.deepEqual(t.sys.of('suspend'), []);
});

test('rule 6: the stop notice is the one the guard relays to the session', () => {
  const t = setup({ level: 'warn', sizes: { 111: 6 } }, {}, { stop_after_min: 1 });
  for (let i = 0; i < 8; i++) t.step();
  const out = decide(
    { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'ls' }, session_id: 'session-000001' },
    { settings: normalizeSettings({}), stateDir, listProcesses: () => t.sys.listProcesses(), hookParentPid: 101, now: T0 },
  );
  assert.match(out.hookSpecificOutput.additionalContext, /npm run build/);
});

test('rule 6: suspended time accumulates across a resume and never decreases', () => {
  const t = setup({ level: 'warn', sizes: { 111: 6 } }, {}, { stop_after_min: 1 });
  t.step();
  t.step(30);
  t.sys.sizes.set(111, 1 * GB);
  t.step(10);
  assert.equal(readState().frozen[`110:${BASE.find(r => r.pid === 110).started}`].seconds, 40);
  t.step(100);
  t.sys.sizes.set(111, 6 * GB);
  t.step(10);
  t.step(10);
  assert.deepEqual(t.sys.of('terminate'), []);
  t.step(10);
  assert.deepEqual(t.sys.of('terminate'), [111, 110]);
});

test('rule 6: a descendant born after the suspension is stopped with its shell', () => {
  const rows = [...BASE, proc(400, 1, 'claude'), proc(410, 400, shellCommand('cargo build'))];
  const t = setup({ rows, level: 'critical', sizes: { 111: 1, 211: 1, 410: 1 }, cwd: { 400: '/home/sam/work/notes' } }, {}, { stop_after_min: 1, priorities: ['shop-api', 'blog', 'notes'] });
  t.step();
  t.sys.add(proc(412, 410, 'cargo build --release'));
  for (let i = 0; i < 6; i++) t.step();
  assert.deepEqual(t.sys.of('terminate'), [412, 410]);
});

test('rule 6: a reused pid is never stopped', () => {
  const t = setup({ level: 'warn', sizes: { 111: 6 } }, {}, { stop_after_min: 1 });
  t.step();
  t.sys.add({ ...BASE.find(r => r.pid === 111), ppid: 1, started: 'Mon Mar  2 11:59:00 2026', command: 'vim notes.txt' });
  t.sys.sizes.set(110, 6 * GB);
  for (let i = 0; i < 8; i++) t.step();
  assert.ok(!t.sys.signals.some(s => s.pid === 111 && s.kind !== 'suspend'));
  assert.match(logText(), /identity mismatch: pid 111/);
});

test('rule 6: the forced kill spares nested assistants even when the session root is gone', () => {
  const t = setup({ level: 'warn', sizes: { 111: 6 } }, {}, { stop_after_min: 1 });
  for (let i = 0; i < 7; i++) t.step();
  assert.deepEqual(t.sys.of('terminate'), [111, 110]);
  t.sys.remove(101);
  t.sys.clear();
  t.step(6);
  assert.deepEqual(t.sys.of('kill'), [111, 110]);
  for (const pid of [130, 131, 132]) assert.ok(!t.sys.signals.some(s => s.pid === pid), `nested ${pid}`);
});

test('rule 6: a pid reused between the terminate and the forced kill is left alone', () => {
  const t = setup({ level: 'warn', sizes: { 111: 6 } }, {}, { stop_after_min: 1 });
  for (let i = 0; i < 7; i++) t.step();
  t.sys.add(proc(110, 1, 'vim a.txt', { started: 'Mon Mar  2 12:30:00 2026' }), proc(111, 1, 'vim b.txt', { started: 'Mon Mar  2 12:30:01 2026' }));
  t.sys.clear();
  t.step(6);
  assert.deepEqual(t.sys.of('kill'), []);
  assert.match(logText(), /identity mismatch: pid 11[01] is no longer the stopped process/);
});

test('rule 6: stop_after_min 0 never stops', () => {
  const t = setup({ level: 'warn', sizes: { 111: 6 } }, {}, { stop_after_min: 0 });
  for (let i = 0; i < 100; i++) t.step();
  assert.deepEqual(t.sys.of('terminate'), []);
  assert.deepEqual(t.sys.of('kill'), []);
});

test('rule 6: under normal pressure a session at its bound is resumed instead of stopped', () => {
  const t = setup({ level: 'warn', sizes: { 111: 6 } }, {}, { stop_after_min: 1, resume_after: 50 });
  t.step();
  t.step(50);
  t.sys.level = 'normal';
  t.sys.clear();
  t.step(20);
  assert.deepEqual(t.sys.of('terminate'), []);
  assert.deepEqual(t.sys.of('resume'), [110, 111]);
  assert.ok(!existsSync(join(stateDir, 'watcher-stops.json')));
});

test('rule 7: state is written before the suspend signal, a changed process is never resumed', () => {
  const t = setup({ level: 'warn', sizes: { 111: 6 } });
  t.sys.onSignal = (kind, pid) => {
    if (kind === 'suspend') assert.ok(readState().sessions[0].suspended.some(p => p.pid === pid));
  };
  t.step();
  const state = readState().sessions[0].suspended;
  assert.deepEqual(state.map(p => [p.pid, p.shell]), [[110, 110], [111, 110]]);
  assert.equal(state[1].command, BASE.find(r => r.pid === 111).command);
  t.sys.add({ ...BASE.find(r => r.pid === 111), command: 'node other.js' });
  t.sys.sizes.set(111, 1 * GB);
  t.step();
  assert.deepEqual(t.sys.of('resume'), [110]);
  assert.match(logText(), /identity mismatch: pid 111/);
});

test('rule 8: startup resumes what a previous run left suspended', () => {
  const first = setup({ level: 'warn', sizes: { 111: 6 } });
  first.step();
  const second = setup({ level: 'warn', sizes: { 111: 6 } });
  assert.equal(second.watcher.suspendedCount(), 2);
  second.watcher.resumeAll('startup');
  assert.deepEqual(second.sys.of('resume'), [110, 111]);
  assert.equal(readState().sessions.length, 0);
});

test('rule 8: leftovers of a closed session are resumed at the next sample', () => {
  const t = setup({ level: 'warn', sizes: { 111: 6 } });
  t.step();
  t.sys.remove(101);
  t.step();
  assert.deepEqual(t.sys.of('resume'), [110, 111]);
});

test('rule 8: resumeAll resumes every suspended session', () => {
  const t = setup({ level: 'warn', sizes: { 111: 6, 211: 6 } });
  t.step();
  t.watcher.resumeAll('signal');
  assert.deepEqual(t.sys.of('resume').sort(), [110, 111, 210, 211]);
  assert.equal(t.watcher.suspendedCount(), 0);
});

test('rule 9: the loop exits when paused, turned off, or idle for 30 samples', () => {
  const paused = setup({ level: 'warn', sizes: { 111: 6 } });
  paused.step();
  paused.config.enabled = false;
  const out = paused.step();
  assert.equal(out.exit, true);
  assert.equal(out.reason, 'paused');
  assert.deepEqual(paused.sys.of('resume'), [110, 111]);

  const off = setup();
  off.config.memory_watcher.enabled = false;
  assert.equal(off.step().exit, true);

  const idle = setup({ rows: [proc(1, 0, '/sbin/init'), proc(300, 1, 'python3 server.py')] });
  for (let i = 0; i < 29; i++) assert.equal(idle.step().exit, false);
  assert.equal(idle.step().reason, 'idle');
});

test('dry run sends nothing and writes nothing', () => {
  const t = setup({ level: 'warn', sizes: { 111: 6 } }, { dryRun: true }, { stop_after_min: 1 });
  for (let i = 0; i < 10; i++) t.step();
  assert.deepEqual(t.sys.signals, []);
  assert.deepEqual(t.sys.notes, []);
  assert.deepEqual(readdirSync(stateDir), []);
  assert.ok(t.lines.some(line => line.includes('[dry-run] suspend pid 110')));
});

test('unknown pressure counts as normal, unknown footprints suspend nothing', () => {
  const t = setup({ level: 'warn', sizes: { 111: 6 } });
  t.sys.pressure = () => { throw new Error('unreadable'); };
  t.step();
  t.sys.pressure = () => ({ level: 'strange' });
  t.step();
  assert.deepEqual(t.sys.signals, []);
  const u = setup({ level: 'critical', sizes: {} });
  u.step();
  assert.deepEqual(u.sys.signals, []);
});

test('an unreadable process table skips the sample and keeps the state', () => {
  const t = setup({ level: 'warn', sizes: { 111: 6 } });
  t.step();
  t.sys.listProcesses = () => new Map();
  for (let i = 0; i < 40; i++) assert.equal(t.step().exit, false);
  assert.equal(t.watcher.suspendedCount(), 2);
  assert.deepEqual(t.sys.of('resume'), []);
});

test('on Windows the heavy command is the suspendable unit and the stop terminates it', () => {
  const rows = [
    proc(4, 0, 'System'),
    proc(100, 4, 'C:\\Users\\sam\\.local\\bin\\claude.exe'),
    proc(110, 100, 'C:\\Program Files\\Git\\bin\\bash.exe -c "npm run build"'),
    proc(111, 110, 'npm run build'),
    proc(112, 111, 'node C:\\Users\\sam\\work\\shop-api\\node_modules\\typescript\\bin\\tsc'),
    proc(120, 100, 'node C:\\Users\\sam\\mcp\\server.js'),
  ];
  const t = setup({ rows, platform: 'win32', level: 'warn', sizes: { 112: 6 }, cwd: { 100: null } }, {}, { stop_after_min: 1 });
  for (let i = 0; i < 7; i++) t.step();
  assert.deepEqual(t.sys.of('suspend'), [111, 112]);
  assert.deepEqual(t.sys.of('terminate'), [112, 111]);
  assert.match(t.sys.notes[0], /^Commande lourde d'une session arrêtée/);
});

test('peaks keep the highest footprint per folder and day', () => {
  const t = setup({ sizes: { 111: 2 } });
  t.step();
  t.sys.sizes.set(111, 3 * GB);
  t.step();
  t.sys.sizes.set(111, 1 * GB);
  t.step();
  const peaks = JSON.parse(readFileSync(join(stateDir, 'watcher-peaks.json'), 'utf8'));
  assert.equal(peaks['/home/sam/work/shop-api'][localDay(T0 + 30000)], 3 * 1024);
});

test('stop notices older than a day are dropped', () => {
  writeFileSync(join(stateDir, 'watcher-stops.json'), JSON.stringify({ stops: [{ session_pid: 7, session_started: 'x', command: 'old', minutes: 5, when: '2026-02-01T00:00:00.000Z' }] }));
  const t = setup({ level: 'warn', sizes: { 111: 6 } }, {}, { stop_after_min: 1 });
  for (let i = 0; i < 8; i++) t.step();
  assert.deepEqual(readStops().map(s => s.command), ['npm run build']);
});

test('the typed command is extracted from the tool shell and shortened', () => {
  assert.equal(extractCommand(shellCommand("echo 'a b'".replace(/'/g, "'\\''"))), "echo 'a b'");
  assert.equal(extractCommand('make all'), 'make all');
  assert.equal(extractCommand(`/bin/zsh -c eval 'echo '"'"'a b'"'"' | wc -l' < /dev/null && pwd -P`), "echo 'a b' | wc -l");
  assert.equal(extractCommand(shellCommand('x'.repeat(500))).length, 240);
  assert.ok(!/\u2014/.test(stopNotification('/home/sam/work/shop-api', 5)));
});
