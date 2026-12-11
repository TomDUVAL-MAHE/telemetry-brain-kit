// Names the git repository a session ran in, so that two worktrees, or two clones of the
// same remote, count as one project. Reads the files git leaves on disk; runs no command.

import { readFileSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, resolve } from 'node:path';

function readText(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function kindOf(p) {
  try {
    const st = statSync(p);
    return st.isDirectory() ? 'dir' : st.isFile() ? 'file' : null;
  } catch {
    return null;
  }
}

function gitDirOf(cwd) {
  let dir = resolve(cwd);
  for (;;) {
    const candidate = resolve(dir, '.git');
    const kind = kindOf(candidate);
    if (kind === 'dir') return candidate;
    if (kind === 'file') {
      const match = /^gitdir:\s*(.+?)\s*$/m.exec(readText(candidate) || '');
      return match ? resolve(dir, match[1]) : null;
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function commonDirOf(gitDir) {
  const pointer = (readText(resolve(gitDir, 'commondir')) || '').trim();
  return pointer ? resolve(gitDir, pointer) : gitDir;
}

function originUrl(commonDir) {
  const config = readText(resolve(commonDir, 'config'));
  if (!config) return null;
  let inOrigin = false;
  for (const line of config.split(/\r?\n/)) {
    const section = /^\s*\[\s*([^\]]+?)\s*\]/.exec(line);
    if (section) {
      inOrigin = /^remote\s+"origin"$/.test(section[1]);
      continue;
    }
    const url = inOrigin && /^\s*url\s*=\s*(.+?)\s*$/.exec(line);
    if (url) return url[1];
  }
  return null;
}

// Only the last segment of the remote is kept, never the address itself, which may carry a
// user name or a token.
function lastSegment(text) {
  const parts = String(text).replace(/[\\/]+$/, '').split(/[\\/:]/).filter(Boolean);
  const last = parts.length ? parts[parts.length - 1] : '';
  return last.replace(/\.git$/, '') || null;
}

// The project label of a working folder: the name of the origin remote when there is one,
// otherwise the folder of the main worktree (or of a bare repository). Null outside git, or
// when the folder is gone: the caller then keeps the folder name.
export function repoLabel(cwd) {
  if (typeof cwd !== 'string' || !cwd || !isAbsolute(cwd)) return null;
  try {
    const gitDir = gitDirOf(cwd);
    if (!gitDir || kindOf(gitDir) !== 'dir') return null;
    const common = commonDirOf(gitDir);
    const url = originUrl(common);
    if (url) return lastSegment(url);
    return basename(common) === '.git' ? basename(dirname(common)) || null : lastSegment(common);
  } catch {
    return null;
  }
}
