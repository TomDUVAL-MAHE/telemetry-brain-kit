import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { listProcesses } from '../client/guard/processes.mjs';
import { sleepSync } from '../client/lib/fsx.mjs';
import {
  darwinSystem, linuxPressure, linuxSystem, parseDarwinPressure, parseLsofCwd, parseMeminfo, parseMemSize,
  parsePressureFile, parseProcStatus, parseSmapsRollup, parseTopMem, parseWindowsMemoryJson, systemFor,
  windowsPressure, windowsSystem,
} from '../client/watcher/platform.mjs';

const MB = 1024 * 1024;

const TOP_TEXT = [
  'Processes: 412 total, 3 running, 409 sleeping, 2100 threads',
  '2026/03/02 12:00:00',
  'PhysMem: 15G used (3068M wired, 7002M compressor), 223M unused.',
  '',
  'PID    MEM',
  '4242   337M+',
  '4243   1024K',
  '4244   2G-',
  '4245   12B',
  '4246   1.5G',
  'garbage line',
].join('\n');

test('top output gives the footprint of every listed pid', () => {
  const sizes = parseTopMem(TOP_TEXT);
  assert.equal(sizes.get(4242), 337 * MB);
  assert.equal(sizes.get(4243), 1024 * 1024);
  assert.equal(sizes.get(4244), 2 * 1024 * MB);
  assert.equal(sizes.get(4245), 12);
  assert.equal(sizes.get(4246), 1.5 * 1024 * MB);
  assert.equal(sizes.size, 5);
  assert.equal(parseMemSize('n/a'), null);
  assert.equal(parseTopMem('').size, 0);
});

test('macOS pressure levels, unknown is normal', () => {
  assert.equal(parseDarwinPressure('1\n').level, 'normal');
  assert.equal(parseDarwinPressure('2\n').level, 'warn');
  assert.equal(parseDarwinPressure('4\n').level, 'critical');
  assert.deepEqual(parseDarwinPressure(null), { level: 'normal', detail: 'unknown' });
  assert.equal(parseDarwinPressure('7').level, 'normal');
});

test('lsof output gives the working folder', () => {
  assert.equal(parseLsofCwd('p4242\nfcwd\nn/home/sam/work/shop-api\n'), '/home/sam/work/shop-api');
  assert.equal(parseLsofCwd(''), null);
});

const MEMINFO = (total, available) => `MemTotal:       ${total} kB\nMemFree:          1000 kB\nMemAvailable:   ${available} kB\nSwapTotal: 0 kB\n`;
const PSI = (some, full) => `some avg10=${some} avg60=0.00 avg300=0.00 total=1\nfull avg10=${full} avg60=0.00 avg300=0.00 total=1\n`;

test('Linux meminfo and pressure file thresholds', () => {
  assert.deepEqual(parseMeminfo(MEMINFO(1000, 500)), { total: 1000 * 1024, available: 500 * 1024 });
  assert.equal(parseMeminfo('nothing'), null);
  assert.deepEqual(parsePressureFile(PSI('12.50', '0.00')), { some: 12.5, full: 0 });
  assert.equal(parsePressureFile(''), null);
  assert.equal(linuxPressure(MEMINFO(1000, 500), null).level, 'normal');
  assert.equal(linuxPressure(MEMINFO(1000, 140), null).level, 'warn');
  assert.equal(linuxPressure(MEMINFO(1000, 60), null).level, 'critical');
  assert.equal(linuxPressure(MEMINFO(1000, 500), PSI('11', '0')).level, 'warn');
  assert.equal(linuxPressure(MEMINFO(1000, 500), PSI('30', '11')).level, 'critical');
  assert.equal(linuxPressure(MEMINFO(1000, 60), PSI('11', '0')).level, 'critical');
  assert.deepEqual(linuxPressure(null, null), { level: 'normal', detail: 'unknown' });
});

test('Linux footprint from smaps_rollup, falling back to status', () => {
  assert.equal(parseSmapsRollup('Rss: 900 kB\nPss: 800 kB\nSwapPss: 100 kB\n'), 900 * 1024);
  assert.equal(parseSmapsRollup('Rss: 1 kB\n'), null);
  assert.equal(parseProcStatus('Name: node\nVmRSS:\t  2048 kB\nVmSwap:\t  1024 kB\n'), 3072 * 1024);
  const files = {
    '/proc/10/smaps_rollup': 'Pss: 100 kB\nSwapPss: 0 kB\n',
    '/proc/11/status': 'VmRSS: 200 kB\n',
  };
  const sys = linuxSystem({
    readFile: file => {
      if (!(file in files)) throw new Error('missing');
      return files[file];
    },
    readLink: path => (path === '/proc/10/cwd' ? '/home/sam/work/shop-api' : (() => { throw new Error('gone'); })()),
  });
  assert.deepEqual([...sys.footprints([10, 11, 12])], [[10, 100 * 1024], [11, 200 * 1024]]);
  assert.equal(sys.cwdOf(10, 'a'), '/home/sam/work/shop-api');
  assert.equal(sys.cwdOf(12, 'a'), null);
  assert.equal(sys.pressure().level, 'normal');
});

test('Windows memory JSON and pressure', () => {
  assert.deepEqual([...parseWindowsMemoryJson('﻿[{"Id":4,"PrivateMemorySize64":100},{"Id":8,"PrivateMemorySize64":200}]')], [[4, 100], [8, 200]]);
  assert.deepEqual([...parseWindowsMemoryJson('{"Id":4,"PrivateMemorySize64":100}')], [[4, 100]]);
  assert.equal(parseWindowsMemoryJson('not json').size, 0);
  assert.equal(windowsPressure(50, 100).level, 'normal');
  assert.equal(windowsPressure(10, 100).level, 'warn');
  assert.equal(windowsPressure(5, 100).level, 'critical');
  assert.equal(windowsPressure(NaN, 0).detail, 'unknown');
});

test('the Windows adapter never suspends and stops with taskkill', () => {
  const calls = [];
  const sys = windowsSystem({
    run: (file, args) => {
      calls.push([file, ...args]);
      return file === 'powershell.exe' ? '[{"Id":7,"PrivateMemorySize64":1024},{"Id":9,"PrivateMemorySize64":5}]' : '';
    },
    memory: () => ({ free: 4, total: 100 }),
  });
  assert.equal(sys.canSuspend, false);
  assert.equal(sys.suspend(7), true);
  assert.equal(sys.resume(7), true);
  assert.deepEqual(calls, []);
  assert.equal(sys.terminate(7), true);
  assert.equal(sys.kill(7), true);
  assert.deepEqual(calls, [['taskkill', '/PID', '7', '/T', '/F'], ['taskkill', '/PID', '7', '/T', '/F']]);
  assert.deepEqual([...sys.footprints([7])], [[7, 1024]]);
  assert.equal(sys.pressure().level, 'critical');
  assert.equal(sys.cwdOf(7), null);
});

test('the macOS adapter reads every footprint in one call and passes notification text as an argument', () => {
  const calls = [];
  const sys = darwinSystem({
    run: (file, args, options) => {
      calls.push({ file, args, options });
      if (file === 'top') return TOP_TEXT;
      if (file === 'sysctl') return '4\n';
      if (file === 'lsof') return 'p1\nfcwd\nn/home/sam/work/blog\n';
      return '';
    },
    kill: () => { throw new Error('no such process'); },
  });
  assert.deepEqual([...sys.footprints([4242, 4243, 1])], [[4242, 337 * MB], [4243, MB]]);
  assert.equal(calls.filter(c => c.file === 'top').length, 1);
  assert.equal(sys.pressure().level, 'critical');
  assert.equal(sys.cwdOf(5, 'start'), '/home/sam/work/blog');
  assert.equal(sys.cwdOf(5, 'start'), '/home/sam/work/blog');
  assert.equal(calls.filter(c => c.file === 'lsof').length, 1);
  assert.equal(sys.suspend(5), false);
  const text = 'Commande lourde de "shop-api" arrêtée';
  sys.notify(text);
  const notify = calls.find(c => c.file === 'osascript');
  assert.equal(notify.args.at(-1), text);
  assert.ok(!notify.args.slice(0, -1).some(arg => arg.includes('shop-api')));
});

test('failed reads mean unknown', () => {
  const failing = () => { throw new Error('timeout'); };
  const sys = darwinSystem({ run: failing });
  assert.deepEqual(sys.pressure(), { level: 'normal', detail: 'unknown' });
  assert.equal(sys.footprints([1]).size, 0);
  assert.equal(sys.cwdOf(1, 'x'), null);
  assert.equal(windowsSystem({ run: failing }).terminate(3), false);
  assert.equal(systemFor('sunos'), null);
});

const stoppedState = pid => listProcesses().get(pid)?.stopped;

function waitFor(check, timeoutMs = 5000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return true;
    sleepSync(50);
  }
  return false;
}

test('the real adapter suspends, resumes and kills its own child', { skip: !['darwin', 'linux'].includes(process.platform) }, async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  const exited = new Promise(resolve => child.once('exit', resolve));
  try {
    assert.ok(waitFor(() => stoppedState(child.pid) === false));
    const sys = systemFor(process.platform);
    assert.equal(sys.suspend(child.pid), true);
    assert.ok(waitFor(() => stoppedState(child.pid) === true));
    assert.equal(sys.resume(child.pid), true);
    assert.ok(waitFor(() => stoppedState(child.pid) === false));
    assert.equal(sys.kill(child.pid), true);
    await exited;
    assert.equal(child.signalCode, 'SIGKILL');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
});
