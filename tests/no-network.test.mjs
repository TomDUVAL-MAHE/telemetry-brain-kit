// The promise of the plugin is that nothing leaves the machine. This test reads every shipped
// source file and fails if one of them could open a connection.

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, extname, join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SHIPPED_DIRS = ['client', 'report', 'hooks', 'skills'];
const CODE_EXTENSIONS = new Set(['.mjs', '.js', '.cjs']);

const NETWORK_MODULES = new Set([
  'http', 'https', 'http2', 'net', 'tls', 'dgram', 'dns', 'dns/promises', 'inspector',
  'cluster', 'worker_threads', 'undici', 'ws',
]);
const NETWORK_GLOBALS = /\b(fetch|XMLHttpRequest|WebSocket|EventSource|navigator\.sendBeacon)\s*\(/;
const NETWORK_COMMANDS = /\b(curl|wget|Invoke-WebRequest|Invoke-RestMethod|nc|ssh|scp|ftp)\b/;
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)(['"])([^'"\s]+)\1/g;

function shippedFiles(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) shippedFiles(full, out);
    else if (CODE_EXTENSIONS.has(extname(entry.name))) out.push(full);
  }
  return out;
}

const files = SHIPPED_DIRS.flatMap(dir => shippedFiles(join(ROOT, dir)));

test('the plugin ships code to check', () => {
  assert.ok(files.length > 0);
});

test('no shipped file imports a network module', () => {
  const offenders = [];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(SPECIFIER)) {
      const specifier = match[2].replace(/^node:/, '');
      if (NETWORK_MODULES.has(specifier)) offenders.push(`${relative(ROOT, file)} imports ${match[2]}`);
      const external = !match[2].startsWith('.') && !match[2].startsWith('node:');
      if (external) offenders.push(`${relative(ROOT, file)} imports ${match[2]}, which is not a built-in module`);
    }
  }
  assert.deepEqual(offenders, []);
});

test('no shipped file calls a network API or a network command', () => {
  const offenders = [];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    source.split('\n').forEach((line, index) => {
      if (NETWORK_GLOBALS.test(line) || NETWORK_COMMANDS.test(line)) offenders.push(`${relative(ROOT, file)}:${index + 1}`);
    });
  }
  assert.deepEqual(offenders, []);
});

test('every dynamic import names its module in plain text', () => {
  const offenders = [];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(/\bimport\s*\(\s*([^)]*)\)/g)) {
      if (!/^(['"])[^'"\s]+\1$/.test(match[1].trim())) offenders.push(`${relative(ROOT, file)}: import(${match[1].trim()})`);
    }
  }
  assert.deepEqual(offenders, []);
});

test('the scanner itself catches a network import', () => {
  const sample = "import { request } from 'node:https';\nconst x = await import('net');\nrequire(\"dgram\");";
  const found = [...sample.matchAll(SPECIFIER)].map(m => m[2].replace(/^node:/, '')).filter(s => NETWORK_MODULES.has(s));
  assert.deepEqual(found, ['https', 'net', 'dgram']);
  assert.ok(NETWORK_GLOBALS.test('await fetch(url)'));
});
