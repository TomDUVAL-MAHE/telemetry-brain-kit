import {
  closeSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync,
  rmdirSync, statSync, writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export function isMainModule(importMetaUrl) {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(importMetaUrl));
  } catch {
    return false;
  }
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeText(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  try {
    renameSync(tmp, file);
  } catch (error) {
    // Windows refuses to rename over a file another process holds open: fall back to a
    // plain write rather than losing the data.
    try {
      writeFileSync(file, text);
    } finally {
      rmSync(tmp, { force: true });
    }
    if (!statSafe(file)) throw error;
  }
}

export function writeJson(file, value) {
  writeText(file, JSON.stringify(value, null, 2) + '\n');
}

export function statSafe(p) {
  try {
    return statSync(p);
  } catch {
    return null;
  }
}

export function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// A lock older than `staleMs` is taken over. When the lock cannot be taken in time, `fn`
// still runs: a hook must never hang a session because of a lock.
function acquireLock(lockDir, waitMs, staleMs) {
  mkdirSync(dirname(lockDir), { recursive: true });
  const started = Date.now();
  while (Date.now() - started < waitMs) {
    try {
      mkdirSync(lockDir);
      return true;
    } catch {
      const st = statSafe(lockDir);
      if (st && Date.now() - st.mtimeMs > staleMs) {
        try { rmdirSync(lockDir); } catch { /* another process got there first */ }
      }
      sleepSync(25);
    }
  }
  return false;
}

function releaseLock(lockDir, held) {
  if (!held) return;
  try { rmdirSync(lockDir); } catch { /* already gone */ }
}

export function tryLock(target, { staleMs = 10000 } = {}) {
  return acquireLock(`${target}.lock`, 0, staleMs) || acquireLock(`${target}.lock`, 60, staleMs);
}

export function unlock(target) {
  releaseLock(`${target}.lock`, true);
}

export function isLocked(target, { staleMs = 10000 } = {}) {
  const st = statSafe(`${target}.lock`);
  return Boolean(st) && Date.now() - st.mtimeMs <= staleMs;
}

export function withLock(target, fn, { waitMs = 2000, staleMs = 10000 } = {}) {
  const lockDir = `${target}.lock`;
  const held = acquireLock(lockDir, waitMs, staleMs);
  try {
    return fn();
  } finally {
    releaseLock(lockDir, held);
  }
}

export async function withLockAsync(target, fn, { waitMs = 2000, staleMs = 10000 } = {}) {
  const lockDir = `${target}.lock`;
  const held = acquireLock(lockDir, waitMs, staleMs);
  try {
    return await fn();
  } finally {
    releaseLock(lockDir, held);
  }
}

// Streams line by line: a session log can weigh hundreds of megabytes.
export function forEachLine(file, onLine, { maxLineBytes = 32 * 1024 * 1024 } = {}) {
  const fd = openSync(file, 'r');
  try {
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    let pending = [];
    let pendingBytes = 0;
    let skipping = false;
    for (;;) {
      const read = readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      let from = 0;
      for (;;) {
        const nl = chunk.indexOf(10, from);
        if (nl === -1 || nl >= read) break;
        if (!skipping) {
          pending.push(Buffer.from(chunk.subarray(from, nl)));
          onLine(Buffer.concat(pending).toString('utf8'));
        }
        pending = [];
        pendingBytes = 0;
        skipping = false;
        from = nl + 1;
      }
      if (from < read && !skipping) {
        pending.push(Buffer.from(chunk.subarray(from, read)));
        pendingBytes += read - from;
        if (pendingBytes > maxLineBytes) {
          pending = [];
          pendingBytes = 0;
          skipping = true;
        }
      }
    }
    if (!skipping && pending.length) onLine(Buffer.concat(pending).toString('utf8'));
  } finally {
    closeSync(fd);
  }
}
