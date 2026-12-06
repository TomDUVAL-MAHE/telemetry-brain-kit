import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import {
  capWorkers, heavySegment, isHeavy, isHeavyCommand, readPackageScript, resolveProgram, testRunnerOf, workersCapped,
} from '../client/guard/classify.mjs';
import { splitWords } from '../client/guard/shell.mjs';
import { makeTempDir, removeDir } from './helpers/transcript.mjs';

const root = makeTempDir();
after(() => removeDir(root));

function project(name, scripts) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, scripts }));
  return dir;
}

const jestApp = project('jest-app', { test: 'jest', 'test:ci': 'jest --maxWorkers=8', 'test:watch': 'jest --watch', build: 'tsc -p .' });
const pwApp = project('pw-app', { test: 'playwright test', dev: 'vite' });
const vitestApp = project('vitest-app', { test: 'vitest run --maxWorkers=2', unit: 'vitest run' });
const nested = project(join('mono', 'sub'), { test: 'jest' });
const monoRoot = join(root, 'mono');

const NO_SCRIPTS = () => null;
const scripts = map => (dir, name) => map[name] ?? null;
const resolve = (command, dir = '/home/sam/work/shop-api', readScript = NO_SCRIPTS) => resolveProgram(splitWords(command), dir, readScript);
const heavy = (command, readScript = NO_SCRIPTS) => heavySegment(command, '/home/sam/work/shop-api', readScript) !== null;

function assertFixed(command, cwd, readScript, expected) {
  const result = capWorkers(command, cwd, 2, readScript);
  assert.ok(result, `expected an offence for ${command}`);
  assert.equal(result.corrected, expected);
  assert.equal(capWorkers(result.corrected, cwd, 2, readScript), null, `correction refused again: ${result.corrected}`);
  return result;
}

test('resolveProgram skips assignments and wrappers', () => {
  assert.equal(resolve('CI=1 NODE_ENV=test npx jest').program, 'jest');
  assert.equal(resolve('env -u HOME FOO=1 time nice -n 5 nohup caffeinate -i npx -y jest --ci').program, 'jest');
  assert.deepEqual(resolve('npx jest --ci').args, ['--ci']);
  assert.equal(resolve('command -v jest'), null);
  assert.equal(resolve('exec bunx vitest run').program, 'vitest');
  assert.equal(resolve('node --max-old-space-size=4096 -r ts-node/register node_modules/.bin/jest').program, 'jest');
  assert.equal(resolve('node -e "require(1)"').program, 'node');
});

test('resolveProgram normalizes program paths', () => {
  assert.equal(resolve('node_modules/.bin/jest').program, 'jest');
  assert.equal(resolve('node node_modules/jest/bin/jest.js').program, 'jest');
  assert.equal(resolve('node_modules\\.bin\\vitest.cmd run').program, 'vitest');
  assert.equal(resolve('npx.cmd jest').program, 'jest');
  assert.equal(resolve('C:\\work\\app\\node_modules\\.bin\\tsc.exe').program, 'tsc');
  assert.equal(resolve('node node_modules/@playwright/test/cli.js test').program, 'playwright');
  assert.equal(resolve('node node_modules/typescript/lib/index.js').program, 'tsc');
  assert.equal(resolve('node node_modules/webpack/bin.js').program, 'webpack');
  assert.equal(resolve('npx jest@29').program, 'jest');
});

test('resolveProgram reads package-manager commands', () => {
  assert.deepEqual(
    { ...resolve('npm run build -- --prod') },
    { program: 'npm', args: ['run', 'build', '--', '--prod'], dir: '/home/sam/work/shop-api', manager: 'npm', sub: 'run', script: 'build', scriptArgs: ['--prod'] },
  );
  assert.equal(resolve('npm t').script, 'test');
  assert.equal(resolve('npm ci').sub, 'install');
  assert.equal(resolve('pnpm add left-pad').sub, 'install');
  assert.equal(resolve('yarn').sub, 'install');
  assert.equal(resolve('npm --prefix web run build').dir, '/home/sam/work/shop-api/web');
  assert.equal(resolve('pnpm -C /home/sam/work/other test').dir, '/home/sam/work/other');
  assert.equal(resolve('pnpm --dir=web test').dir, '/home/sam/work/shop-api/web');
  assert.equal(resolve('pnpm --filter web test').dir, null);
  assert.equal(resolve('npm -w web test').dir, null);
  assert.equal(resolve('pnpm exec vitest run').program, 'vitest');
  assert.equal(resolve('yarn dlx jest').via, 'yarn');
  assert.equal(resolve('pnpm lint', '/home/sam/work/shop-api', scripts({ lint: 'eslint .' })).script, 'lint');
  assert.equal(resolve('pnpm jest --ci').program, 'jest');
  assert.equal(resolve('bun test').sub, 'test');
});

test('readPackageScript reads scripts from package.json', () => {
  assert.equal(readPackageScript(jestApp, 'test'), 'jest');
  assert.equal(readPackageScript(jestApp, 'missing'), null);
  assert.equal(readPackageScript(join(root, 'nowhere'), 'test'), null);
  assert.equal(readPackageScript(null, 'test'), null);
});

test('testRunnerOf follows package scripts', () => {
  const viaScript = testRunnerOf(resolveProgram(['npm', 'test', '--', '--ci'], jestApp));
  assert.deepEqual(viaScript, { runner: 'jest', args: ['--ci'], via: 'test' });
  assert.equal(testRunnerOf(resolveProgram(['pnpm', 'test'], pwApp)), null);
  assert.equal(testRunnerOf(resolveProgram(['grep', 'jest'], jestApp)), null);
});

test('workersCapped accepts only real caps', () => {
  assert.equal(workersCapped('jest', ['--maxWorkers=2'], 2), true);
  assert.equal(workersCapped('jest', ['--maxWorkers', '1'], 2), true);
  assert.equal(workersCapped('jest', ['--max-workers=2'], 2), true);
  assert.equal(workersCapped('jest', ['-w', '2'], 2), true);
  assert.equal(workersCapped('jest', ['-w=1'], 2), true);
  assert.equal(workersCapped('jest', ['--runInBand'], 2), true);
  assert.equal(workersCapped('jest', ['-i'], 2), true);
  assert.equal(workersCapped('vitest', ['run', '--no-file-parallelism'], 2), true);
  assert.equal(workersCapped('vitest', ['--fileParallelism=false'], 2), true);
  assert.equal(workersCapped('jest', ['--version'], 2), true);
  assert.equal(workersCapped('jest', ['--listTests'], 2), true);
  assert.equal(workersCapped('vitest', ['list'], 2), true);
  assert.equal(workersCapped('jest', [], 2), false);
  assert.equal(workersCapped('jest', ['--maxWorkers=8'], 2), false);
  assert.equal(workersCapped('jest', ['--maxWorkers=0'], 2), false);
  assert.equal(workersCapped('jest', ['--maxWorkers=50%'], 2), false);
  assert.equal(workersCapped('jest', ['--maxWorkers=8', '--maxWorkers=2'], 2), true);
  assert.equal(workersCapped('vitest', ['-w', '2'], 2), false);
});

test('npx jest is corrected', () => {
  const result = assertFixed('npx jest', '/home/sam/work/shop-api', NO_SCRIPTS, 'npx jest --maxWorkers=2');
  assert.deepEqual(result.runners, [{ runner: 'jest', script: null }]);
});

test('a too-high --maxWorkers is lowered in place', () => {
  assertFixed('npx jest --maxWorkers=8 --ci', '/home/sam/work/shop-api', NO_SCRIPTS, 'npx jest --maxWorkers=2 --ci');
  assertFixed('npx jest --maxWorkers 50% --ci', '/home/sam/work/shop-api', NO_SCRIPTS, 'npx jest --maxWorkers 2 --ci');
});

test('npm test and pnpm test whose script runs jest', () => {
  const npm = assertFixed('npm test', jestApp, undefined, 'npm test -- --maxWorkers=2');
  assert.deepEqual(npm.runners, [{ runner: 'jest', script: 'test' }]);
  assertFixed('pnpm test', jestApp, undefined, 'pnpm test --maxWorkers=2');
  assertFixed('npm run test -- --ci', jestApp, undefined, 'npm run test -- --ci --maxWorkers=2');
});

test('a script with its own too-high cap is corrected by a later flag', () => {
  assertFixed('npm run test:ci', jestApp, undefined, 'npm run test:ci -- --maxWorkers=2');
});

test('npm flags before -- are not mistaken for script flags', () => {
  assertFixed('npm test --maxWorkers=8', jestApp, undefined, 'npm test --maxWorkers=8 -- --maxWorkers=2');
});

test('pnpm test whose script runs playwright is heavy but not a worker offence', () => {
  assert.equal(capWorkers('pnpm test', pwApp, 2), null);
  assert.equal(heavySegment('pnpm test', pwApp), 'pnpm test');
});

test('a vitest script already capped passes, an uncapped one is corrected', () => {
  assert.equal(capWorkers('npm test', vitestApp, 2), null);
  assertFixed('pnpm unit', vitestApp, undefined, 'pnpm unit --maxWorkers=2');
});

test('pipes, redirections and comments are kept', () => {
  assertFixed('npx jest 2>&1 | tee out.txt', '/home/sam/work/shop-api', NO_SCRIPTS, 'npx jest 2>&1 --maxWorkers=2 | tee out.txt');
  assertFixed('npx vitest run # all tests', '/home/sam/work/shop-api', NO_SCRIPTS, 'npx vitest run --maxWorkers=2 # all tests');
  assertFixed('npm run lint && npx jest > log.txt; echo done', '/home/sam/work/shop-api', NO_SCRIPTS, 'npm run lint && npx jest > log.txt --maxWorkers=2; echo done');
});

test('another program -w is never rewritten and the correction is accepted', () => {
  assertFixed('npm -w web exec jest', '/home/sam/work/shop-api', NO_SCRIPTS, 'npm -w web exec jest --maxWorkers=2');
  assertFixed('pnpm -w exec jest', '/home/sam/work/shop-api', NO_SCRIPTS, 'pnpm -w exec jest --maxWorkers=2');
  assertFixed('caffeinate -w 4242 npx jest', '/home/sam/work/shop-api', NO_SCRIPTS, 'caffeinate -w 4242 npx jest --maxWorkers=2');
  assertFixed('npx jest -w 8', '/home/sam/work/shop-api', NO_SCRIPTS, 'npx jest -w 2');
  assert.equal(capWorkers("npx -c 'jest --ci'", '/home/sam/work/shop-api', 2, NO_SCRIPTS), null);
});

test('--runInBand passes', () => {
  assert.equal(capWorkers('npx jest --runInBand', '/home/sam/work/shop-api', 2, NO_SCRIPTS), null);
});

test('jest only mentioned is not an offence', () => {
  assert.equal(capWorkers('grep -r jest src', '/home/sam/work/shop-api', 2, NO_SCRIPTS), null);
  assert.equal(capWorkers('echo "npx jest"', '/home/sam/work/shop-api', 2, NO_SCRIPTS), null);
  assert.equal(capWorkers('git commit -m "run npx jest; done"', '/home/sam/work/shop-api', 2, NO_SCRIPTS), null);
});

test('several offending segments are all fixed', () => {
  const result = assertFixed('npx jest && npx vitest run', '/home/sam/work/shop-api', NO_SCRIPTS, 'npx jest --maxWorkers=2 && npx vitest run --maxWorkers=2');
  assert.deepEqual(result.runners.map(r => r.runner), ['jest', 'vitest']);
});

test('cd before npm test reads the script of the new directory', () => {
  assertFixed('cd sub && npm test', monoRoot, undefined, 'cd sub && npm test -- --maxWorkers=2');
  assert.equal(capWorkers('npm test', monoRoot, 2), null);
  assertFixed(`cd ${JSON.stringify(nested)} && npm test`, root, undefined, `cd ${JSON.stringify(nested)} && npm test -- --maxWorkers=2`);
});

test('Windows forms are understood', () => {
  const seen = [];
  const recording = (dir, name) => {
    seen.push(dir);
    return name === 'test' ? 'jest' : null;
  };
  assertFixed('npx.cmd jest', 'C:\\work\\app', recording, 'npx.cmd jest --maxWorkers=2');
  assertFixed('node_modules\\.bin\\vitest.cmd run', 'C:\\work\\app', recording, 'node_modules\\.bin\\vitest.cmd run --maxWorkers=2');
  seen.length = 0;
  assertFixed('cd C:\\work\\app; npm test', '/home/sam', recording, 'cd C:\\work\\app; npm test -- --maxWorkers=2');
  assert.equal(seen[0], 'C:\\work\\app');
  seen.length = 0;
  assertFixed('Set-Location -Path C:\\work; cd app; npm test', 'D:\\', recording, 'Set-Location -Path C:\\work; cd app; npm test -- --maxWorkers=2');
  assert.equal(seen[0], 'C:\\work\\app');
});

test('heavy commands', () => {
  const pkg = scripts({ build: 'tsc -p .', 'e2e:ci': 'playwright test', compile: 'tsc && vite build', lint: 'eslint .' });
  for (const command of [
    'npx jest', 'npx vitest run', 'vitest', 'ng build', 'ng test --watch=false', 'ng test --no-watch', 'vite build', 'next build',
    'webpack --mode production', 'rollup -c', 'tsc -p .', 'npx playwright test', 'nx build web', 'nx run-many -t test', 'nx affected -t lint',
    'npm install', 'npm ci', 'pnpm i', 'yarn add left-pad', 'bun install', 'npm run build', 'pnpm e2e:ci', 'npm run compile',
    'dotnet test', 'dotnet build -c Release', 'dotnet restore', 'msbuild app.sln', 'cargo build --release', 'cargo clippy', 'go test ./...',
    'gradle build', './gradlew test', 'gradlew.bat build', 'gradlew :app:assemble', 'mvn clean install', './mvnw -q verify', 'pytest -x', 'tox',
    'pip install -r requirements.txt', 'docker build .', 'docker compose -f dev.yml build', 'composer install', 'bundle install',
    'cd web && npm run build', 'bun test', 'node /usr/lib/node_modules/yarn/bin/yarn.js install',
    'node C:\\nodejs\\node_modules\\npm\\bin\\npm-cli.js run build', 'yarn',
  ]) {
    assert.equal(heavy(command, pkg), true, command);
  }
});

test('commands that are not heavy', () => {
  const pkg = scripts({
    dev: 'vite', 'test:watch': 'jest --watch', 'build:watch': 'tsc -w', start: 'node server.js', 'test:e2e': 'vite',
    serve: 'webpack serve', lint: 'eslint .', 'check': 'nodemon app.js',
  });
  for (const command of [
    'vitest watch', 'vitest dev', 'npx vitest --watch', 'npx jest --watch', 'npx jest --watchAll', 'npm run dev', 'npm start', 'npm run test:watch',
    'npm run build:watch', 'pnpm test:e2e', 'npm run serve', 'tsc --watch', 'tsc -w', 'rollup -c -w', 'webpack serve', 'ng test', 'ng serve',
    'vite', 'next dev', 'jest --version', 'tsc --help', 'dotnet run', 'cargo run', 'go vet', 'mvn clean', 'pip list', 'docker compose up',
    'npm run lint', 'npm run check', 'npm run build -- --watch', 'grep -r jest src', 'echo "npm run build"', 'npx jest --listTests',
    'typescript-language-server --stdio', 'git status', 'yarn --version', 'yarn -v', 'npm install --help', 'node server.js',
  ]) {
    assert.equal(heavy(command, pkg), false, command);
  }
});

test('isHeavy and heavySegment', () => {
  assert.equal(isHeavy(null), false);
  assert.equal(isHeavy(resolve('cargo test')), true);
  assert.equal(heavySegment('git pull && npm ci 2>&1 | tail -5', '/home/sam/work/shop-api'), 'npm ci 2>&1');
  assert.equal(heavySegment('ls', '/home/sam/work/shop-api'), null);
});

test('isHeavyCommand never throws', () => {
  assert.equal(isHeavyCommand('npm ci', '/home/sam/work/shop-api'), true);
  assert.equal(isHeavyCommand('npm test', jestApp), true);
  assert.equal(isHeavyCommand(undefined, undefined), false);
  assert.equal(isHeavyCommand({ not: 'a command' }, 42), false);
});

test('the short worker flag of the test runner is lowered in place', () => {
  const command = ['npx', 'jest', '-w', '8', 'src'].join(' ');
  const found = capWorkers(command, '/home/sam/work/shop-api', 2, () => null);
  assert.equal(found.corrected, ['npx', 'jest', '-w', '2', 'src'].join(' '));
  assert.equal(capWorkers(found.corrected, '/home/sam/work/shop-api', 2, () => null), null);
});
