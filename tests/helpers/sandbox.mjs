import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sleepSync } from '../../client/lib/fsx.mjs';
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
    // Nothing is recorded without the person's consent, and nothing from before it: most
    // tests start from a yes given long before their made-up sessions.
    consent(answer = 'accepted', at = '2000-01-01T00:00:00.000Z') {
      mkdirSync(this.stateDir, { recursive: true });
      writeFileSync(join(this.stateDir, 'consent.json'), JSON.stringify({ version: 1, consent: answer, at, plugin_version: '0.0.0-test' }));
    },
    use() {
      for (const [key, value] of Object.entries(overrides)) {
        saved[key] = process.env[key];
        process.env[key] = value;
      }
    },
    waitForWorker(timeoutMs = 15000) {
      const lock = join(home, '.brain-kit', 'telemetry-state', 'worker.lock');
      const started = Date.now();
      sleepSync(150);
      while (existsSync(lock) && Date.now() - started < timeoutMs) sleepSync(100);
    },
    cleanup() {
      this.waitForWorker();
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      removeDir(root);
    },
  };
}
