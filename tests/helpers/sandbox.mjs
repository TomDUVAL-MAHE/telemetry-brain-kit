import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempDir, removeDir } from './transcript.mjs';

// A throwaway home and a throwaway AI-tool config dir, so a test never reads or writes the
// real ones. `use()` points the current process at them; `childEnv` does it for a child.
export function makeSandbox() {
  const root = makeTempDir('tbk-sandbox-');
  const home = join(root, 'home');
  const claudeDir = join(root, 'claude-config');
  const projectsDir = join(claudeDir, 'projects');
  mkdirSync(home, { recursive: true });
  mkdirSync(projectsDir, { recursive: true });
  const overrides = { TELEMETRY_BRAIN_KIT_HOME: home, CLAUDE_CONFIG_DIR: claudeDir };
  const saved = {};
  return {
    root,
    home,
    claudeDir,
    projectsDir,
    kitDir: join(home, '.brain-kit'),
    stateDir: join(home, '.brain-kit', 'telemetry-state'),
    childEnv: { ...process.env, ...overrides, HOME: home, USERPROFILE: home },
    use() {
      for (const [key, value] of Object.entries(overrides)) {
        saved[key] = process.env[key];
        process.env[key] = value;
      }
    },
    cleanup() {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      removeDir(root);
    },
  };
}
