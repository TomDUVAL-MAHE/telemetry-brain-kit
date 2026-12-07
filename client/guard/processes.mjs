import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d+:\d+:\d+\s+\d{4})\s+(.*)$/;
const NODE_VALUE_OPTIONS = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '-C', '--conditions']);

function defaultRun(file, args, options = {}) {
  return execFileSync(file, args, {
    encoding: 'utf8',
    timeout: 4000,
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
    ...options,
  });
}

function etimeSeconds(etime) {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(etime);
  if (!match) return null;
  const [, days = 0, hours = 0, minutes, seconds] = match;
  return ((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(seconds);
}

export function parsePsOutput(text) {
  const table = new Map();
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = PS_LINE.exec(line);
    if (!match) continue;
    const [, pid, ppid, stat, etime, lstart, command] = match;
    table.set(Number(pid), {
      pid: Number(pid),
      ppid: Number(ppid),
      started: lstart.replace(/\s+/g, ' '),
      elapsed_s: etimeSeconds(etime),
      stopped: stat.startsWith('T'),
      command: command.trim(),
    });
  }
  return table;
}

// The process name sits in parentheses and may itself hold spaces or `)`: the fields start
// after the LAST closing parenthesis.
export function parseProcStat(statText, cmdlineText) {
  const text = String(statText || '');
  const open = text.indexOf('(');
  const close = text.lastIndexOf(')');
  if (open === -1 || close < open) return null;
  const pid = Number(text.slice(0, open).trim());
  const fields = text.slice(close + 1).trim().split(/\s+/);
  const ppid = Number(fields[1]);
  if (!Number.isInteger(pid) || !Number.isInteger(ppid) || fields.length < 20) return null;
  const argv = String(cmdlineText || '').split('\0').filter(Boolean);
  return {
    pid,
    ppid,
    started: fields[19],
    elapsed_s: null,
    stopped: fields[0] === 'T',
    command: argv.length ? argv.join(' ') : text.slice(open + 1, close),
  };
}

function creationMs(value) {
  if (typeof value !== 'string') return null;
  const legacy = /\/Date\((-?\d+)/.exec(value);
  if (legacy) return Number(legacy[1]);
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function parseWindowsProcessJson(text, now = Date.now()) {
  const table = new Map();
  const trimmed = String(text || '').replace(/^﻿/, '').trim();
  if (!trimmed) return table;
  const parsed = JSON.parse(trimmed);
  for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
    if (!item || !Number.isInteger(item.ProcessId)) continue;
    const created = item.CreationDate && typeof item.CreationDate === 'object' ? item.CreationDate.value : item.CreationDate;
    const ms = creationMs(created);
    table.set(item.ProcessId, {
      pid: item.ProcessId,
      ppid: Number(item.ParentProcessId) || 0,
      started: created === undefined || created === null ? '' : String(created),
      elapsed_s: ms === null ? null : Math.max(0, Math.round((now - ms) / 1000)),
      stopped: false,
      command: item.CommandLine || item.Name || '',
    });
  }
  return table;
}

function readProcTable() {
  const table = new Map();
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(join('/proc', entry, 'stat'), 'utf8');
      const cmdline = readFileSync(join('/proc', entry, 'cmdline'), 'utf8');
      const row = parseProcStat(stat, cmdline);
      if (row) table.set(row.pid, row);
    } catch {
      /* the process ended between the listing and the read */
    }
  }
  return table;
}

const WINDOWS_QUERY = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CreationDate,CommandLine,Name | ConvertTo-Json -Compress';

export function listProcesses({ platform = process.platform, run = defaultRun } = {}) {
  try {
    if (platform === 'darwin') {
      const args = ['-axww', '-o', 'pid=,ppid=,stat=,etime=,lstart=,command='];
      return parsePsOutput(run('ps', args, { env: { ...process.env, LC_ALL: 'C' } }));
    }
    if (platform === 'linux') return readProcTable();
    if (platform === 'win32') {
      return parseWindowsProcessJson(run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_QUERY], {}));
    }
  } catch {
    /* no opinion */
  }
  return new Map();
}

function leadingPath(text) {
  const trimmed = String(text || '').trimStart();
  const quote = trimmed[0];
  if (quote === '"' || quote === "'") {
    const end = trimmed.indexOf(quote, 1);
    return end === -1 ? { path: trimmed.slice(1), rest: '' } : { path: trimmed.slice(1, end), rest: trimmed.slice(end + 1) };
  }
  const tokens = [...trimmed.matchAll(/\S+/g)];
  if (!tokens.length) return { path: '', rest: '' };
  let last = 0;
  // ps prints argv unquoted: a path with spaces (`Application Support/...`) continues as long
  // as the next token is a relative path fragment, never a flag or another absolute path.
  if (/[\\/]/.test(tokens[0][0])) {
    while (last + 1 < tokens.length && /[\\/]/.test(tokens[last + 1][0]) && !/^[-/"']/.test(tokens[last + 1][0])) last++;
  }
  const end = tokens[last].index + tokens[last][0].length;
  return { path: trimmed.slice(0, end), rest: trimmed.slice(end) };
}

const exactName = p => p.replace(/\\/g, '/').split('/').pop();
const baseName = p => exactName(p).toLowerCase();

// Case matters: the command-line tool is `claude`, while the desktop application's own
// process is `Claude`. Taking the application for a session would merge every session it
// hosts into a single one.
export function isAssistantProcess(command) {
  const { path, rest } = leadingPath(command);
  const exact = exactName(path);
  if (exact === 'claude' || exact === 'claude.exe') return true;
  const base = baseName(path);
  if (base !== 'node' && base !== 'node.exe') return false;
  let remaining = rest;
  for (;;) {
    const next = leadingPath(remaining);
    if (!next.path) return false;
    if (!next.path.startsWith('-')) return next.path.replace(/\\/g, '/').includes('@anthropic-ai/claude-code');
    remaining = NODE_VALUE_OPTIONS.has(next.path) ? leadingPath(next.rest).rest : next.rest;
  }
}

export function ancestorsOf(pid, table) {
  const out = [];
  const seen = new Set([pid]);
  let current = table.get(pid);
  while (current && current.ppid && !seen.has(current.ppid) && table.has(current.ppid)) {
    out.push(current.ppid);
    seen.add(current.ppid);
    current = table.get(current.ppid);
  }
  return out;
}

export function descendantsOf(pid, table, stopAt = []) {
  const stop = stopAt instanceof Set ? stopAt : new Set(stopAt);
  const children = new Map();
  for (const row of table.values()) {
    if (row.pid === row.ppid) continue;
    if (!children.has(row.ppid)) children.set(row.ppid, []);
    children.get(row.ppid).push(row.pid);
  }
  const out = [];
  const seen = new Set([pid]);
  const queue = [pid];
  while (queue.length) {
    const parent = queue.shift();
    if (parent !== pid && stop.has(parent)) continue;
    for (const child of children.get(parent) || []) {
      if (seen.has(child)) continue;
      seen.add(child);
      out.push(child);
      queue.push(child);
    }
  }
  return out;
}

export function sessionRootOf(pid, table) {
  let root = null;
  for (const candidate of [pid, ...ancestorsOf(pid, table)]) {
    const row = table.get(candidate);
    if (row && isAssistantProcess(row.command)) root = candidate;
  }
  return root;
}
