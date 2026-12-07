import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { normalizeSettings } from '../client/lib/settings.mjs';
import { acquireLock, lockHolder, parseArgs } from '../client/watcher/daemon.mjs';
import { ensureWatcher, PROVEN_PLATFORMS, stopWatcher, watcherStatus, watcherWanted } from '../client/watcher/launch.mjs';
import { makeSandbox } from './helpers/sandbox.mjs';
import { makeTempDir, removeDir } from './helpers/transcript.mjs';

const DAEMON = join(dirname(fileURLToPath(import.meta.url)), '..', 'client', 'watcher', 'daemon.mjs');
const WATCHER_ROW = { pid: 4321, ppid: 1, started: 'Mon Mar  2 10:00:00 2026', command: 'node /opt/sam/kit/client/watcher/daemon.mjs run' };

let dir;
beforeEach(() => { dir = makeTempDir('tbk-launch-'); });
afterEach(() => removeDir(dir));

const settingsWith = (enabled, watcher) => normalizeSettings({ enabled, memory_watcher: { enabled: watcher } });
const table = (...rows) => () => new Map(rows.map(r => [r.pid, r]));
const writeLock = lock => writeFileSync(join(dir, 'watcher.lock'), JSON.stringify(lock));

function spyDeps(extra = {}) {
  const spawned = [];
  const killed = [];
  return {
    spawned,
    killed,
    deps: {
      stateDir: dir,
      platform: 'darwin',
      env: {},
      alive: () => true,
      listProcesses: table(WATCHER_ROW),
      spawn: (file, args, options) => {
        spawned.push({ file, args, options });
        return { unref() {} };
      },
      kill: (pid, sig) => killed.push([pid, sig]),
      ...extra,
    },
  };
}

test('watcherWanted per platform and setting', () => {
  assert.deepEqual(PROVEN_PLATFORMS, ['darwin']);
  assert.equal(watcherWanted(settingsWith(true, 'auto'), 'darwin'), true);
  assert.equal(watcherWanted(settingsWith(true, 'auto'), 'linux'), false);
  assert.equal(watcherWanted(settingsWith(true, 'auto'), 'win32'), false);
  assert.equal(watcherWanted(settingsWith(true, true), 'linux'), true);
  assert.equal(watcherWanted(settingsWith(true, true), 'win32'), true);
  assert.equal(watcherWanted(settingsWith(true, false), 'darwin'), false);
  assert.equal(watcherWanted(settingsWith(false, true), 'darwin'), false);
});

test('ensureWatcher does not start a second instance when a live watcher holds the lock', () => {
  writeLock({ pid: WATCHER_ROW.pid, started: WATCHER_ROW.started });
  const { deps, spawned } = spyDeps();
  assert.equal(ensureWatcher(settingsWith(true, 'auto'), deps), false);
  assert.deepEqual(spawned, []);
});

test('ensureWatcher starts one detached watcher when the lock is free or stale', () => {
  const { deps, spawned } = spyDeps();
  assert.equal(ensureWatcher(settingsWith(true, 'auto'), deps), true);
  writeLock({ pid: WATCHER_ROW.pid, started: 'Sun Mar  1 09:00:00 2026' });
  assert.equal(ensureWatcher(settingsWith(true, 'auto'), deps), true);
  assert.equal(spawned.length, 2);
  assert.deepEqual(spawned[0].args.slice(-1), ['run']);
  assert.ok(spawned[0].args[0].endsWith('daemon.mjs'));
  assert.deepEqual(spawned[0].options, { detached: true, stdio: 'ignore', windowsHide: true });
});

test('ensureWatcher stays put when unwanted, under a redirected home, or when the table is unreadable', () => {
  const { deps, spawned } = spyDeps();
  assert.equal(ensureWatcher(settingsWith(true, 'auto'), { ...deps, platform: 'linux' }), false);
  assert.equal(ensureWatcher(settingsWith(true, 'auto'), { ...deps, env: { TELEMETRY_BRAIN_KIT_HOME: '/home/sam/sandbox' } }), false);
  writeLock({ pid: WATCHER_ROW.pid, started: WATCHER_ROW.started });
  assert.equal(ensureWatcher(settingsWith(true, 'auto'), { ...deps, listProcesses: () => new Map() }), false);
  assert.equal(ensureWatcher(settingsWith(true, 'auto'), { ...deps, spawn: () => { throw new Error('denied'); }, alive: () => false }), false);
  assert.deepEqual(spawned, []);
});

test('stopWatcher only signals a watcher whose identity is confirmed', () => {
  const { deps, killed } = spyDeps();
  assert.equal(stopWatcher(deps), false);
  writeLock({ pid: WATCHER_ROW.pid, started: 'Sun Mar  1 09:00:00 2026' });
  assert.equal(stopWatcher(deps), false);
  writeLock({ pid: WATCHER_ROW.pid, started: WATCHER_ROW.started });
  assert.equal(stopWatcher({ ...deps, listProcesses: table({ ...WATCHER_ROW, command: 'vim' }) }), false);
  assert.equal(stopWatcher({ ...deps, listProcesses: () => new Map() }), false);
  assert.deepEqual(killed, []);
  assert.equal(stopWatcher(deps), true);
  assert.deepEqual(killed, [[WATCHER_ROW.pid, 'SIGTERM']]);
});

test('watcherStatus reads the lock and the state file', () => {
  writeLock({ pid: WATCHER_ROW.pid, started: WATCHER_ROW.started });
  writeFileSync(join(dir, 'watcher-state.json'), JSON.stringify({ pressure: { level: 'normal' } }));
  const { deps } = spyDeps();
  const status = watcherStatus({ ...deps, settings: settingsWith(true, 'auto') });
  assert.deepEqual(status, { wanted: true, running: true, pid: WATCHER_ROW.pid, state: { pressure: { level: 'normal' } } });
  assert.equal(watcherStatus({ ...deps, settings: settingsWith(true, 'auto'), alive: () => false }).running, false);
});

test('the lock is taken over when stale and refused when live', () => {
  const file = join(dir, 'watcher.lock');
  const self = { pid: 777, ppid: 1, started: 'Mon Mar  2 11:00:00 2026', command: 'node daemon.mjs run' };
  writeLock({ pid: WATCHER_ROW.pid, started: WATCHER_ROW.started });
  assert.equal(acquireLock(file, { listProcesses: table(WATCHER_ROW, self), alive: () => true, selfPid: 777 }), false);
  assert.equal(acquireLock(file, { listProcesses: table(WATCHER_ROW, self), alive: () => false, selfPid: 777 }), true);
  assert.deepEqual(lockHolder(file, { listProcesses: table(self), alive: () => true }), { state: 'live', pid: 777 });
});

test('override flags are refused without a scope pid', () => {
  assert.deepEqual(parseArgs(['once', '--dry-run', '--scope-pid', '42', '--budget-gb=2']).errors, []);
  assert.equal(parseArgs(['once', '--force-pressure', 'warn']).errors.length, 1);
  assert.equal(parseArgs(['once', '--stop-after-min', '1']).errors.length, 1);
  assert.equal(parseArgs(['once', '--budget-gb', '1']).errors.length, 1);
  assert.equal(parseArgs(['once', '--scope-pid', '42', '--force-pressure', 'severe']).errors.length, 1);
  assert.deepEqual(parseArgs(['once', '--interval-s', '5']).errors, []);
  assert.equal(parseArgs([]).errors.length, 1);
});

function daemon(sandbox, args) {
  return spawnSync(process.execPath, [DAEMON, ...args], { env: sandbox.childEnv, encoding: 'utf8', timeout: 120000 });
}

test('the daemon fails closed on an unscoped override and writes nothing', () => {
  const sandbox = makeSandbox();
  try {
    const refused = daemon(sandbox, ['once', '--force-pressure', 'warn']);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /--scope-pid/);
    assert.ok(!existsSync(join(sandbox.stateDir, 'watcher-state.json')));
    const unscoped = daemon(sandbox, ['once']);
    assert.notEqual(unscoped.status, 0);
    assert.ok(!existsSync(sandbox.stateDir) || readdirSync(sandbox.stateDir).length === 0);
  } finally {
    sandbox.cleanup();
  }
});

test('a scoped dry run of the daemon exits cleanly and writes nothing', () => {
  const sandbox = makeSandbox();
  try {
    const result = daemon(sandbox, ['once', '--scope-pid', '999999', '--dry-run', '--force-pressure', 'critical']);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).sessions, []);
    assert.ok(!existsSync(sandbox.stateDir) || readdirSync(sandbox.stateDir).length === 0);
  } finally {
    sandbox.cleanup();
  }
});

test('the watcher loop exits cleanly on SIGTERM', { skip: process.platform === 'win32' }, async () => {
  const sandbox = makeSandbox();
  try {
    const child = spawn(process.execPath, [DAEMON, 'run', '--dry-run', '--scope-pid', '999999', '--interval-s', '2'], { env: sandbox.childEnv, stdio: 'ignore' });
    const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
    await new Promise(resolve => setTimeout(resolve, 1500));
    child.kill('SIGTERM');
    assert.deepEqual(await exited, { code: 0, signal: null });
    assert.ok(!existsSync(sandbox.stateDir) || readdirSync(sandbox.stateDir).length === 0);
  } finally {
    sandbox.cleanup();
  }
});
