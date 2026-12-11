#!/usr/bin/env node
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { isMainModule, readJson, withLock, writeJson } from '../lib/fsx.mjs';
import { recordingSettings } from '../lib/consent.mjs';
import { HOME_OVERRIDE_ENV, stateDir as defaultStateDir } from '../lib/paths.mjs';
import { createWatcher } from './core.mjs';
import { systemFor } from './platform.mjs';

export const LOCK_FILE = 'watcher.lock';
export const TRIAL_LOCK_FILE = 'watcher-trial.lock';
export const TRIAL_STATE_FILE = 'watcher-trial-state.json';
const COMMANDS = new Set(['run', 'once', 'status']);
const VALUE_FLAGS = new Set(['--scope-pid', '--force-pressure', '--budget-gb', '--stop-after-min', '--interval-s']);

export function parseArgs(argv) {
  const out = { command: null, dryRun: false, scopePids: [], overrides: {}, errors: [] };
  const words = [];
  for (const arg of argv) {
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    if (eq > -1) words.push(arg.slice(0, eq), arg.slice(eq + 1));
    else words.push(arg);
  }
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (word === '--dry-run') {
      out.dryRun = true;
      continue;
    }
    if (VALUE_FLAGS.has(word)) {
      const value = words[++i];
      const number = Number(value);
      if (value === undefined) out.errors.push(`${word} attend une valeur`);
      else if (word === '--scope-pid') {
        if (Number.isInteger(number) && number > 0) out.scopePids.push(number);
        else out.errors.push(`pid invalide : ${value}`);
      } else if (word === '--force-pressure') {
        if (value === 'warn' || value === 'critical') out.overrides.pressure = value;
        else out.errors.push(`pression invalide : ${value} (warn ou critical)`);
      } else if (!Number.isFinite(number) || number < 0) out.errors.push(`nombre invalide pour ${word} : ${value}`);
      else if (word === '--budget-gb') out.overrides.budgetGb = Math.max(0.1, number);
      else if (word === '--stop-after-min') out.overrides.stopAfterMin = number;
      else if (word === '--interval-s') out.overrides.intervalS = Math.min(120, Math.max(2, number));
      continue;
    }
    if (!out.command && COMMANDS.has(word)) out.command = word;
    else out.errors.push(`argument inconnu : ${word}`);
  }
  if (!out.command) out.errors.push('commande attendue : run, once ou status');
  const risky = ['pressure', 'budgetGb', 'stopAfterMin'].some(key => out.overrides[key] !== undefined);
  if (risky && !out.scopePids.length) out.errors.push('--force-pressure, --budget-gb et --stop-after-min demandent au moins un --scope-pid');
  return out;
}

export function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

export function lockFileFor(dir, trial) {
  return join(dir, trial ? TRIAL_LOCK_FILE : LOCK_FILE);
}

// `live` and `unknown` both mean "do not start another one, do not signal it": a pid read
// from a file is only trusted when the process table confirms it is still that watcher.
export function lockHolder(file, { listProcesses, alive = isAlive } = {}) {
  const lock = readJson(file, null);
  if (!lock || !Number.isInteger(lock.pid) || lock.pid <= 0) return { state: 'none', pid: null };
  if (!alive(lock.pid)) return { state: 'stale', pid: lock.pid };
  let table;
  try {
    table = listProcesses();
  } catch {
    table = new Map();
  }
  if (!(table instanceof Map) || !table.size) return { state: 'unknown', pid: lock.pid };
  const row = table.get(lock.pid);
  const same = row && String(row.started) === String(lock.started) && /daemon\.mjs/.test(row.command);
  return { state: same ? 'live' : 'stale', pid: lock.pid };
}

export function acquireLock(file, { listProcesses, alive = isAlive, selfPid = process.pid } = {}) {
  return withLock(file, () => {
    const holder = lockHolder(file, { listProcesses, alive });
    if (holder.state === 'live' || holder.state === 'unknown') return false;
    const row = listProcesses().get(selfPid);
    if (!row) return false;
    writeJson(file, { pid: selfPid, started: String(row.started) });
    return true;
  });
}

export function releaseLock(file, selfPid = process.pid) {
  const lock = readJson(file, null);
  if (lock && lock.pid === selfPid) rmSync(file, { force: true });
}

function summarize(result) {
  return {
    exit: Boolean(result.exit),
    reason: result.reason ?? null,
    skipped: Boolean(result.skipped),
    pressure: result.pressure ?? null,
    sessions: (result.sessions || []).map(s => ({
      pid: s.pid,
      footprint_mb: s.footprint_mb,
      over_budget: s.over_budget,
      priority: s.priority,
      suspended: s.suspended.length,
      reason: s.reason,
      stop_in_s: s.stop_in_s,
    })),
  };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function runLoop(watcher, lockFile) {
  let finished = false;
  const finish = code => {
    if (finished) return;
    finished = true;
    try {
      watcher.resumeAll('watcher stopped');
    } finally {
      if (lockFile) releaseLock(lockFile);
      process.exit(code);
    }
  };
  process.on('SIGTERM', () => finish(0));
  process.on('SIGINT', () => finish(0));
  process.on('uncaughtException', () => finish(1));
  watcher.resumeAll('startup');
  for (;;) {
    let result;
    try {
      result = watcher.sample();
    } catch {
      result = { exit: false, interval_s: 10 };
    }
    if (result.exit) break;
    await sleep(result.interval_s * 1000);
  }
  finish(0);
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.errors.length) {
    process.stderr.write(`Refusé : ${args.errors.join('; ')}\n`);
    return 2;
  }
  const trial = args.scopePids.length > 0;
  if (args.command !== 'status' && !args.dryRun && !trial && process.env[HOME_OVERRIDE_ENV]) {
    process.stderr.write(`Refusé : avec ${HOME_OVERRIDE_ENV}, le veilleur ne tourne qu'en --dry-run ou limité par --scope-pid.\n`);
    return 3;
  }
  const system = systemFor(process.platform);
  if (!system) {
    process.stderr.write('Refusé : système non pris en charge.\n');
    return 4;
  }
  const dir = defaultStateDir();
  const lockFile = lockFileFor(dir, trial);
  const dryRun = args.dryRun || args.command === 'status';
  const watcher = createWatcher({
    system,
    stateDir: dir,
    stateFile: trial ? TRIAL_STATE_FILE : undefined,
    readSettings: trial || dryRun ? undefined : recordingSettings,
    dryRun,
    scopePids: args.scopePids,
    overrides: args.overrides,
    log: dryRun ? line => process.stdout.write(`${line}\n`) : null,
  });
  if (args.command === 'status') {
    const holder = lockHolder(lockFileFor(dir, false), { listProcesses: system.listProcesses });
    const saved = readJson(join(dir, 'watcher-state.json'), null);
    process.stdout.write(`${JSON.stringify({ ...watcher.status(), watcher: holder, saved_at: saved?.timestamp ?? null }, null, 2)}\n`);
    return 0;
  }
  if (!dryRun && !acquireLock(lockFile, { listProcesses: system.listProcesses })) return 0;
  if (args.command === 'once') {
    try {
      process.stdout.write(`${JSON.stringify(summarize(watcher.sample()))}\n`);
    } finally {
      if (!dryRun) releaseLock(lockFile);
    }
    return 0;
  }
  await runLoop(watcher, dryRun ? null : lockFile);
  return 0;
}

if (isMainModule(import.meta.url)) {
  main().then(code => { process.exitCode = code; }, () => { process.exitCode = 1; });
}
