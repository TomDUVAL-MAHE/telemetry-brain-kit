// The person's answer to "may this plugin record your usage?". With no answer on file, as
// after an install or an upgrade from a version that never asked, nothing is recorded.

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJson, writeJson } from './fsx.mjs';
import { consentFile } from './paths.mjs';
import { loadSettings } from './settings.mjs';

const PACKAGE_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json');
const ANSWERS = new Set(['accepted', 'refused']);

export function pluginVersion() {
  const pkg = readJson(PACKAGE_FILE, null);
  return pkg && typeof pkg.version === 'string' ? pkg.version : null;
}

export function readConsent() {
  const saved = readJson(consentFile(), null);
  if (!saved || !ANSWERS.has(saved.consent)) return { status: 'pending', at: null, plugin_version: null };
  return { status: saved.consent, at: saved.at || null, plugin_version: saved.plugin_version || null };
}

export function hasConsent() {
  return readConsent().status === 'accepted';
}

export function recordConsent(accepted, now = Date.now()) {
  writeJson(consentFile(), {
    version: 1,
    consent: accepted ? 'accepted' : 'refused',
    at: new Date(now).toISOString(),
    plugin_version: pluginVersion(),
  });
  return readConsent();
}

// What the memory watcher reads at every tick: without consent it behaves as if paused.
export function recordingSettings() {
  const settings = loadSettings();
  return hasConsent() ? settings : { ...settings, enabled: false };
}
