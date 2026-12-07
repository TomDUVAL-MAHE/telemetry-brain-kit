import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (...parts) => JSON.parse(readFileSync(join(ROOT, ...parts), 'utf8'));

test('plugin and marketplace manifests agree on the plugin name', () => {
  const plugin = readJson('.claude-plugin', 'plugin.json');
  const marketplace = readJson('.claude-plugin', 'marketplace.json');

  assert.match(plugin.name, /^[a-z][a-z0-9-]*$/);
  assert.ok(plugin.description);
  assert.ok(plugin.author && plugin.author.name);
  assert.ok(marketplace.owner && marketplace.owner.name);
  assert.equal(marketplace.plugins.length, 1);
  assert.equal(marketplace.plugins[0].name, plugin.name);
  assert.equal(marketplace.plugins[0].source, './');
});

test('the package has no runtime dependency and asks for Node 20 or later', () => {
  const pkg = readJson('package.json');
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.engines.node, '>=20');
});

test('the license is the PolyForm Noncommercial text', () => {
  const license = readFileSync(join(ROOT, 'LICENSE'), 'utf8');
  assert.ok(license.startsWith('# PolyForm Noncommercial License 1.0.0'));
  assert.ok(existsSync(join(ROOT, 'README.md')));
});
