import { spawn as defaultSpawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listProcesses as defaultListProcesses } from '../guard/processes.mjs';
import { readJson } from '../lib/fsx.mjs';
import { HOME_OVERRIDE_ENV, stateDir as defaultStateDir } from '../lib/paths.mjs';
import { hookActive, loadSettings } from '../lib/settings.mjs';
import { STATE_FILE } from './core.mjs';
import { isAlive, LOCK_FILE, lockHolder } from './daemon.mjs';

export const PROVEN_PLATFORMS = ['darwin'];
const DAEMON = join(dirname(fileURLToPath(import.meta.url)), 'daemon.mjs');

export function watcherWanted(settings, platform = process.platform) {
  if (!settings || !settings.enabled || !hookActive(settings, 'memory-watcher')) return false;
  const mode = settings.memory_watcher ? settings.memory_watcher.enabled : 'auto';
  return mode === true || (mode === 'auto' && PROVEN_PLATFORMS.includes(platform));
}

function holderOf(deps) {
  const dir = deps.stateDir ?? defaultStateDir();
  const platform = deps.platform ?? process.platform;
  const listProcesses = deps.listProcesses ?? (() => defaultListProcesses({ platform }));
  return { dir, holder: lockHolder(join(dir, LOCK_FILE), { listProcesses, alive: deps.alive ?? isAlive }) };
}

// A redirected home means a test or a trial: its lock would not see the regular watcher, and
// two watchers would act on the same machine.
export function ensureWatcher(settings, deps = {}) {
  try {
    const env = deps.env ?? process.env;
    if (env[HOME_OVERRIDE_ENV] || !watcherWanted(settings, deps.platform ?? process.platform)) return false;
    const { holder } = holderOf(deps);
    if (holder.state === 'live' || holder.state === 'unknown') return false;
    const child = (deps.spawn ?? defaultSpawn)(process.execPath, [DAEMON, 'run'], {
      detached: true, stdio: 'ignore', windowsHide: true,
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export function watcherStatus(deps = {}) {
  try {
    const { dir, holder } = holderOf(deps);
    const settings = deps.settings ?? loadSettings();
    return {
      wanted: watcherWanted(settings, deps.platform ?? process.platform),
      running: holder.state === 'live' || holder.state === 'unknown',
      pid: holder.state === 'live' || holder.state === 'unknown' ? holder.pid : null,
      state: readJson(join(dir, STATE_FILE), null),
    };
  } catch {
    return { wanted: false, running: false, pid: null, state: null };
  }
}

export function stopWatcher(deps = {}) {
  try {
    const { holder } = holderOf(deps);
    if (holder.state !== 'live') return false;
    (deps.kill ?? process.kill.bind(process))(holder.pid, 'SIGTERM');
    return true;
  } catch {
    return false;
  }
}
