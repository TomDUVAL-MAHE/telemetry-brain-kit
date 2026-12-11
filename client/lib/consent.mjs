// The person's answer to "may this plugin record your usage?". With no answer on file, as
// after an install or an upgrade from a version that never asked, nothing is recorded.

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJson, writeJson } from './fsx.mjs';
import { consentFile } from './paths.mjs';
import { hookActive, loadSettings } from './settings.mjs';

const PACKAGE_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json');
const ANSWERS = new Set(['accepted', 'refused']);

export function pluginVersion() {
  const pkg = readJson(PACKAGE_FILE, null);
  return pkg && typeof pkg.version === 'string' ? pkg.version : null;
}

// `since` is the date of the first acceptance: sessions that began before it are never read.
// A refusal followed by a new acceptance keeps it, the time in between counting as a pause.
export function readConsent() {
  const saved = readJson(consentFile(), null);
  if (!saved || !ANSWERS.has(saved.consent)) return { status: 'pending', at: null, plugin_version: null, since: null };
  const since = saved.consent === 'accepted' ? saved.recording_since || saved.at || null : null;
  return { status: saved.consent, at: saved.at || null, plugin_version: saved.plugin_version || null, since };
}

export function hasConsent() {
  return readConsent().status === 'accepted';
}

export function recordConsent(accepted, now = Date.now()) {
  const previous = readJson(consentFile(), null) || {};
  const at = new Date(now).toISOString();
  const since = previous.recording_since || (previous.consent === 'accepted' ? previous.at : null) || (accepted ? at : null);
  writeJson(consentFile(), {
    version: 1,
    consent: accepted ? 'accepted' : 'refused',
    at,
    plugin_version: pluginVersion(),
    ...(since ? { recording_since: since } : {}),
  });
  return readConsent();
}

// What the memory watcher reads at every tick: without consent, or with its hook cut, it
// behaves as if paused.
export function recordingSettings() {
  const settings = loadSettings();
  return hasConsent() && hookActive(settings, 'memory-watcher') ? settings : { ...settings, enabled: false };
}
