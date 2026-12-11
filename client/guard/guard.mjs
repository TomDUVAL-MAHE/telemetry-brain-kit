import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { readJson, withLock, writeJson } from '../lib/fsx.mjs';
import { stateDir as defaultStateDir } from '../lib/paths.mjs';
import { redact } from '../lib/redact.mjs';
import { loadSettings, normalizeSettings } from '../lib/settings.mjs';
import { capWorkers, heavySegment, isHeavy, readPackageScript, resolveProgram } from './classify.mjs';
import { ancestorsOf, listProcesses as defaultListProcesses, sessionRootOf } from './processes.mjs';
import { splitWords } from './shell.mjs';

const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
const NOTICE_EVENTS = new Set(['PreToolUse', 'PostToolUse', 'PostToolUseFailure']);
const RESERVATION_MS = 30 * 1000;
const QUOTE_LIMIT = 90;

function shorten(text) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > QUOTE_LIMIT ? `${flat.slice(0, QUOTE_LIMIT - 1)}…` : flat;
}

function ago(seconds) {
  if (!Number.isFinite(seconds)) return '';
  const s = Math.max(0, seconds);
  return s < 60 ? `il y a ${Math.round(s)} s` : `il y a ${Math.floor(s / 60)} min`;
}

function logRefusal(dir, now, rule, program, script) {
  mkdirSync(dir, { recursive: true });
  const line = { when: new Date(now).toISOString(), rule, program: program || null, script: script || null };
  appendFileSync(join(dir, 'guard-log.jsonl'), `${JSON.stringify(line)}\n`);
}

function workersReason(found, maxWorkers) {
  const names = [...new Set(found.runners.map(r => r.runner))];
  const verb = names.length > 1 ? 'sont lancés' : 'est lancé';
  return `Refusé : ${names.join(' et ')} ${verb} sans plafond de workers. Par défaut, un worker est ouvert par cœur du processeur, `
    + `ce qui peut saturer la mémoire de la machine. Relance avec la commande corrigée (au plus ${maxWorkers} workers) :\n${found.corrected}`;
}

function heavyReason(occupant, reservation, now, maxHeavy) {
  let quoted;
  let details;
  if (occupant) {
    quoted = occupant.command;
    const when = ago(occupant.elapsed_s);
    details = [when && `lancée ${when}`, occupant.stopped && 'actuellement suspendue'].filter(Boolean).join(', ');
  } else {
    quoted = reservation.command;
    const when = ago((now - Date.parse(reservation.when)) / 1000);
    details = `réservée par une autre session${when ? ` ${when}` : ''}`;
  }
  const limit = maxHeavy === 1
    ? 'Une seule commande lourde (build, test, installation) à la fois'
    : `Au plus ${maxHeavy} commandes lourdes (build, test, installation) à la fois`;
  return `Refusé : une commande lourde tourne déjà sur la machine : \`${shorten(quoted)}\`${details ? ` (${details})` : ''}. `
    + `${limit}, pour protéger la mémoire de la machine. Avance sur un travail qui ne demande ni build, ni test, ni installation, `
    + 'et relance cette commande plus tard.';
}

function noticeText(stops, maxWorkers) {
  const commands = stops.map(stop => `\`${shorten(stop.command)}\``).join(', ');
  return [
    '<telemetry-brain-kit-memory>',
    stops.length === 1
      ? `Le garde-mémoire a arrêté une commande lancée par cette session : ${commands}.`
      : `Le garde-mémoire a arrêté des commandes lancées par cette session : ${commands}.`,
    "La mémoire de la machine était sous pression et cette session dépassait son budget mémoire. Ce n'est pas un défaut du code.",
    'Dis-le à la personne en une ligne.',
    `Pour relancer : plafonne les workers (--maxWorkers=${maxWorkers}), ne lance que les tests touchés, et une seule commande lourde à la fois.`,
    '</telemetry-brain-kit-memory>',
  ].join('\n');
}

// A live process is judged by its own argv, not by shell text it carries: `bash -c "npm run
// build && npm run dev"` outlives the build and must not keep blocking.
function heavyOccupants(table, hookParentPid, readScript) {
  const own = new Set([hookParentPid, ...ancestorsOf(hookParentPid, table)]);
  const heavy = new Set();
  for (const row of table.values()) {
    if (own.has(row.pid)) continue;
    if (isHeavy(resolveProgram(splitWords(row.command), null, readScript), readScript)) heavy.add(row.pid);
  }
  return [...heavy]
    .filter(pid => sessionRootOf(pid, table) !== null && !ancestorsOf(pid, table).some(a => heavy.has(a)))
    .map(pid => table.get(pid));
}

function reserveOrBlock(dir, sessionId, segment, now, occupants, maxHeavy) {
  const file = join(dir, 'heavy-reservations.json');
  return withLock(file, () => {
    const data = readJson(file, null);
    const list = data && Array.isArray(data.reservations) ? data.reservations : [];
    const valid = list.filter(r => r && now - Date.parse(r.when) < RESERVATION_MS);
    const others = valid.filter(r => r.session_id !== sessionId);
    if (occupants.length + others.length >= maxHeavy) {
      writeJson(file, { reservations: valid });
      return others[0] || null;
    }
    const mine = { session_id: sessionId ?? null, when: new Date(now).toISOString(), command: shorten(redact(segment)) };
    writeJson(file, { reservations: [...others, mine] });
    return undefined;
  });
}

function takeNotice(dir, hookParentPid, processes, maxWorkers) {
  const file = join(dir, 'watcher-stops.json');
  const data = readJson(file, null);
  if (!data || !Array.isArray(data.stops) || !data.stops.length) return null;
  const table = processes();
  const root = sessionRootOf(hookParentPid, table);
  if (root === null) return null;
  const started = String(table.get(root).started);
  const ours = stop => Boolean(stop) && Number(stop.session_pid) === root && String(stop.session_started) === started;
  const taken = withLock(file, () => {
    const current = readJson(file, null);
    const stops = current && Array.isArray(current.stops) ? current.stops : [];
    const mine = stops.filter(ours);
    if (mine.length) writeJson(file, { ...current, stops: stops.filter(stop => !ours(stop)) });
    return mine;
  });
  return taken.length ? noticeText(taken, maxWorkers) : null;
}

export function decide(input, deps = {}) {
  try {
    if (!input || !SHELL_TOOLS.has(input.tool_name)) return null;
    const event = input.hook_event_name;
    const settings = deps.settings ? normalizeSettings(deps.settings) : loadSettings();
    const guard = settings.heavy_guard;
    const dir = deps.stateDir ?? defaultStateDir();
    const readScript = deps.readScript ?? readPackageScript;
    const now = deps.now ?? Date.now();
    const hookParentPid = deps.hookParentPid ?? process.ppid;
    const list = deps.listProcesses ?? defaultListProcesses;
    let table = null;
    const processes = () => (table ??= list());
    const command = typeof input.tool_input?.command === 'string' ? input.tool_input.command : '';
    const cwd = typeof input.cwd === 'string' ? input.cwd : null;

    let reason = null;
    if (event === 'PreToolUse' && guard.enabled && command) {
      const found = capWorkers(command, cwd, guard.max_workers, readScript);
      if (found) {
        reason = workersReason(found, guard.max_workers);
        logRefusal(dir, now, 'workers', found.runners[0].runner, found.runners[0].script);
      } else if (guard.max_heavy > 0) {
        const segment = heavySegment(command, cwd, readScript);
        if (segment !== null) {
          const occupants = heavyOccupants(processes(), hookParentPid, readScript);
          const blocker = reserveOrBlock(dir, input.session_id, segment, now, occupants, guard.max_heavy);
          if (blocker !== undefined) {
            reason = heavyReason(occupants[0], blocker, now, guard.max_heavy);
            const resolved = resolveProgram(splitWords(segment), cwd, readScript) || {};
            logRefusal(dir, now, 'heavy', resolved.program, resolved.script);
          }
        }
      }
    }

    const notice = NOTICE_EVENTS.has(event) && deps.notices !== false ? takeNotice(dir, hookParentPid, processes, guard.max_workers) : null;
    if (reason) {
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: notice ? `${reason}\n\n${notice}` : reason,
        },
      };
    }
    if (notice) return { hookSpecificOutput: { hookEventName: event, additionalContext: notice } };
    return null;
  } catch {
    return null;
  }
}
