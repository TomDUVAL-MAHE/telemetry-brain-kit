import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isHeavyCommand } from '../guard/classify.mjs';
import { ancestorsOf, descendantsOf, isAssistantProcess, sessionRootOf } from '../guard/processes.mjs';
import { readJson, statSafe, withLock, writeJson } from '../lib/fsx.mjs';
import { loadSettings } from '../lib/settings.mjs';
import { tildify } from '../lib/paths.mjs';
import { redact } from '../lib/redact.mjs';

const MB = 1024 * 1024;
const GB = 1024 * MB;
const DAY_MS = 24 * 3600 * 1000;
const SHELL_MARKER = 'shell-snapshots';
const KILL_DELAY_MS = 5000;
const IDLE_EXIT_SAMPLES = 30;
const PEAK_DAYS = 30;
const LOG_LIMIT = MB;
const COMMAND_LIMIT = 240;
const LEVELS = new Set(['normal', 'warn', 'critical']);

export const STATE_FILE = 'watcher-state.json';
export const STOPS_FILE = 'watcher-stops.json';
export const PEAKS_FILE = 'watcher-peaks.json';
export const LOG_FILE = 'watcher.log';

export function extractCommand(shellCommand) {
  const text = String(shellCommand ?? '');
  const match = /\beval '((?:[^']|'\\''|'"'"')*)'\s*\\?<\s*\/dev\/null/.exec(text);
  const command = match ? match[1].replace(/'\\''|'"'"'/g, "'") : text;
  return command.length > COMMAND_LIMIT ? command.slice(0, COMMAND_LIMIT) : command;
}

export function localDay(ms) {
  const d = new Date(ms);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function folderName(cwd) {
  if (typeof cwd !== 'string' || !cwd) return null;
  return cwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || null;
}

export function stopNotification(cwd, minutes) {
  const name = folderName(cwd);
  const subject = name ? `Commande lourde de ${name}` : "Commande lourde d'une session";
  return `${subject} arrêtée : la mémoire du poste saturait et elle était en pause depuis ${minutes} min. `
    + 'À relancer avec moins de workers, une commande lourde à la fois.';
}

const keyOf = (pid, start) => `${pid}:${start}`;
const startOf = row => String(row.started ?? '');

function sameProcess(row, record, withCommand) {
  return Boolean(row) && startOf(row) === record.start && (!withCommand || row.command === record.command);
}

function compareRank(a, b) {
  if (a.rank !== b.rank) return a.rank - b.rank;
  const ra = a.recent ?? Number.MAX_SAFE_INTEGER;
  const rb = b.recent ?? Number.MAX_SAFE_INTEGER;
  if (ra !== rb) return ra - rb;
  return a.pid - b.pid;
}

export function createWatcher({
  system,
  readSettings = loadSettings,
  stateDir,
  stateFile = STATE_FILE,
  now = () => Date.now(),
  log = null,
  dryRun = false,
  scopePids = null,
  overrides = {},
  selfPid = process.pid,
} = {}) {
  const scope = scopePids && scopePids.length ? new Set(scopePids.map(Number)) : null;
  const statePath = join(stateDir, stateFile);
  const saved = readJson(statePath, null) || {};
  const records = new Map();
  for (const s of Array.isArray(saved.sessions) ? saved.sessions : []) {
    if (s && Array.isArray(s.suspended) && s.suspended.length) {
      records.set(keyOf(s.pid, s.start), {
        pid: s.pid, start: String(s.start), reason: s.reason, since: s.since ?? null, suspended: s.suspended.map(p => ({ ...p, start: String(p.start) })),
      });
    }
  }
  const frozen = new Map(Object.entries(saved.frozen && typeof saved.frozen === 'object' ? saved.frozen : {}));
  let pendingStops = Array.isArray(saved.pending_stops) ? saved.pending_stops : [];
  const noticed = new Set(Array.isArray(saved.noticed) ? saved.noticed : []);
  let normalStreak = Number(saved.normal_samples) || 0;
  let idle = 0;
  let lastView = { timestamp: null, pressure: null, budget_gb: null, sessions: [] };

  function writeLog(message) {
    const line = `${new Date(now()).toISOString()} ${dryRun ? '[dry-run] ' : ''}${message}`;
    if (log) log(line);
    if (dryRun) return;
    try {
      mkdirSync(stateDir, { recursive: true });
      const file = join(stateDir, LOG_FILE);
      appendFileSync(file, `${line}\n`);
      const st = statSafe(file);
      if (st && st.size > LOG_LIMIT) {
        const text = readFileSync(file, 'utf8');
        const cut = text.indexOf('\n', Math.floor(text.length / 2));
        writeFileSync(file, cut === -1 ? '' : text.slice(cut + 1));
      }
    } catch { /* the log is best effort */ }
  }

  function signal(kind, pid) {
    if (dryRun) return true;
    try {
      return system[kind](pid) !== false;
    } catch {
      return false;
    }
  }

  function effectiveSettings() {
    const settings = readSettings();
    const watcher = { ...settings.memory_watcher };
    if (overrides.budgetGb !== undefined) watcher.budget_gb = overrides.budgetGb;
    if (overrides.stopAfterMin !== undefined) watcher.stop_after_min = overrides.stopAfterMin;
    if (overrides.intervalS !== undefined) watcher.interval_s = overrides.intervalS;
    return { ...settings, memory_watcher: watcher };
  }

  function readPressure() {
    if (overrides.pressure && LEVELS.has(overrides.pressure)) return { level: overrides.pressure, detail: 'forced' };
    try {
      const read = system.pressure();
      if (read && LEVELS.has(read.level)) return { level: read.level, detail: read.detail ?? '' };
    } catch { /* unknown */ }
    return { level: 'normal', detail: 'unknown' };
  }

  function protectedPids(table) {
    return new Set([selfPid, ...ancestorsOf(selfPid, table), ...descendantsOf(selfPid, table)]);
  }

  function isCandidate(row) {
    if (system.platform === 'win32') return isHeavyCommand(row.command, null);
    return row.command.includes(SHELL_MARKER);
  }

  const assistantsByTable = new WeakMap();
  function assistantsIn(table) {
    let found = assistantsByTable.get(table);
    if (!found) {
      found = new Set([...table.values()].filter(row => isAssistantProcess(row.command)).map(row => row.pid));
      assistantsByTable.set(table, found);
    }
    return found;
  }

  function shellTree(shell, table, guarded) {
    const assistants = assistantsIn(table);
    if (assistants.has(shell)) return [];
    return [shell, ...descendantsOf(shell, table, assistants)].filter(pid => !assistants.has(pid) && !guarded.has(pid));
  }

  function detect(table, settings) {
    const guarded = protectedPids(table);
    const busy = new Set(pendingStops.flatMap(stop => stop.pids.map(p => p.pid)));
    const sessions = [];
    for (const row of table.values()) {
      if (!isAssistantProcess(row.command) || sessionRootOf(row.pid, table) !== row.pid) continue;
      if (scope && !scope.has(row.pid)) continue;
      const root = row.pid;
      const members = [root, ...descendantsOf(root, table)];
      const nested = new Set(members.filter(pid => pid !== root && isAssistantProcess(table.get(pid).command)));
      const underNested = pid => ancestorsOf(pid, table).some(a => nested.has(a));
      const candidates = members.filter(pid => pid !== root && !nested.has(pid) && !guarded.has(pid)
        && !underNested(pid) && isCandidate(table.get(pid)));
      const candidateSet = new Set(candidates);
      const shells = candidates.filter(pid => !ancestorsOf(pid, table).some(a => candidateSet.has(a)));
      const suspendable = [];
      for (const shell of shells) {
        if (busy.has(shell)) continue;
        for (const pid of shellTree(shell, table, guarded)) {
          if (!busy.has(pid)) suspendable.push({ pid, shell, start: startOf(table.get(pid)) });
        }
      }
      let cwd = null;
      try {
        cwd = system.cwdOf(root, startOf(row)) ?? null;
      } catch { /* unknown folder */ }
      const elapsed = members.map(pid => table.get(pid).elapsed_s).filter(Number.isFinite);
      const rank = settings.memory_watcher.priorities.findIndex(p => typeof cwd === 'string' && cwd.includes(p));
      sessions.push({
        pid: root,
        start: startOf(row),
        key: keyOf(root, startOf(row)),
        cwd,
        members,
        guarded,
        suspendable,
        rank: rank === -1 ? Number.MAX_SAFE_INTEGER : rank,
        recent: elapsed.length ? Math.min(...elapsed) : null,
        footprint: null,
      });
    }
    sessions.sort(compareRank);
    sessions.forEach((s, index) => { s.priority = index + 1; });
    return sessions;
  }

  function measure(sessions) {
    const pids = sessions.flatMap(s => s.members);
    if (!pids.length) return false;
    let sizes = new Map();
    try {
      sizes = system.footprints(pids) || new Map();
    } catch { /* unknown */ }
    for (const s of sessions) {
      const known = s.members.filter(pid => sizes.has(pid));
      s.footprint = known.length ? known.reduce((sum, pid) => sum + sizes.get(pid), 0) : null;
    }
    return sizes.size > 0;
  }

  function tick(at) {
    for (const entry of frozen.values()) {
      if (entry.running_since !== null && entry.running_since !== undefined) {
        entry.seconds += Math.max(0, (at - entry.running_since) / 1000);
        entry.running_since = at;
      }
    }
  }

  function freeze(shellKey, at) {
    const entry = frozen.get(shellKey) || { seconds: 0, running_since: null };
    if (entry.running_since === null || entry.running_since === undefined) entry.running_since = at;
    frozen.set(shellKey, entry);
  }

  function thaw(shellKey, at) {
    const entry = frozen.get(shellKey);
    if (!entry || entry.running_since === null || entry.running_since === undefined) return;
    entry.seconds += Math.max(0, (at - entry.running_since) / 1000);
    entry.running_since = null;
  }

  function shellKeyOf(record, shellPid) {
    const shell = record.suspended.find(p => p.pid === shellPid);
    return shell ? keyOf(shell.pid, shell.start) : null;
  }

  function frozenSecondsOf(record) {
    const out = {};
    for (const p of record.suspended) {
      if (p.pid !== p.shell) continue;
      out[p.pid] = Math.floor(frozen.get(keyOf(p.pid, p.start))?.seconds ?? 0);
    }
    return out;
  }

  function resumeRecord(record, table, why, at) {
    for (const p of record.suspended) {
      const row = table.get(p.pid);
      if (sameProcess(row, p, true)) {
        if (!signal('resume', p.pid)) writeLog(`error: resume failed for pid ${p.pid}`);
      } else if (row) {
        writeLog(`identity mismatch: pid ${p.pid} is no longer the suspended process, left alone`);
      }
      if (p.pid === p.shell) thaw(keyOf(p.pid, p.start), at);
    }
    writeLog(`resume session ${record.pid} (${record.suspended.length} processes): ${why}`);
    records.delete(keyOf(record.pid, record.start));
  }

  function writeState(view) {
    if (dryRun) return;
    try {
      writeJson(statePath, buildState(view));
    } catch (error) {
      writeLog(`error: state not written (${error.code || error.message})`);
      throw error;
    }
  }

  function buildState(view) {
    const settings = view.settings;
    const bound = settings ? settings.memory_watcher.stop_after_min * 60 : 0;
    const inView = new Set((view.sessions || []).map(s => s.key));
    const sessionView = s => {
      const record = records.get(s.key);
      const frozenS = record ? frozenSecondsOf(record) : {};
      const longest = Math.max(0, ...Object.values(frozenS));
      return {
        pid: s.pid,
        start: s.start,
        folder: tildify(s.cwd) ?? null,
        footprint_mb: s.footprint === null ? null : Math.round(s.footprint / MB),
        priority: s.priority,
        over_budget: Boolean(s.over),
        suspended: record ? record.suspended : [],
        reason: record ? record.reason : null,
        since: record ? record.since : null,
        frozen_s: frozenS,
        pending_stops: pendingStops.filter(stop => stop.session_pid === s.pid && stop.session_started === s.start).length,
        stop_in_s: record && bound > 0 ? Math.max(0, Math.ceil(bound - longest)) : null,
      };
    };
    const orphans = [...records.entries()].filter(([key]) => !inView.has(key)).map(([, r]) => ({
      pid: r.pid, start: r.start, folder: null, footprint_mb: null, priority: null, over_budget: false,
      suspended: r.suspended, reason: r.reason, since: r.since, frozen_s: frozenSecondsOf(r), pending_stops: 0, stop_in_s: null,
    }));
    return {
      version: 1,
      timestamp: new Date(now()).toISOString(),
      platform: system.platform,
      pressure: view.pressure,
      budget_gb: settings ? settings.memory_watcher.budget_gb : null,
      normal_samples: normalStreak,
      sessions: [...(view.sessions || []).map(sessionView), ...orphans],
      frozen: Object.fromEntries(frozen),
      pending_stops: pendingStops,
      noticed: [...noticed],
    };
  }

  function writeStop(session, shellRow, minutes, at) {
    if (dryRun) return;
    const file = join(stateDir, STOPS_FILE);
    mkdirSync(stateDir, { recursive: true });
    withLock(file, () => {
      const current = readJson(file, null);
      const stops = (current && Array.isArray(current.stops) ? current.stops : [])
        .filter(stop => stop && at - Date.parse(stop.when) < DAY_MS);
      stops.push({
        session_pid: session.pid,
        session_started: session.start,
        command: redact(extractCommand(shellRow.command)),
        minutes,
        when: new Date(at).toISOString(),
      });
      writeJson(file, { ...(current || {}), stops });
    });
  }

  function recordPeaks(sessions, at) {
    if (dryRun) return;
    const measured = sessions.filter(s => s.cwd && s.footprint !== null);
    if (!measured.length) return;
    const file = join(stateDir, PEAKS_FILE);
    const peaks = readJson(file, null) || {};
    const today = localDay(at);
    const oldest = localDay(at - PEAK_DAYS * DAY_MS);
    for (const s of measured) {
      const folder = tildify(s.cwd);
      const days = peaks[folder] && typeof peaks[folder] === 'object' ? peaks[folder] : {};
      days[today] = Math.max(days[today] ?? 0, Math.round(s.footprint / MB));
      peaks[folder] = days;
    }
    for (const [folder, days] of Object.entries(peaks)) {
      for (const day of Object.keys(days)) if (day < oldest) delete days[day];
      if (!Object.keys(days).length) delete peaks[folder];
    }
    try {
      writeJson(file, peaks);
    } catch { /* peaks are best effort */ }
  }

  function listTable() {
    try {
      const table = system.listProcesses();
      return table instanceof Map ? table : new Map();
    } catch {
      return new Map();
    }
  }

  function suspendPlanned(planned, sessionsByKey, at) {
    if (!planned.length) return;
    const fresh = listTable();
    if (!fresh.size) {
      writeLog('error: process table unreadable, nothing suspended');
      return;
    }
    const batch = [];
    for (const { key, pid, shell, start, reason } of planned) {
      const row = fresh.get(pid);
      if (!row || startOf(row) !== start || !fresh.has(shell) || isAssistantProcess(row.command)) continue;
      const session = sessionsByKey.get(key);
      let record = records.get(key);
      if (!record) {
        record = { pid: session.pid, start: session.start, reason, since: new Date(at).toISOString(), suspended: [] };
        records.set(key, record);
      }
      const entry = { pid, command: row.command, start: startOf(row), shell, since: new Date(at).toISOString() };
      record.suspended.push(entry);
      batch.push({ record, entry });
    }
    if (!batch.length) return;
    writeState(lastView);
    for (const { record, entry } of batch) {
      if (entry.pid === entry.shell) freeze(keyOf(entry.pid, entry.start), at);
      if (!signal('suspend', entry.pid)) writeLog(`error: suspend failed for pid ${entry.pid}`);
      else writeLog(`suspend pid ${entry.pid} of session ${record.pid} (${record.reason})`);
    }
    // A process can exec between the listing and the signal: once it is stopped its command
    // line is final, so the record takes it to keep the resume identity check satisfiable.
    const after = listTable();
    for (const { entry } of batch) {
      const row = after.get(entry.pid);
      if (row && startOf(row) === entry.start) entry.command = row.command;
    }
  }

  function stopShell(session, record, shellPid, table, at) {
    const shellRecord = record.suspended.find(p => p.pid === shellPid);
    const shellRow = table.get(shellPid);
    const seconds = frozen.get(keyOf(shellRecord.pid, shellRecord.start))?.seconds ?? 0;
    const minutes = Math.round(seconds / 60);
    const recorded = record.suspended.filter(p => p.shell === shellPid);
    const targets = [];
    const seen = new Set();
    if (sameProcess(shellRow, shellRecord, true)) {
      for (const pid of shellTree(shellPid, table, session.guarded)) {
        const row = table.get(pid);
        const known = recorded.find(p => p.pid === pid);
        if (known && !sameProcess(row, known, true)) continue;
        targets.push({ pid, start: startOf(row) });
        seen.add(pid);
      }
    }
    for (const p of recorded) {
      if (seen.has(p.pid)) continue;
      if (sameProcess(table.get(p.pid), p, true)) targets.push({ pid: p.pid, start: p.start });
      else if (table.get(p.pid)) writeLog(`identity mismatch: pid ${p.pid} is no longer the suspended process, left alone`);
    }
    record.suspended = record.suspended.filter(p => p.shell !== shellPid);
    thaw(keyOf(shellRecord.pid, shellRecord.start), at);
    if (!targets.length) return;
    writeStop(session, shellRow || { command: shellRecord.command }, minutes, at);
    pendingStops.push({
      session_pid: session.pid,
      session_started: session.start,
      shell: shellPid,
      shell_start: shellRecord.start,
      at,
      pids: targets,
    });
    writeState(lastView);
    for (const { pid } of [...targets].reverse()) {
      signal('terminate', pid);
      signal('resume', pid);
    }
    writeLog(`stop shell ${shellPid} of session ${session.pid} after ${minutes} min suspended (${targets.length} processes)`);
    if (!dryRun) {
      try {
        system.notify(stopNotification(session.cwd, minutes));
      } catch { /* notification is best effort */ }
    }
  }

  function forceKills(table, sessions, at) {
    const keep = [];
    for (const stop of pendingStops) {
      if (at - stop.at < KILL_DELAY_MS) {
        keep.push(stop);
        continue;
      }
      const session = sessions.find(s => s.pid === stop.session_pid && s.start === stop.session_started);
      const guarded = session ? session.guarded : protectedPids(table);
      const targets = [];
      const seen = new Set();
      if (sameProcess(table.get(stop.shell), { start: stop.shell_start }, false)) {
        for (const pid of shellTree(stop.shell, table, guarded)) {
          targets.push(pid);
          seen.add(pid);
        }
      }
      for (const p of stop.pids) {
        if (seen.has(p.pid)) continue;
        const row = table.get(p.pid);
        if (sameProcess(row, p, false)) targets.push(p.pid);
        else if (row) writeLog(`identity mismatch: pid ${p.pid} is no longer the stopped process, left alone`);
      }
      for (const pid of [...targets].reverse()) signal('kill', pid);
      if (targets.length) writeLog(`forced kill of ${targets.length} processes left by shell ${stop.shell} of session ${stop.session_pid}`);
    }
    pendingStops = keep;
  }

  function resumeAll(reason = 'exit') {
    if (!records.size) return true;
    const table = listTable();
    if (!table.size) {
      writeLog('error: process table unreadable, suspended processes kept for the next run');
      return false;
    }
    const at = now();
    tick(at);
    for (const record of [...records.values()]) resumeRecord(record, table, reason, at);
    writeState(lastView);
    return true;
  }

  function sample() {
    const at = now();
    const settings = effectiveSettings();
    const watcher = settings.memory_watcher;
    let table = listTable();
    if (!table.size) {
      writeLog('error: process table unreadable, sample skipped');
      return { skipped: true, exit: false, interval_s: watcher.interval_s };
    }
    if (!settings.enabled || watcher.enabled === false) {
      resumeAll(settings.enabled ? 'watcher turned off' : 'plugin paused');
      return { exit: true, reason: settings.enabled ? 'disabled' : 'paused', interval_s: watcher.interval_s };
    }
    tick(at);
    const pressure = readPressure();
    const sessions = detect(table, settings);
    const known = measure(sessions);
    const budget = watcher.budget_gb * GB;
    for (const s of sessions) s.over = s.footprint !== null && s.footprint > budget;
    const byKey = new Map(sessions.map(s => [s.key, s]));
    lastView = { settings, pressure, sessions };
    // Reading footprints can take seconds: identity checks before a resume, terminate or kill
    // use a listing taken after it.
    if (records.size || pendingStops.length) {
      table = listTable();
      if (!table.size) {
        writeLog('error: process table unreadable, sample skipped');
        return { skipped: true, exit: false, interval_s: watcher.interval_s };
      }
    }

    for (const record of [...records.values()]) {
      const key = keyOf(record.pid, record.start);
      if (!byKey.has(key)) {
        resumeRecord(record, table, 'session closed', at);
        continue;
      }
      record.suspended = record.suspended.filter(p => {
        const row = table.get(p.pid);
        if (sameProcess(row, p, false)) return true;
        if (p.pid === p.shell) thaw(keyOf(p.pid, p.start), at);
        if (row) writeLog(`identity mismatch: pid ${p.pid} is no longer the suspended process, left alone`);
        return false;
      });
      if (!record.suspended.length) records.delete(key);
    }
    for (const [shellKey, entry] of frozen) {
      const [pid, ...rest] = shellKey.split(':');
      const row = table.get(Number(pid));
      if ((!row || startOf(row) !== rest.join(':')) && entry.running_since == null) frozen.delete(shellKey);
    }

    forceKills(table, sessions, at);

    const bound = watcher.stop_after_min * 60;
    const reachedBound = record => bound > 0 && Object.values(frozenSecondsOf(record)).some(s => s >= bound);
    const planned = [];

    for (const s of sessions) {
      if (!s.over) noticed.delete(s.key);
    }

    if (pressure.level === 'normal') {
      normalStreak += 1;
      for (const s of sessions) {
        if (s.over && !noticed.has(s.key) && !records.has(s.key)) {
          noticed.add(s.key);
          writeLog(`over budget: session ${s.pid} uses ${Math.round(s.footprint / MB)} MB, nothing suspended under normal pressure`);
        }
      }
      for (const record of [...records.values()]) {
        if (reachedBound(record)) resumeRecord(record, table, 'suspension bound reached under normal pressure', at);
      }
      if (normalStreak >= watcher.resume_after) {
        const first = sessions.find(s => records.has(s.key));
        if (first) resumeRecord(records.get(first.key), table, `${normalStreak} normal samples`, at);
        normalStreak = 0;
      }
    } else {
      normalStreak = 0;
      const target = new Map();
      if (known) {
        for (const s of sessions) if (s.over) target.set(s.key, 'over_budget');
        if (pressure.level === 'critical') {
          const extra = sessions.filter((s, index) => index > 0 && !s.over && s.suspendable.length).pop();
          if (extra) target.set(extra.key, 'critical');
        }
      } else {
        for (const key of records.keys()) target.set(key, records.get(key).reason);
      }
      for (const record of [...records.values()]) {
        const key = keyOf(record.pid, record.start);
        if (!target.has(key)) resumeRecord(record, table, `no longer a target under ${pressure.level} pressure`, at);
      }
      for (const [key, reason] of target) {
        const s = byKey.get(key);
        const record = records.get(key);
        if (record) {
          record.reason = reason;
          if (reason !== 'over_budget' || !known) continue;
          const held = new Set(record.suspended.map(p => p.pid));
          for (const p of s.suspendable) if (!held.has(p.pid)) planned.push({ key, ...p, reason });
        } else {
          for (const p of s.suspendable) planned.push({ key, ...p, reason });
        }
      }
    }

    suspendPlanned(planned, byKey, at);

    if (pressure.level !== 'normal' && bound > 0) {
      for (const record of [...records.values()]) {
        const s = byKey.get(keyOf(record.pid, record.start));
        if (!s) continue;
        const shells = [...new Set(record.suspended.map(p => p.shell))];
        for (const shellPid of shells) {
          const shellKey = shellKeyOf(record, shellPid);
          if (!shellKey || (frozen.get(shellKey)?.seconds ?? 0) < bound) continue;
          stopShell(s, record, shellPid, table, at);
        }
        if (!record.suspended.length) records.delete(keyOf(record.pid, record.start));
      }
    }

    recordPeaks(sessions, at);
    idle = sessions.length ? 0 : idle + 1;
    writeState(lastView);
    if (idle >= IDLE_EXIT_SAMPLES) {
      resumeAll('no session seen');
      return { exit: true, reason: 'idle', interval_s: watcher.interval_s, pressure };
    }
    return {
      exit: false,
      interval_s: watcher.interval_s,
      pressure,
      sessions: buildState(lastView).sessions,
    };
  }

  function status() {
    const settings = effectiveSettings();
    const table = listTable();
    const pressure = readPressure();
    const sessions = table.size ? detect(table, settings) : [];
    measure(sessions);
    const budget = settings.memory_watcher.budget_gb * GB;
    return {
      platform: system.platform,
      can_suspend: system.canSuspend,
      pressure,
      budget_gb: settings.memory_watcher.budget_gb,
      process_table: table.size > 0,
      sessions: sessions.map(s => ({
        pid: s.pid,
        folder: tildify(s.cwd) ?? null,
        footprint_mb: s.footprint === null ? null : Math.round(s.footprint / MB),
        over_budget: s.footprint !== null && s.footprint > budget,
        priority: s.priority,
        suspendable: s.suspendable.length,
        suspended: records.get(s.key)?.suspended.length ?? 0,
      })),
    };
  }

  return { sample, resumeAll, status, suspendedCount: () => [...records.values()].reduce((n, r) => n + r.suspended.length, 0) };
}
