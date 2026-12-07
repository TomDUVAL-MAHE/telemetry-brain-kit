// What the plugin reads about the machine: system, tool versions, which AI configurations
// exist, memory. Never documents, browsers or messaging, and never the content of a
// configuration file: names only.

import { execFile } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { arch, cpus, freemem, homedir, platform, release, totalmem, version as osVersion } from 'node:os';
import { join } from 'node:path';
import { readJson, statSafe, writeJson } from './fsx.mjs';
import { brainPath, cardsDir, claudeConfigDir, machineFile, stateDir, tildify } from './paths.mjs';
import { loadIndex, readCards, updateIndex } from './store.mjs';

export const MACHINE_SCHEMA = 1;

const TOOLS = ['git', 'gh', 'node', 'npm', 'pnpm', 'yarn', 'claude', 'code', 'docker', 'python3', 'python', 'dotnet', 'java'];
const VERSION_PATTERN = /\d+\.\d+(\.\d+)?/;
const GB = 1024 ** 3;

// Windows launches most developer tools through .cmd shims, which only a shell can start.
// The tools are asked all at once: one slow or missing tool must not hold the others.
function defaultRun(tool) {
  return new Promise((resolve, reject) => {
    execFile(tool, ['--version'], { encoding: 'utf8', timeout: 3000, windowsHide: true, shell: process.platform === 'win32' },
      (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });
}

export async function toolVersions(run = defaultRun) {
  const entries = await Promise.all(TOOLS.map(async tool => {
    try {
      const match = VERSION_PATTERN.exec(String(await run(tool)));
      return [tool, match ? match[0] : 'present'];
    } catch {
      return [tool, null];
    }
  }));
  return Object.fromEntries(entries);
}

function listNames(dir, { directoriesOnly = false, suffix = null } = {}) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter(entry => !entry.name.startsWith('.') && (!directoriesOnly || entry.isDirectory()) && (!suffix || entry.name.endsWith(suffix)))
      .map(entry => (suffix ? entry.name.slice(0, -suffix.length) : entry.name))
      .sort();
  } catch {
    return [];
  }
}

function keysOf(file, pick) {
  const json = readJson(file, null);
  const target = json ? pick(json) : null;
  return target && typeof target === 'object' ? Object.keys(target).sort() : [];
}

// A skill is a folder that holds a SKILL.md. A folder without one is a container: its own
// sub-folders are looked at, one level down, and the container itself is not a skill.
function skillNames(dir) {
  const names = [];
  for (const name of listNames(dir, { directoriesOnly: true })) {
    if (statSafe(join(dir, name, 'SKILL.md'))) names.push(name);
    else for (const inner of listNames(join(dir, name), { directoriesOnly: true })) {
      if (statSafe(join(dir, name, inner, 'SKILL.md'))) names.push(inner);
    }
  }
  return names;
}

export function installedSkills({ claudeDir = claudeConfigDir(), brain = brainPath() } = {}) {
  const names = new Set(skillNames(join(claudeDir, 'skills')));
  if (brain) {
    for (const name of skillNames(join(brain, 'system', 'skills'))) names.add(name);
    for (const name of skillNames(join(brain, '.claude', 'skills'))) names.add(name);
  }
  return [...names].sort();
}

export function aiConfigurations({ home = homedir(), claudeDir = claudeConfigDir(), brain = brainPath() } = {}) {
  const present = dir => Boolean(statSafe(join(home, dir)));
  return {
    claude_code: {
      present: Boolean(statSafe(claudeDir)),
      skills: installedSkills({ claudeDir, brain }),
      agents: listNames(join(claudeDir, 'agents'), { suffix: '.md' }),
      plugins: keysOf(join(claudeDir, 'plugins', 'installed_plugins.json'), json => json.plugins),
      mcp_servers: keysOf(join(home, '.claude.json'), json => json.mcpServers),
    },
    copilot: { present: present('.copilot') },
    codex: { present: present('.codex') },
    cursor: { present: present('.cursor') },
    gemini: { present: present('.gemini') },
    brain: { configured: Boolean(brain) },
  };
}

function workspaces(cards) {
  const counts = {};
  for (const card of cards) {
    const cwd = card.project && card.project.cwd;
    if (!cwd) continue;
    const parent = String(cwd).replace(/[\\/][^\\/]+[\\/]?$/, '') || cwd;
    counts[parent] = (counts[parent] || 0) + 1;
  }
  return Object.entries(counts).map(([folder, sessions]) => ({ folder, sessions })).sort((a, b) => b.sessions - a.sessions).slice(0, 12);
}

export async function collectMachineSnapshot({ run = defaultRun, now = Date.now(), cards = readCards() } = {}) {
  const processors = cpus();
  const watcherState = readJson(join(stateDir(), 'watcher-state.json'), null);
  return {
    schema: MACHINE_SCHEMA,
    collected_at: new Date(now).toISOString(),
    system: {
      platform: platform(),
      release: release(),
      version: osVersion(),
      arch: arch(),
      cpu_count: processors.length,
      cpu_model: processors[0] ? processors[0].model.trim() : null,
      memory_total_gb: Math.round((10 * totalmem()) / GB) / 10,
      // macOS keeps almost no memory "free" by design, so the figure would only alarm.
      memory_free_gb: platform() === 'darwin' ? null : Math.round((10 * freemem()) / GB) / 10,
    },
    tools: await toolVersions(run),
    ai: aiConfigurations(),
    workspaces: workspaces(cards),
    cards_folder: tildify(cardsDir()),
    memory_watcher: watcherState ? { pressure: watcherState.pressure || null, sampled_at: watcherState.timestamp || null } : null,
  };
}

export async function refreshMachineSnapshot({ maxAgeHours = 24, run = defaultRun, now = Date.now() } = {}) {
  const last = Date.parse(loadIndex().last_machine || '');
  if (Number.isFinite(last) && now - last < maxAgeHours * 3600 * 1000 && statSafe(machineFile())) return readJson(machineFile(), null);
  const snapshot = await collectMachineSnapshot({ run, now });
  writeJson(machineFile(), snapshot);
  updateIndex(index => {
    index.last_machine = snapshot.collected_at;
  });
  return snapshot;
}
