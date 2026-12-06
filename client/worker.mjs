#!/usr/bin/env node
// Runs detached from the hooks: the end-of-session hook has about a second and a half
// before the tool gives up on it, far too little to read a long session log.

import { join } from 'node:path';
import { bootstrap } from './lib/bootstrap.mjs';
import { isMainModule, sleepSync, withLockAsync } from './lib/fsx.mjs';
import { stateDir } from './lib/paths.mjs';
import { applyRetention, catchUp } from './lib/store.mjs';

function argValue(name) {
  const at = process.argv.indexOf(name);
  return at > -1 ? process.argv[at + 1] || null : null;
}

async function optional(path, run) {
  try {
    return await run(await import(path));
  } catch {
    return null;
  }
}

export async function runWorker({ transcript = null, budgetMs = 20000 } = {}) {
  const { settings } = bootstrap();
  if (!settings.enabled) return { skipped: 'paused' };
  return withLockAsync(join(stateDir(), 'worker'), async () => {
    const caught = catchUp({ settings, first: transcript, budgetMs });
    const purged = applyRetention(settings);
    await optional('./lib/machine.mjs', m => m.refreshMachineSnapshot({ maxAgeHours: 24 }));
    await optional('../report/render.mjs', m => m.writeReport());
    return { ...caught, purged };
  }, { waitMs: 15000, staleMs: 120000 });
}

if (isMainModule(import.meta.url)) {
  const transcript = argValue('--transcript');
  if (transcript) sleepSync(400);
  runWorker({ transcript }).then(
    result => {
      if (process.argv.includes('--print')) process.stdout.write(JSON.stringify(result) + '\n');
      process.exit(0);
    },
    () => process.exit(0),
  );
}
