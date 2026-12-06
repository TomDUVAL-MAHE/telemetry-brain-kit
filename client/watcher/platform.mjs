import { execFileSync } from 'node:child_process';
import { readFileSync, readlinkSync } from 'node:fs';
import { freemem, totalmem } from 'node:os';
import { listProcesses as listProcessTable } from '../guard/processes.mjs';

const LEVELS = new Set(['normal', 'warn', 'critical']);
const UNITS = { B: 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 };
const NOTIFY_TITLE = 'Veilleur de mémoire';

export function defaultRun(file, args, options = {}) {
  return execFileSync(file, args, {
    encoding: 'utf8',
    timeout: 4000,
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
    ...options,
  });
}

function tryRun(run, file, args, options) {
  try {
    return run(file, args, options);
  } catch {
    return null;
  }
}

export function normalLevel(level) {
  return LEVELS.has(level) ? level : 'normal';
}

export function parseDarwinPressure(text) {
  const value = Number(String(text ?? '').trim());
  if (value === 1) return { level: 'normal', detail: 'level 1' };
  if (value === 2) return { level: 'warn', detail: 'level 2' };
  if (value === 4) return { level: 'critical', detail: 'level 4' };
  return { level: 'normal', detail: 'unknown' };
}

export function parseMemSize(text) {
  const match = /^(\d+(?:\.\d+)?)([BKMGT])?[+-]?$/.exec(String(text ?? '').trim());
  if (!match) return null;
  return Math.round(Number(match[1]) * UNITS[match[2] || 'B']);
}

export function parseTopMem(text) {
  const out = new Map();
  let inTable = false;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const words = line.trim().split(/\s+/);
    if (words[0] === 'PID') {
      inTable = true;
      continue;
    }
    if (!inTable || words.length < 2 || !/^\d+$/.test(words[0])) continue;
    const bytes = parseMemSize(words[1]);
    if (bytes !== null) out.set(Number(words[0]), bytes);
  }
  return out;
}

export function parseLsofCwd(text) {
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (line.startsWith('n') && line.length > 1) return line.slice(1);
  }
  return null;
}

function kbFields(text) {
  const fields = {};
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const match = /^(\w+):\s+(\d+)(?:\s*kB)?/.exec(line.trim());
    if (match) fields[match[1]] = Number(match[2]) * 1024;
  }
  return fields;
}

export function parseMeminfo(text) {
  const fields = kbFields(text);
  if (!fields.MemTotal || fields.MemAvailable === undefined) return null;
  return { total: fields.MemTotal, available: fields.MemAvailable };
}

export function parsePressureFile(text) {
  const out = {};
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const match = /^(some|full)\s.*\bavg10=(\d+(?:\.\d+)?)/.exec(line.trim());
    if (match) out[match[1]] = Number(match[2]);
  }
  return out.some === undefined && out.full === undefined ? null : out;
}

export function linuxPressure(meminfoText, pressureText) {
  const mem = parseMeminfo(meminfoText);
  const psi = parsePressureFile(pressureText);
  if (!mem && !psi) return { level: 'normal', detail: 'unknown' };
  let level = 'normal';
  const details = [];
  if (mem) {
    const ratio = mem.available / mem.total;
    details.push(`available ${Math.round(ratio * 100)}%`);
    if (ratio < 0.07) level = 'critical';
    else if (ratio < 0.15) level = 'warn';
  }
  if (psi) {
    details.push(`psi some ${psi.some ?? '-'} full ${psi.full ?? '-'}`);
    if (psi.full > 10) level = 'critical';
    else if (psi.some > 10 && level === 'normal') level = 'warn';
  }
  return { level, detail: details.join(', ') };
}

export function parseSmapsRollup(text) {
  const fields = kbFields(text);
  if (fields.Pss === undefined) return null;
  return fields.Pss + (fields.SwapPss || 0);
}

export function parseProcStatus(text) {
  const fields = kbFields(text);
  if (fields.VmRSS === undefined) return null;
  return fields.VmRSS + (fields.VmSwap || 0);
}

export function windowsPressure(free, total) {
  if (!(total > 0) || !(free >= 0)) return { level: 'normal', detail: 'unknown' };
  const ratio = free / total;
  const level = ratio < 0.06 ? 'critical' : ratio < 0.12 ? 'warn' : 'normal';
  return { level, detail: `free ${Math.round(ratio * 100)}%` };
}

export function parseWindowsMemoryJson(text) {
  const out = new Map();
  const trimmed = String(text ?? '').replace(/^﻿/, '').trim();
  if (!trimmed) return out;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return out;
  }
  for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
    if (item && Number.isInteger(item.Id) && Number.isFinite(item.PrivateMemorySize64)) out.set(item.Id, item.PrivateMemorySize64);
  }
  return out;
}

function sendSignal(kill, pid, signal) {
  try {
    kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

function posixSignals(kill) {
  return {
    suspend: pid => sendSignal(kill, pid, 'SIGSTOP'),
    resume: pid => sendSignal(kill, pid, 'SIGCONT'),
    terminate: pid => sendSignal(kill, pid, 'SIGTERM'),
    kill: pid => sendSignal(kill, pid, 'SIGKILL'),
  };
}

function cachedCwd(read) {
  const cache = new Map();
  return (pid, started) => {
    const key = `${pid}:${started ?? ''}`;
    if (!cache.has(key)) {
      if (cache.size > 500) cache.clear();
      cache.set(key, read(pid));
    }
    return cache.get(key);
  };
}

function pick(all, pids) {
  const out = new Map();
  for (const pid of pids) if (all.has(pid)) out.set(pid, all.get(pid));
  return out;
}

export function darwinSystem({ run = defaultRun, kill = process.kill.bind(process) } = {}) {
  return {
    platform: 'darwin',
    canSuspend: true,
    listProcesses: () => listProcessTable({ platform: 'darwin', run }),
    pressure: () => parseDarwinPressure(tryRun(run, 'sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'])),
    // One call for every process: the MEM column is the physical footprint, which counts
    // the compressed memory of a suspended process, unlike its resident size.
    footprints: pids => pick(parseTopMem(tryRun(run, 'top', ['-l', '1', '-stats', 'pid,mem'], { timeout: 15000 })), pids),
    cwdOf: cachedCwd(pid => parseLsofCwd(tryRun(run, 'lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn']))),
    ...posixSignals(kill),
    notify: text => {
      tryRun(run, 'osascript', ['-e', 'on run argv', '-e', `display notification (item 1 of argv) with title "${NOTIFY_TITLE}"`, '-e', 'end run', text]);
    },
  };
}

function readQuiet(readFile, file) {
  try {
    return readFile(file, 'utf8');
  } catch {
    return null;
  }
}

export function linuxSystem({ run = defaultRun, kill = process.kill.bind(process), readFile = readFileSync, readLink = readlinkSync } = {}) {
  return {
    platform: 'linux',
    canSuspend: true,
    listProcesses: () => listProcessTable({ platform: 'linux', run }),
    pressure: () => linuxPressure(readQuiet(readFile, '/proc/meminfo'), readQuiet(readFile, '/proc/pressure/memory')),
    footprints: pids => {
      const out = new Map();
      for (const pid of pids) {
        const bytes = parseSmapsRollup(readQuiet(readFile, `/proc/${pid}/smaps_rollup`))
          ?? parseProcStatus(readQuiet(readFile, `/proc/${pid}/status`));
        if (bytes !== null) out.set(pid, bytes);
      }
      return out;
    },
    cwdOf: cachedCwd(pid => {
      try {
        return readLink(`/proc/${pid}/cwd`);
      } catch {
        return null;
      }
    }),
    ...posixSignals(kill),
    notify: text => {
      tryRun(run, 'notify-send', [NOTIFY_TITLE, text]);
    },
  };
}

const WINDOWS_MEMORY_QUERY = 'Get-Process | Select-Object Id,PrivateMemorySize64 | ConvertTo-Json -Compress';

export function windowsSystem({ run = defaultRun, memory = () => ({ free: freemem(), total: totalmem() }) } = {}) {
  const taskkill = pid => tryRun(run, 'taskkill', ['/PID', String(pid), '/T', '/F']) !== null;
  return {
    platform: 'win32',
    canSuspend: false,
    listProcesses: () => listProcessTable({ platform: 'win32', run }),
    pressure: () => {
      const { free, total } = memory();
      return windowsPressure(free, total);
    },
    footprints: pids => pick(parseWindowsMemoryJson(tryRun(run, 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_MEMORY_QUERY], { timeout: 15000 })), pids),
    cwdOf: () => null,
    suspend: () => true,
    resume: () => true,
    terminate: taskkill,
    kill: taskkill,
    notify: () => {},
  };
}

export function systemFor(platform = process.platform, options = {}) {
  if (platform === 'darwin') return darwinSystem(options);
  if (platform === 'linux') return linuxSystem(options);
  if (platform === 'win32') return windowsSystem(options);
  return null;
}
