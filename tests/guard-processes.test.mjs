import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ancestorsOf, descendantsOf, isAssistantProcess, listProcesses, parseProcStat, parsePsOutput, parseWindowsProcessJson,
  sessionRootOf,
} from '../client/guard/processes.mjs';

const PS_SAMPLE = [
  '    1     0 Ss   3-04:05:06 Mon Mar  2 08:00:00 2026     /sbin/init',
  '  412     1 S       01:02:03 Mon Mar  2 10:57:57 2026     claude --resume',
  '  530   412 T          05:30 Mon Mar  2 11:54:30 2026     node /home/sam/work/shop-api/node_modules/.bin/jest --ci',
  'not a process line',
  '',
].join('\n');

test('parsePsOutput reads the macOS ps columns', () => {
  const table = parsePsOutput(PS_SAMPLE);
  assert.equal(table.size, 3);
  assert.deepEqual(table.get(530), {
    pid: 530, ppid: 412, started: 'Mon Mar 2 11:54:30 2026', elapsed_s: 330, stopped: true,
    command: 'node /home/sam/work/shop-api/node_modules/.bin/jest --ci',
  });
  assert.equal(table.get(412).elapsed_s, 3723);
  assert.equal(table.get(412).stopped, false);
  assert.equal(table.get(1).elapsed_s, ((3 * 24 + 4) * 60 + 5) * 60 + 6);
});

test('parseProcStat reads a stat line whose name holds spaces and parentheses', () => {
  const tail = Array.from({ length: 30 }, (_, k) => String(k + 10)).join(' ');
  const stat = `4242 (my (odd) proc) T 4100 ${tail.split(' ').slice(1).join(' ')}`;
  const row = parseProcStat(stat, 'node\0/home/sam/work/shop-api/server.js\0--port\x003000\0');
  assert.equal(row.pid, 4242);
  assert.equal(row.ppid, 4100);
  assert.equal(row.stopped, true);
  assert.equal(row.elapsed_s, null);
  assert.equal(row.command, 'node /home/sam/work/shop-api/server.js --port 3000');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  assert.equal(row.started, fields[19]);
});

test('parseProcStat falls back to the name and rejects garbage', () => {
  const stat = '7 (kworker/0:1) S 2 0 0 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 555 0 0';
  assert.equal(parseProcStat(stat, '').command, 'kworker/0:1');
  assert.equal(parseProcStat(stat, '').started, '555');
  assert.equal(parseProcStat('garbage', ''), null);
});

test('parseWindowsProcessJson accepts an array, a single object and a null CommandLine', () => {
  const now = Date.UTC(2026, 2, 2, 12, 0, 0);
  const list = JSON.stringify([
    { ProcessId: 4, ParentProcessId: 0, CreationDate: null, CommandLine: null, Name: 'System' },
    { ProcessId: 900, ParentProcessId: 4, CreationDate: `/Date(${now - 90000})/`, CommandLine: '"C:\\Program Files\\nodejs\\node.exe" C:\\work\\app\\node_modules\\jest\\bin\\jest.js', Name: 'node.exe' },
  ]);
  const table = parseWindowsProcessJson(list, now);
  assert.equal(table.get(4).command, 'System');
  assert.equal(table.get(4).elapsed_s, null);
  assert.equal(table.get(900).elapsed_s, 90);
  assert.equal(table.get(900).ppid, 4);
  assert.equal(table.get(900).stopped, false);
  const single = parseWindowsProcessJson('\uFEFF' + JSON.stringify({
    ProcessId: 77, ParentProcessId: 1, CreationDate: '2026-03-02T11:59:00.000Z', CommandLine: 'claude.exe', Name: 'claude.exe',
  }), now);
  assert.deepEqual(single.get(77), { pid: 77, ppid: 1, started: '2026-03-02T11:59:00.000Z', elapsed_s: 60, stopped: false, command: 'claude.exe' });
  const wrapped = parseWindowsProcessJson(JSON.stringify({ ProcessId: 5, ParentProcessId: 1, CreationDate: { value: `/Date(${now})/` }, Name: 'x.exe' }), now);
  assert.equal(wrapped.get(5).elapsed_s, 0);
  assert.equal(parseWindowsProcessJson('', now).size, 0);
});

test('listProcesses goes through the injected runner and fails empty', () => {
  const calls = [];
  const darwin = listProcesses({ platform: 'darwin', run: (file, args, options) => {
    calls.push({ file, args, lc: options.env.LC_ALL });
    return PS_SAMPLE;
  } });
  assert.equal(darwin.size, 3);
  assert.deepEqual(calls, [{ file: 'ps', args: ['-axww', '-o', 'pid=,ppid=,stat=,etime=,lstart=,command='], lc: 'C' }]);
  const windows = listProcesses({ platform: 'win32', run: (file, args) => {
    assert.equal(file, 'powershell.exe');
    assert.match(args.at(-1), /Get-CimInstance Win32_Process .*ConvertTo-Json -Compress/);
    return JSON.stringify({ ProcessId: 10, ParentProcessId: 1, CreationDate: null, CommandLine: null, Name: 'a.exe' });
  } });
  assert.equal(windows.get(10).command, 'a.exe');
  const failing = listProcesses({ platform: 'darwin', run: () => { throw new Error('ps missing'); } });
  assert.ok(failing instanceof Map);
  assert.equal(failing.size, 0);
  assert.equal(listProcesses({ platform: 'win32', run: () => 'not json' }).size, 0);
  assert.equal(listProcesses({ platform: 'sunos', run: () => PS_SAMPLE }).size, 0);
});

test('listProcesses on this system returns a Map', () => {
  const table = listProcesses();
  assert.ok(table instanceof Map);
  if (process.platform === 'linux' || process.platform === 'darwin') assert.ok(table.has(process.pid));
});

test('isAssistantProcess recognises session processes only', () => {
  for (const command of [
    'claude',
    'claude --resume session-000001',
    '/home/sam/.local/bin/claude -c',
    '"C:\\Users\\sam\\AppData\\Local\\Programs\\claude\\claude.exe" --print',
    'C:\\Users\\sam\\.local\\bin\\claude.exe',
    '/opt/sam/Application Support/Claude/claude-code/2.1.0/claude.app/Contents/MacOS/claude --output-format stream-json',
    'node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js',
    'node --max-old-space-size=8192 -r /home/sam/hook.js /home/sam/.npm/lib/node_modules/@anthropic-ai/claude-code/cli.js --resume',
    '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\sam\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js"',
  ]) {
    assert.equal(isAssistantProcess(command), true, command);
  }
  for (const command of [
    '',
    '/Applications/Claude.app/Contents/MacOS/Claude',
    '"C:\\Program Files\\Claude\\Claude.exe"',
    '/Applications/Claude.app/Contents/Helpers/disclaimer --pgroup -- /opt/sam/Application Support/Claude/claude-code/2.1.0/claude.app/Contents/MacOS/claude --verbose',
    'node /home/sam/tools/launcher.js --target /home/sam/.npm/lib/node_modules/@anthropic-ai/claude-code/cli.js',
    '/usr/bin/caffeinate claude',
    'open -a /Applications/Claude.app/Contents/MacOS/Claude',
    '/bin/zsh -c claude --resume',
    'bash -c "echo claude is running"',
    'grep claude',
    'node /home/sam/work/shop-api/server.js',
    '/home/sam/bin/claude-helper',
  ]) {
    assert.equal(isAssistantProcess(command), false, command);
  }
});

function makeTable(rows) {
  return new Map(rows.map(([pid, ppid, command]) => [pid, { pid, ppid, started: `t${pid}`, elapsed_s: 10, stopped: false, command }]));
}

const TABLE = makeTable([
  [1, 0, '/sbin/init'],
  [10, 1, '/bin/zsh'],
  [20, 10, 'claude'],
  [30, 20, '/bin/bash -c npm test'],
  [31, 30, 'npm test'],
  [32, 31, 'node node_modules/.bin/jest'],
  [40, 20, 'claude --print'],
  [41, 40, '/bin/bash -c cargo build'],
  [42, 41, 'cargo build'],
  [50, 1, 'npm run build'],
]);

test('ancestorsOf walks up nearest first', () => {
  assert.deepEqual(ancestorsOf(32, TABLE), [31, 30, 20, 10, 1]);
  assert.deepEqual(ancestorsOf(1, TABLE), []);
  assert.deepEqual(ancestorsOf(999, TABLE), []);
  const loop = makeTable([[5, 6, 'a'], [6, 5, 'b']]);
  assert.deepEqual(ancestorsOf(5, loop), [6]);
});

test('descendantsOf is breadth first and stops below stopAt', () => {
  assert.deepEqual(descendantsOf(20, TABLE), [30, 40, 31, 41, 32, 42]);
  assert.deepEqual(descendantsOf(20, TABLE, new Set([40])), [30, 40, 31, 32]);
  assert.deepEqual(descendantsOf(20, TABLE, [30, 40]), [30, 40]);
  assert.deepEqual(descendantsOf(50, TABLE), []);
});

test('sessionRootOf returns the topmost assistant process', () => {
  assert.equal(sessionRootOf(42, TABLE), 20);
  assert.equal(sessionRootOf(40, TABLE), 20);
  assert.equal(sessionRootOf(20, TABLE), 20);
  assert.equal(sessionRootOf(50, TABLE), null);
  assert.equal(sessionRootOf(999, TABLE), null);
});
