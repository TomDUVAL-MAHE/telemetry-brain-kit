import { join, posix, win32 } from 'node:path';
import { readJson } from '../lib/fsx.mjs';
import { userHome } from '../lib/paths.mjs';
import { splitSegments, splitWords } from './shell.mjs';

const MAX_DEPTH = 4;
const MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const PACKAGE_RUNNERS = new Set(['npx', 'pnpx', 'bunx']);
const EXTENSIONS = /\.(cmd|exe|bat|ps1|js|mjs|cjs)$/;
const GENERIC_ENTRIES = new Set(['cli', 'index', 'bin']);
const ENTRY_ALIASES = new Map([['npm-cli', 'npm'], ['npx-cli', 'npx']]);
const TOOL_DIRS = new Map([
  ['playwright', 'playwright'], ['@playwright', 'playwright'], ['playwright-core', 'playwright'],
  ['webpack', 'webpack'], ['webpack-cli', 'webpack'], ['rollup', 'rollup'], ['typescript', 'tsc'],
  ['next', 'next'], ['vite', 'vite'], ['vitest', 'vitest'], ['jest', 'jest'], ['jest-cli', 'jest'], ['nx', 'nx'],
]);
const WRAPPER_VALUE_OPTIONS = {
  env: new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string']),
  time: new Set(['-o', '-f']),
  nice: new Set(['-n']),
  nohup: new Set(),
  command: new Set(),
  exec: new Set(['-a']),
  caffeinate: new Set(['-t', '-w']),
};
const NODE_VALUE_OPTIONS = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '-C', '--conditions']);
const NPX_VALUE_OPTIONS = new Set(['-p', '--package', '-c', '--call']);
const NODE_EVAL_OPTIONS = new Set(['-e', '--eval', '-p', '--print']);
const DIR_OPTIONS = new Set(['-C', '--dir', '--prefix', '--cwd']);
const SCOPE_OPTIONS = new Set(['--filter', '-F', '--workspace']);
const INSTALL_SUBS = new Set(['install', 'i', 'ci', 'add']);
const DIR_COMMANDS = new Set(['cd', 'pushd', 'set-location', 'sl', 'chdir']);
const INFO_FLAGS = new Set(['--version', '--help', '-h']);
const WATCH_FLAGS = new Set(['--watch', '--watchAll', '--watch=true', '--watchAll=true']);

const isAssignment = word => /^[A-Za-z_][A-Za-z0-9_]*=/.test(word);
const isWindowsPath = p => /^[A-Za-z]:[\\/]|^\\\\/.test(p);
const positionals = args => args.filter(a => !a.startsWith('-'));

function programName(word) {
  const parts = String(word).toLowerCase().split(/[\\/]+/).filter(Boolean);
  let base = (parts.pop() || '').replace(EXTENSIONS, '');
  if (base.lastIndexOf('@') > 0) base = base.slice(0, base.lastIndexOf('@'));
  if (ENTRY_ALIASES.has(base)) return ENTRY_ALIASES.get(base);
  if (GENERIC_ENTRIES.has(base)) {
    for (let k = parts.length - 1; k >= 0; k--) {
      if (TOOL_DIRS.has(parts[k])) return TOOL_DIRS.get(parts[k]);
    }
  }
  return base;
}

export function readPackageScript(dir, name) {
  if (!dir || !name) return null;
  const pkg = readJson(join(dir, 'package.json'), null);
  const script = pkg && pkg.scripts && pkg.scripts[name];
  return typeof script === 'string' ? script : null;
}

function resolveDir(base, target) {
  if (target === '~' || target.startsWith('~/') || target.startsWith('~\\')) return join(userHome(), target.slice(2));
  if (isWindowsPath(target)) return win32.normalize(target);
  if (target.startsWith('/')) return posix.normalize(target);
  if (base === null || base === undefined) return null;
  return (isWindowsPath(base) ? win32 : posix).join(base, target);
}

function changedDir(words, dir) {
  if (!DIR_COMMANDS.has(words[0].toLowerCase())) return undefined;
  const args = words.slice(1);
  let target;
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (/^-(path|literalpath)$/i.test(a)) {
      target = args[k + 1];
      break;
    }
    if (a === '--' || (a.startsWith('-') && a !== '-')) continue;
    target = a;
    break;
  }
  if (target === undefined) return userHome();
  if (target === '-') return null;
  return resolveDir(dir, target);
}

function walk(command, cwd, visit) {
  let dir = cwd ?? null;
  for (const segment of splitSegments(command)) {
    const words = splitWords(segment.text);
    if (!words.length) continue;
    const next = changedDir(words, dir);
    if (next !== undefined) {
      dir = next;
      continue;
    }
    const result = visit(segment, words, dir);
    if (result !== undefined) return result;
  }
  return undefined;
}

function skipOptions(words, i, valueOptions) {
  while (i < words.length && words[i].startsWith('-') && words[i] !== '-') {
    if (words[i] === '--') return i + 1;
    i += valueOptions.has(words[i]) ? 2 : 1;
  }
  return i;
}

function scriptArgsOf(manager, rest) {
  if (manager !== 'npm') return rest[0] === '--' ? rest.slice(1) : rest;
  const cut = rest.indexOf('--');
  if (cut === -1) return positionals(rest);
  return [...positionals(rest.slice(0, cut)), ...rest.slice(cut + 1)];
}

function resolveManager(manager, words, i, dir, readScript, depth) {
  const start = i;
  while (i < words.length && words[i].startsWith('-') && words[i] !== '--') {
    const [flag, inline] = words[i].split(/=(.*)/s);
    const takesValue = DIR_OPTIONS.has(flag) || SCOPE_OPTIONS.has(flag) || (flag === '-w' && manager === 'npm');
    const value = inline !== undefined ? inline : takesValue ? words[i + 1] : undefined;
    if (DIR_OPTIONS.has(flag) && value !== undefined) dir = resolveDir(dir, value);
    if (SCOPE_OPTIONS.has(flag) || flag === '-w') dir = null;
    i += takesValue && inline === undefined ? 2 : 1;
  }
  if (words[i] === '--') i++;
  const base = { program: manager, args: words.slice(start), dir, manager };
  const sub = words[i];
  if (sub === undefined) return manager === 'yarn' && start === words.length ? { ...base, sub: 'install' } : base;
  const rest = words.slice(i + 1);
  if (sub === 'exec' || sub === 'dlx' || sub === 'x') {
    const inner = resolveFrom(rest, skipOptions(rest, 0, new Set()), dir, readScript, depth);
    return inner && { ...inner, via: inner.via || manager };
  }
  if (sub === 'run' || sub === 'run-script') {
    const k = skipOptions(rest, 0, new Set());
    if (k >= rest.length) return { ...base, sub: 'run' };
    return { ...base, sub: 'run', script: rest[k], scriptArgs: scriptArgsOf(manager, rest.slice(k + 1)) };
  }
  if (INSTALL_SUBS.has(sub)) return { ...base, sub: 'install' };
  if (manager === 'bun' && sub === 'test') return { ...base, sub: 'test' };
  if (sub === 'test' || sub === 't') return { ...base, sub: 'test', script: 'test', scriptArgs: scriptArgsOf(manager, rest) };
  if (manager !== 'npm' && !sub.startsWith('-')) {
    if (dir === null || readScript(dir, sub) !== null) {
      return { ...base, sub: 'run', script: sub, scriptArgs: scriptArgsOf(manager, rest) };
    }
    const inner = resolveFrom(words, i, dir, readScript, depth);
    return inner && { ...inner, via: inner.via || manager };
  }
  return { ...base, sub };
}

function resolveFrom(words, i, dir, readScript, depth) {
  if (depth > MAX_DEPTH) return null;
  while (i < words.length && isAssignment(words[i])) i++;
  if (i >= words.length) return null;
  const name = programName(words[i]);
  if (Object.hasOwn(WRAPPER_VALUE_OPTIONS, name)) {
    if (name === 'command' && /^-[vV]$/.test(words[i + 1] || '')) return null;
    let k = skipOptions(words, i + 1, WRAPPER_VALUE_OPTIONS[name]);
    while (name === 'env' && k < words.length && isAssignment(words[k])) k++;
    return resolveFrom(words, k, dir, readScript, depth);
  }
  if (PACKAGE_RUNNERS.has(name)) {
    let k = i + 1;
    while (k < words.length && words[k].startsWith('-')) {
      if (words[k] === '--') {
        k++;
        break;
      }
      k += NPX_VALUE_OPTIONS.has(words[k]) ? 2 : 1;
    }
    const inner = resolveFrom(words, k, dir, readScript, depth);
    return inner && { ...inner, via: inner.via || name };
  }
  if (name === 'node') {
    let k = i + 1;
    while (k < words.length && words[k].startsWith('-')) {
      if (NODE_EVAL_OPTIONS.has(words[k])) return { program: 'node', args: words.slice(i + 1), dir };
      if (words[k] === '--') {
        k++;
        break;
      }
      k += NODE_VALUE_OPTIONS.has(words[k]) ? 2 : 1;
    }
    if (k >= words.length) return { program: 'node', args: words.slice(i + 1), dir };
    const inner = resolveFrom(words, k, dir, readScript, depth);
    return inner && { ...inner, via: inner.via || 'node' };
  }
  if (MANAGERS.has(name)) return resolveManager(name, words, i + 1, dir, readScript, depth);
  return { program: name, args: words.slice(i + 1), dir };
}

export function resolveProgram(words, dir, readScript = readPackageScript) {
  if (!Array.isArray(words)) return null;
  return resolveFrom(words, 0, dir ?? null, readScript, 0);
}

function informational(runner, args) {
  if (args.some(a => INFO_FLAGS.has(a) || a === '--listTests' || a === '--showConfig')) return true;
  return runner === 'vitest' && positionals(args)[0] === 'list';
}

export function testRunnerOf(resolved, readScript = readPackageScript, depth = 0) {
  if (!resolved || depth > MAX_DEPTH) return null;
  if (resolved.program === 'jest' || resolved.program === 'vitest') {
    return { runner: resolved.program, args: resolved.args, via: resolved.via || null };
  }
  if (!resolved.script) return null;
  const text = readScript(resolved.dir, resolved.script);
  if (!text) return null;
  const found = walk(text, resolved.dir, (segment, words, dir) => {
    const runner = testRunnerOf(resolveProgram(words, dir, readScript), readScript, depth + 1);
    return runner || undefined;
  });
  if (!found) return null;
  return { runner: found.runner, args: [...found.args, ...(resolved.scriptArgs || [])], via: resolved.script };
}

export function workersCapped(runner, args, maxWorkers) {
  if (!Array.isArray(args)) return false;
  if (informational(runner, args)) return true;
  let value;
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (runner === 'jest' && (a === '--runInBand' || a === '-i')) return true;
    if (runner === 'vitest' && (a === '--no-file-parallelism' || a === '--fileParallelism=false')) return true;
    const flags = runner === 'jest' ? ['--maxWorkers', '--max-workers', '-w'] : ['--maxWorkers', '--max-workers'];
    for (const flag of flags) {
      if (a === flag) value = args[k + 1];
      else if (a.startsWith(flag + '=')) value = a.slice(flag.length + 1);
    }
  }
  if (value === undefined || !/^\d+$/.test(value)) return false;
  const n = Number(value);
  return n >= 1 && n <= maxWorkers;
}

function fixSegment(text, resolved, maxWorkers) {
  let head = '';
  let tail = text;
  if (resolved.manager === 'npm' && resolved.script) {
    // npm swallows flags placed before `--`: only the part after it reaches the script.
    const separator = /(^|\s)--(\s|$)/.exec(text);
    if (!separator) return `${text} -- --maxWorkers=${maxWorkers}`;
    const cut = separator.index + separator[0].length;
    head = text.slice(0, cut);
    tail = text.slice(cut);
  }
  const existing = /(?<=^|\s)(--maxWorkers|--max-workers)(=|\s+)([^\s'"]+)/g;
  if (existing.test(tail)) return head + tail.replace(existing, (match, flag, sep) => `${flag}${sep}${maxWorkers}`);
  // The short form of the test runner. Only a numeric value is rewritten: `-w` followed
  // by a name is a package manager's workspace option.
  const short = /(?<=\s)-w(=|\s+)\d+(?=\s|$)/;
  const runnerAt = tail.search(/(^|[\s/\\])jest(\.[cm]?js|\.cmd)?(\s|$)/);
  if (runnerAt > -1 && short.test(tail.slice(runnerAt))) {
    return head + tail.slice(0, runnerAt) + tail.slice(runnerAt).replace(short, (match, sep) => `-w${sep}${maxWorkers}`);
  }
  return `${text} --maxWorkers=${maxWorkers}`;
}

export function capWorkers(command, cwd, maxWorkers, readScript = readPackageScript) {
  const runners = [];
  const edits = [];
  walk(command, cwd, (segment, words, dir) => {
    const resolved = resolveProgram(words, dir, readScript);
    const found = testRunnerOf(resolved, readScript);
    if (!found || workersCapped(found.runner, found.args, maxWorkers)) return undefined;
    runners.push({ runner: found.runner, script: resolved.script || null });
    edits.push({ segment, text: fixSegment(segment.text, resolved, maxWorkers) });
    return undefined;
  });
  if (!runners.length) return null;
  let corrected = command;
  for (const { segment, text } of edits.reverse()) {
    corrected = corrected.slice(0, segment.start) + text + corrected.slice(segment.end);
  }
  return { runners, corrected };
}

function watching(resolved) {
  const { program, args } = resolved;
  if (args.some(a => WATCH_FLAGS.has(a))) return true;
  if ((program === 'tsc' || program === 'rollup' || program === 'webpack') && args.includes('-w')) return true;
  const sub = positionals(args)[0];
  if (program === 'vitest') return sub === 'watch' || sub === 'dev';
  if (program === 'webpack') return sub === 'serve' || sub === 'watch';
  return false;
}

function scriptNameIsLight(name) {
  const parts = name.toLowerCase().split(/[:_.\-\s]+/);
  return parts.includes('watch') || parts.includes('serve') || parts[0] === 'dev' || parts[0] === 'start';
}

function servesOrWatches(resolved) {
  if (!resolved) return false;
  if (watching(resolved)) return true;
  if (resolved.script) return scriptNameIsLight(resolved.script);
  const sub = positionals(resolved.args)[0];
  switch (resolved.program) {
    case 'vite':
      return sub === undefined || sub === 'dev' || sub === 'serve' || sub === 'preview';
    case 'next':
      return sub === 'dev' || sub === 'start';
    case 'ng':
      return sub === 'serve' || sub === 's';
    case 'nodemon':
      return true;
    default:
      return false;
  }
}

function scriptWatches(text, dir, readScript) {
  return Boolean(walk(text, dir, (segment, words, segmentDir) => (
    servesOrWatches(resolveProgram(words, segmentDir, readScript)) ? true : undefined
  )));
}

function scriptIsHeavy(resolved, readScript, depth) {
  const name = resolved.script.toLowerCase();
  if (scriptNameIsLight(name)) return false;
  if ((resolved.scriptArgs || []).some(a => WATCH_FLAGS.has(a))) return false;
  const text = readScript(resolved.dir, resolved.script);
  if (text && scriptWatches(text, resolved.dir, readScript)) return false;
  if (/^(build|test|e2e)/.test(name)) return true;
  if (!text) return false;
  return Boolean(walk(text, resolved.dir, (segment, words, dir) => (
    isHeavy(resolveProgram(words, dir, readScript), readScript, depth + 1) ? true : undefined
  )));
}

const SUBCOMMANDS = {
  dotnet: new Set(['build', 'test', 'publish', 'restore']),
  cargo: new Set(['build', 'test', 'check', 'clippy']),
  go: new Set(['build', 'test']),
  nx: new Set(['build', 'test', 'run-many', 'affected', 'e2e']),
  pip: new Set(['install']),
  pip3: new Set(['install']),
  composer: new Set(['install']),
  bundle: new Set(['install']),
};
const GRADLE_TASKS = new Set(['build', 'test', 'assemble', 'check']);
const MAVEN_PHASES = new Set(['compile', 'test', 'package', 'verify', 'install']);
const WEBPACK_LIGHT = new Set(['serve', 'watch', 'info', 'configtest', 'version', 'help']);

export function isHeavy(resolved, readScript = readPackageScript, depth = 0) {
  if (!resolved || depth > MAX_DEPTH) return false;
  const args = resolved.args || [];
  if (args.some(a => INFO_FLAGS.has(a))) return false;
  if (resolved.manager) {
    if (resolved.sub === 'install') return true;
    if (resolved.script) return scriptIsHeavy(resolved, readScript, depth);
    return resolved.manager === 'bun' && resolved.sub === 'test' && !args.some(a => WATCH_FLAGS.has(a));
  }
  if (watching(resolved)) return false;
  const { program } = resolved;
  const words = positionals(args);
  const sub = words[0];
  if (Object.hasOwn(SUBCOMMANDS, program)) return SUBCOMMANDS[program].has(sub);
  switch (program) {
    case 'jest':
    case 'vitest':
      return !informational(program, args);
    case 'ng':
      return sub === 'build' || (sub === 'test' && args.some(a => a === '--watch=false' || a === '--no-watch'));
    case 'vite':
    case 'next':
      return sub === 'build';
    case 'webpack':
      return !WEBPACK_LIGHT.has(sub);
    case 'rollup':
    case 'tsc':
    case 'msbuild':
    case 'pytest':
    case 'tox':
      return true;
    case 'playwright':
      return sub === 'test';
    case 'gradle':
    case 'gradlew':
      return words.some(task => GRADLE_TASKS.has(task.split(':').pop()));
    case 'mvn':
    case 'mvnw':
      return words.some(phase => MAVEN_PHASES.has(phase));
    case 'docker':
      return sub === 'build' || (sub === 'compose' && words.slice(1).includes('build'));
    default:
      return false;
  }
}

export function heavySegment(command, cwd, readScript = readPackageScript) {
  const found = walk(command, cwd, (segment, words, dir) => (
    isHeavy(resolveProgram(words, dir, readScript), readScript) ? segment.text : undefined
  ));
  return found ?? null;
}

export function isHeavyCommand(command, cwd) {
  try {
    return heavySegment(command, cwd ?? null) !== null;
  } catch {
    return false;
  }
}
