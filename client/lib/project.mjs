// Names the git repository a session ran in, so that two worktrees, or two clones of the
// same remote, count as one project. Reads the files git leaves on disk; runs no command.

import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { userHome } from './paths.mjs';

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

// The home folder carries the account name: a project that is the home folder, or that bears
// the account name, is called `~`. A folder right under `/Users`, `/home` or `C:\Users` counts
// as a home folder, whoever it belongs to.
const HOME_FOLDER = /^(?:[A-Za-z]:)?[\\/](?:Users|home)[\\/][^\\/]+[\\/]*$/i;
const trimmed = p => String(p).replace(/[\\/]+$/, '');
const fold = p => (/^[a-zA-Z]:[\\/]/.test(p) ? p.toLowerCase() : p);
const homes = () => [...new Set([homedir(), userHome()])].filter(Boolean).map(trimmed);

function isHomeFolder(p) {
  return HOME_FOLDER.test(p) || homes().some(home => fold(home) === fold(trimmed(p)));
}

// Also applied to a project name already on a card or in a reference, written before this rule.
export function withoutAccountName(name) {
  if (typeof name !== 'string' || !name) return name;
  const accounts = homes().map(home => home.split(/[\\/]/).pop().toLowerCase()).filter(Boolean);
  return accounts.includes(name.toLowerCase()) ? '~' : name;
}

// The label of a working folder: its last segment, or `~` for the home folder.
export function folderLabel(cwd) {
  if (typeof cwd !== 'string' || !cwd) return null;
  if (isHomeFolder(cwd)) return '~';
  return withoutAccountName(trimmed(cwd).split(/[\\/]/).filter(Boolean).pop() || null);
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
    const root = basename(common) === '.git' ? dirname(common) : common;
    if (isHomeFolder(root)) return '~';
    const url = originUrl(common);
    if (url) return withoutAccountName(lastSegment(url));
    return withoutAccountName(basename(common) === '.git' ? basename(root) || null : lastSegment(common));
  } catch {
    return null;
  }
}
