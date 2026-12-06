#!/usr/bin/env node
// Runs detached from the hooks: the end-of-session hook has about a second and a half
// before the tool gives up on it, far too little to read a long session log.

import { join } from 'node:path';
import { bootstrap } from './lib/bootstrap.mjs';
import { isLocked, isMainModule, sleepSync, tryLock, unlock } from './lib/fsx.mjs';
import { stateDir } from './lib/paths.mjs';
import { applyRetention, catchUp, processSession } from './lib/store.mjs';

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

const LOCK_STALE_MS = 120000;

// The card of the session that just ended is written first and without waiting for anyone.
// The catch-up of older sessions runs in one worker at a time; a second worker only waits
// for it, then refreshes the page so it shows the new card.
export async function runWorker({ transcript = null, budgetMs = 20000 } = {}) {
  const { settings } = bootstrap();
  if (!settings.enabled) return { skipped: 'paused' };
  const ended = transcript ? processSession(transcript, { settings }) : null;
  const lock = join(stateDir(), 'worker');
  let caught = { processed: 0, cards: 0, remaining: null };
  let purged = 0;
  if (tryLock(lock, { staleMs: LOCK_STALE_MS })) {
    try {
      caught = catchUp({ settings, budgetMs });
      purged = applyRetention(settings);
      await optional('./lib/machine.mjs', m => m.refreshMachineSnapshot({ maxAgeHours: 24 }));
      await optional('../report/render.mjs', m => m.writeReport());
    } finally {
      unlock(lock);
    }
  } else {
    const started = Date.now();
    while (isLocked(lock, { staleMs: LOCK_STALE_MS }) && Date.now() - started < 45000) sleepSync(200);
    await optional('../report/render.mjs', m => m.writeReport());
  }
  return { ...caught, purged, ended: ended ? ended.status : null };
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
