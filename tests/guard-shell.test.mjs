import assert from 'node:assert/strict';
import { test } from 'node:test';
import { splitSegments, splitWords } from '../client/guard/shell.mjs';

const texts = command => splitSegments(command).map(s => s.text);

test('splits a line on control operators', () => {
  assert.deepEqual(texts('cd app && npm test || echo failed; ls | wc -l & sleep 1'), [
    'cd app', 'npm test', 'echo failed', 'ls', 'wc -l', 'sleep 1',
  ]);
});

test('offsets point at the segment in the original line', () => {
  const line = '  cd app &&   npx jest  | tee out.txt';
  for (const segment of splitSegments(line)) {
    assert.equal(line.slice(segment.start, segment.end), segment.text);
  }
  assert.deepEqual(texts(line), ['cd app', 'npx jest', 'tee out.txt']);
});

test('separators inside quotes do not split', () => {
  assert.deepEqual(texts(`echo "a && b; c" | grep 'x | y' && git commit -m "fix; done"`), [
    'echo "a && b; c"', "grep 'x | y'", 'git commit -m "fix; done"',
  ]);
});

test('escaped separators do not split', () => {
  assert.deepEqual(texts('echo a\\;b \\&\\& c; ls'), ['echo a\\;b \\&\\& c', 'ls']);
});

test('redirections stay inside their segment', () => {
  assert.deepEqual(texts('npx jest 2>&1 | tee log.txt'), ['npx jest 2>&1', 'tee log.txt']);
  assert.deepEqual(texts('npm test &> out.txt; echo done'), ['npm test &> out.txt', 'echo done']);
  assert.deepEqual(texts('echo oops >&2 && pwd >| cwd.txt'), ['echo oops >&2', 'pwd >| cwd.txt']);
  assert.deepEqual(texts('make build >> build.log 2>&1'), ['make build >> build.log 2>&1']);
});

test('|& is a pipe', () => {
  assert.deepEqual(texts('npm test |& tee out.txt'), ['npm test', 'tee out.txt']);
});

test('subshells and newlines split', () => {
  assert.deepEqual(texts('(cd web && npm run build)\nnpm test'), ['cd web', 'npm run build', 'npm test']);
  assert.deepEqual(texts('echo $(npx jest --listTests)'), ['echo $', 'npx jest --listTests']);
});

test('a comment ends the segment', () => {
  assert.deepEqual(texts('npx jest # run all\nnpm run lint'), ['npx jest', 'npm run lint']);
  assert.deepEqual(texts('echo a#b'), ['echo a#b']);
});

test('a backslash before a newline continues the line', () => {
  assert.deepEqual(texts('npx jest \\\n  --ci'), ['npx jest \\\n  --ci']);
  assert.deepEqual(splitWords('npx jest \\\n  --ci'), ['npx', 'jest', '--ci']);
});

test('words lose their quotes and escapes', () => {
  assert.deepEqual(splitWords(`git commit -m "fix: the \\"api\\"" --author='Sam Doe' a\\ b`), [
    'git', 'commit', '-m', 'fix: the "api"', '--author=Sam Doe', 'a b',
  ]);
  assert.deepEqual(splitWords(`echo "" ''`), ['echo', '', '']);
});

test('words drop redirections and their targets', () => {
  assert.deepEqual(splitWords('npx jest 2>&1'), ['npx', 'jest']);
  assert.deepEqual(splitWords('npm test > out.txt 2> err.txt'), ['npm', 'test']);
  assert.deepEqual(splitWords('npm test >>out.txt &>all.txt < in.txt'), ['npm', 'test']);
  assert.deepEqual(splitWords('npm test *>&1'), ['npm', 'test']);
  assert.deepEqual(splitWords('echo "2>&1" 2'), ['echo', '2>&1', '2']);
});

test('a PowerShell line keeps its Windows paths', () => {
  const line = 'cd C:\\work\\app; node_modules\\.bin\\vitest.cmd run 2>&1 | Out-File C:\\work\\out.txt';
  assert.deepEqual(texts(line), ['cd C:\\work\\app', 'node_modules\\.bin\\vitest.cmd run 2>&1', 'Out-File C:\\work\\out.txt']);
  assert.deepEqual(splitWords('cd C:\\work\\app'), ['cd', 'C:\\work\\app']);
  assert.deepEqual(splitWords('node_modules\\.bin\\vitest.cmd run 2>&1'), ['node_modules\\.bin\\vitest.cmd', 'run']);
  assert.deepEqual(splitWords('& "C:\\Program Files\\nodejs\\npm.cmd" test'), ['&', 'C:\\Program Files\\nodejs\\npm.cmd', 'test']);
});

test('non-string input gives nothing', () => {
  assert.deepEqual(splitSegments(undefined), []);
  assert.deepEqual(splitWords(null), []);
});
