#!/usr/bin/env node
// Command line of the plugin, used by its skills and by a person in a terminal. Every command
// sets the plugin up first, so it works even when no session-start hook has run yet.

import { spawn } from 'node:child_process';
import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { aggregate, sessionRows } from './lib/aggregate.mjs';
import { listProcesses } from './guard/processes.mjs';
import { bootstrap, isUninstalled, markUninstalled, reactivate } from './lib/bootstrap.mjs';
import { hasConsent, readConsent, recordConsent, recordingSettings } from './lib/consent.mjs';
import { writeReport } from '../report/render.mjs';
import { writeExport } from './lib/export.mjs';
import { isMainModule, readJson, sleepSync, statSafe } from './lib/fsx.mjs';
import { HOOK_ERRORS_WINDOW_DAYS, HOOK_SILENT_DAYS, readHookErrors, silentHooks, startTracking } from './lib/health.mjs';
import { decideInstinct, instinctsUnreadable, readInstincts, scrubInstinctText, updateInstincts } from './lib/instincts.mjs';
import { collectMachineSnapshot, installedSkills, refreshMachineSnapshot } from './lib/machine.mjs';
import { migrate } from './lib/migrate.mjs';
import { loadPrices } from './lib/prices.mjs';
import {
  brainPath, cardsDir, claudeProjectsDir, consentFile, contractFile, instinctsFile, kitDir, machineFile, reportFile, settingsFile, stateDir,
} from './lib/paths.mjs';
import { buildReview, readGuardLog } from './lib/review.mjs';
import { activeHooks, DEFAULT_SETTINGS, HOOK_NAMES, HOOK_PROFILES, hookActive, loadSettings, saveSettings } from './lib/settings.mjs';
import { applyRetention, catchUp, daysAgo, loadIndex, localDate, purgeCards, readCards, redactStoredText, scrubPromptText, updateIndex } from './lib/store.mjs';

const DAY_MS = 24 * 3600 * 1000;
const INSTALL_ID = 'telemetry-brain-kit@telemetry-brain-kit';
const PASSIVE_COMMANDS = new Set(['uninstall', 'help']);

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) positional.push(arg);
    else if (arg.includes('=')) flags[arg.slice(2, arg.indexOf('='))] = arg.slice(arg.indexOf('=') + 1);
    else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) flags[arg.slice(2)] = argv[++i];
    else flags[arg.slice(2)] = true;
  }
  return { positional, flags };
}

const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const out = text => process.stdout.write(text.endsWith('\n') ? text : text + '\n');
const json = value => out(JSON.stringify(value, null, 2));

// The watcher is loaded on demand: most commands never need it.
async function watcher(run) {
  try {
    return await run(await import('./watcher/launch.mjs'));
  } catch {
    return null;
  }
}

// Same work as the detached worker, done inline: a plugin installed in the middle of a
// session has had no hook yet, and the person expects a first reading right away.
async function refresh(settings, { budgetMs = 15000 } = {}) {
  if (!settings.enabled || !hasConsent()) return { processed: 0, cards: 0, remaining: 0 };
  const caught = catchUp({ settings, budgetMs });
  applyRetention(settings);
  if (settings.prompt_excerpts === 'none') scrubPromptText();
  else redactStoredText();
  updateInstincts(settings);
  await refreshMachineSnapshot({ maxAgeHours: 24 });
  writeReport();
  return caught;
}

const UNREADABLE = () => `Le fichier de réglages est illisible : ${settingsFile()}. Tant qu'il n'est pas réparé, la télémétrie reste en pause et ne garde aucun texte de prompt. Corrigez-le, ou supprimez-le pour revenir aux réglages par défaut.`;

function refuseIfUnreadable() {
  if (!loadSettings().unreadable) return false;
  out(UNREADABLE());
  process.exitCode = 1;
  return true;
}

const frenchDay = iso => iso.slice(0, 10).split('-').reverse().join('/');

function consentLine(consent) {
  if (consent.status === 'accepted') return `Accord : donné le ${frenchDay(consent.at)}${consent.plugin_version ? ` (version ${consent.plugin_version})` : ''}.`;
  if (consent.status === 'refused') return `Accord : refusé le ${frenchDay(consent.at)}. Rien n'est relevé. Pour accepter : consent --yes.`;
  return `Accord : pas encore donné. Rien n'est relevé tant qu'il ne l'est pas. Accepter : consent --yes ; refuser : consent --no.`;
}

function windowOf(flags, defaultDays) {
  const days = Math.max(1, Math.min(366, Number(flags.days) || defaultDays));
  return { days, since: daysAgo(days - 1), until: localDate() };
}

function openInBrowser(file) {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer.exe' : 'xdg-open';
  const args = [file];
  try {
    spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    return true;
  } catch {
    return false;
  }
}

function setDotted(target, dotted, value) {
  const keys = dotted.split('.');
  let node = target;
  for (const key of keys.slice(0, -1)) {
    if (typeof node[key] !== 'object' || node[key] === null) node[key] = {};
    node = node[key];
  }
  node[keys[keys.length - 1]] = value;
}

function getDotted(target, dotted) {
  return dotted.split('.').reduce((node, key) => (node && typeof node === 'object' ? node[key] : undefined), target);
}

function parseValue(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

const STATUS_WORDS = { candidate: 'candidate', proposed: 'proposée', accepted: 'acceptée', rejected: 'refusée' };

function instinctLine(instinct) {
  const where = instinct.scope === 'global' ? `${instinct.projects.length} projets` : `projet ${instinct.project || 'inconnu'}`;
  const last = instinct.last_seen ? `, dernière le ${frenchDay(instinct.last_seen)}` : '';
  const lines = [`- ${instinct.id} [${STATUS_WORDS[instinct.status] || instinct.status}] ${instinct.family} : ${count(instinct.occurrences, 'fois', 'fois')} dans ${count(instinct.sessions, 'session', 'sessions')}, ${where}, confiance ${instinct.confidence}${last}.`];
  if (instinct.sample) lines.push(`  Exemple : ${instinct.sample}`);
  if (instinct.rule) lines.push(`  Règle : ${instinct.rule}`);
  return lines.join('\n');
}

// The full path of each log is added for the weekly review only: it carries the account name,
// so it never goes into the instincts file.
function withTranscripts(saved) {
  const sessions = loadIndex().sessions;
  return {
    ...saved,
    instincts: saved.instincts.map(instinct => ({
      ...instinct,
      refs: instinct.refs.map(ref => ({ ...ref, transcript: (sessions[ref.session_id] && sessions[ref.session_id].file) || null })),
    })),
  };
}

const PROFILE_WORDS = { off: 'aucun hook', minimal: 'fiche de fin de session seulement', standard: 'tous les hooks' };

function hooksInfo(settings) {
  return { profile: settings.hooks.profile, disabled: settings.hooks.disabled, active: activeHooks(settings) };
}

function hooksLine(info) {
  const cut = info.disabled.length ? info.disabled.join(', ') : 'aucun';
  return `Hooks : profil ${info.profile} (${PROFILE_WORDS[info.profile]}). Coupés : ${cut}. Actifs : ${info.active.length ? info.active.join(', ') : 'aucun'}.`;
}

async function watcherInfo(settings) {
  const info = await watcher(m => ({ ...m.watcherStatus(), wanted: m.watcherWanted(settings, process.platform) }));
  return info || { wanted: false, running: false, pid: null };
}

const commands = {
  async status({ flags }) {
    const { settings, cards } = bootstrap();
    const caught = await refresh(settings);
    const index = loadIndex();
    const all = readCards();
    const consent = readConsent();
    const status = {
      enabled: settings.enabled,
      consent,
      cards_folder: cards,
      report: reportFile(),
      settings_file: settingsFile(),
      brain: brainPath(),
      sessions_with_card: all.length,
      first_card: all.length ? all[0].time.date : null,
      last_card: all.length ? all[all.length - 1].time.date : null,
      sessions_still_to_read: caught.remaining,
      last_review: index.last_review,
      prompt_excerpts: settings.prompt_excerpts,
      retention_days: settings.retention_days,
      heavy_guard: settings.heavy_guard.enabled && hookActive(settings, 'heavy-guard'),
      memory_watcher: await watcherInfo(settings),
      hooks: hooksInfo(settings),
    };
    if (flags.json) return json({ ...status, settings_unreadable: Boolean(settings.unreadable) });
    if (settings.unreadable) out(UNREADABLE());
    out([
      `Télémétrie locale : ${consent.status === 'pending' ? "en attente de votre accord" : consent.status === 'refused' ? 'refusée' : status.enabled ? 'active' : 'en pause'}.`,
      consentLine(consent),
      `Fiches : ${count(status.sessions_with_card, 'session', 'sessions')}${status.first_card ? `, du ${status.first_card} au ${status.last_card}` : ''}.`,
      `Dossier des fiches : ${status.cards_folder}`,
      `Page de lecture : ${status.report}`,
      `Réglages : ${status.settings_file}`,
      `Extraits de prompts : ${status.prompt_excerpts === 'none' ? 'aucun' : 'courts'}. Conservation : ${status.retention_days ? `${status.retention_days} jours` : 'sans limite'}.`,
      hooksLine(status.hooks),
      `Garde des commandes lourdes : ${status.heavy_guard ? 'actif' : 'inactif'}. Veilleur de mémoire : ${status.memory_watcher.wanted ? (status.memory_watcher.running ? 'actif' : 'activé, pas encore lancé') : 'inactif'}.`,
      `Dernière revue de la semaine : ${status.last_review ? status.last_review.slice(0, 10) : 'aucune'}.`,
      'Rien ne sort de ce poste.',
    ].join('\n'));
  },

  async usage({ flags }) {
    const { settings } = bootstrap();
    await refresh(settings);
    const window = windowOf(flags, 7);
    const cards = readCards({ since: window.since, until: window.until });
    const prices = loadPrices();
    json({
      enabled: settings.enabled,
      consent: readConsent().status,
      report: reportFile(),
      summary: aggregate(cards, { ...window, prices }),
      sessions: sessionRows(cards, Number(flags.sessions) || 20, prices),
      machine: readJson(machineFile(), null),
    });
  },

  async report({ flags }) {
    const { settings } = bootstrap();
    await refresh(settings);
    writeReport();
    json({ report: reportFile(), opened: flags.open ? openInBrowser(reportFile()) : false });
  },

  async review({ flags }) {
    const { settings } = bootstrap();
    if (flags.done) {
      const when = new Date().toISOString();
      updateIndex(index => {
        index.last_review = when;
      });
      return json({ last_review: when });
    }
    await refresh(settings);
    const window = windowOf(flags, settings.weekly_review.every_days);
    const weekCards = readCards({ since: window.since, until: window.until });
    const monthCards = readCards({ since: daysAgo(29), until: window.until });
    const index = loadIndex();
    json({
      ...buildReview({
        weekCards,
        monthCards,
        installedSkills: installedSkills(),
        guardRefusals: readGuardLog(join(stateDir(), 'guard-log.jsonl'), Date.now() - window.days * DAY_MS),
        window,
      }),
      summary: aggregate(weekCards, { ...window, prices: loadPrices() }),
      last_review: index.last_review,
      reviews_folder: join(cardsDir(), 'reviews'),
      review_file: join(cardsDir(), 'reviews', `${localDate()}.md`),
      settings: { prompt_excerpts: settings.prompt_excerpts, heavy_guard: settings.heavy_guard },
    });
  },

  async export({ flags }) {
    const { settings } = bootstrap();
    await refresh(settings);
    const window = windowOf(flags, 30);
    const written = writeExport(readCards({ since: window.since, until: window.until }), window);
    json({ json: written.json, markdown: written.markdown, window });
  },

  // Recurring corrections. A decision is the person's own: the weekly review calls --accept
  // only after an explicit yes on the wording.
  async instincts({ flags }) {
    const { settings } = bootstrap();
    if (flags.accept !== undefined || flags.reject !== undefined) {
      const fail = text => {
        process.exitCode = 1;
        out(text);
      };
      if (!hasConsent()) return fail("Rien n'est enregistré sans votre accord à la télémétrie : consent --yes.");
      if (flags.accept !== undefined && flags.reject !== undefined) return fail('Choisissez --accept ou --reject, pas les deux.');
      const accept = flags.accept !== undefined;
      const id = accept ? flags.accept : flags.reject;
      if (typeof id !== 'string') return fail(`Indiquez l'identifiant : instincts --${accept ? 'accept' : 'reject'} <id>.`);
      if (accept && (typeof flags.rule !== 'string' || !flags.rule.trim())) return fail('Indiquez le texte de la règle : instincts --accept <id> --rule "<texte>".');
      const result = decideInstinct(id, { accept, rule: accept ? flags.rule.trim() : null });
      if (result.error === 'unknown') return fail(`Aucune correction récurrente ne porte l'identifiant ${id}. La liste : instincts.`);
      if (result.error === 'decided') return fail(`${id} est déjà ${STATUS_WORDS[result.instinct.status]}, le ${frenchDay(result.instinct.decided_at || new Date().toISOString())}.`);
      writeReport();
      if (flags.json) return json(result.instinct);
      return out(accept
        ? `Règle enregistrée pour ${id} : ${result.instinct.rule}\nElle reste dans ${instinctsFile()} ; le skill learn du second cerveau peut la ranger.`
        : `${id} refusée : elle ne sera plus proposée. Une correction du même genre qui reviendrait ouvrira une nouvelle entrée, proposée au plus tôt dans 30 jours, et seulement si elle revient deux fois plus souvent.`);
    }
    await refresh(settings);
    const saved = readInstincts() || { schema: 1, updated_at: null, excerpts_kept: settings.prompt_excerpts !== 'none', promotion: null, instincts: [] };
    if (flags.json) return json({ file: instinctsFile(), ...withTranscripts(saved) });
    const by = status => saved.instincts.filter(i => i.status === status).length;
    out([
      `Corrections récurrentes : ${by('proposed')} proposées, ${by('candidate')} candidates, ${by('accepted')} acceptées, ${by('rejected')} refusées.`,
      `Fichier : ${instinctsFile()}`,
      ...saved.instincts.map(instinctLine),
    ].join('\n'));
  },

  async pause() {
    bootstrap();
    if (refuseIfUnreadable()) return;
    saveSettings({ ...loadSettings(), enabled: false });
    bootstrap();
    await watcher(m => m.stopWatcher());
    out("Télémétrie en pause : plus aucune fiche n'est écrite, les gardes mémoire sont arrêtés. Les fiches déjà écrites restent sur le poste. Pour reprendre : « reprends la télémétrie ».");
  },

  async resume() {
    bootstrap();
    if (refuseIfUnreadable()) return;
    const settings = saveSettings({ ...loadSettings(), enabled: true });
    bootstrap();
    if (hasConsent()) await watcher(m => m.ensureWatcher(settings));
    out('Télémétrie reprise : les prochaines sessions auront leur fiche.');
  },

  // Used by the person through the skill, and by the brain installer once it has the answer.
  // Refusing keeps what is on disk; after a new acceptance only sessions begun after it are read.
  async consent({ flags }) {
    if (flags.yes && flags.no) {
      process.exitCode = 1;
      return out('Choisissez --yes ou --no, pas les deux.');
    }
    const previous = readConsent();
    let consent = previous;
    if ((flags.yes && previous.status !== 'accepted') || (flags.no && previous.status !== 'refused')) consent = recordConsent(Boolean(flags.yes));
    if (flags.yes || flags.no) {
      if (!isUninstalled()) bootstrap();
      if (flags.yes && previous.status === 'refused' && previous.at) {
        updateIndex(index => {
          index.pauses = [...(index.pauses || []), { from: previous.at, to: consent.at }].slice(-200);
        });
      }
      if (flags.no) await watcher(m => m.stopWatcher());
    }
    if (flags.json) return json({ ...consent, file: consentFile() });
    const excerpts = loadSettings().prompt_excerpts === 'short' ? ', avec de courts extraits masqués de vos prompts (réglage prompt_excerpts)' : '';
    if (flags.yes) return out(`Accord enregistré. Une fiche sera écrite pour chaque session commencée à partir de maintenant, dans ${cardsDir()}${excerpts} ; les sessions tenues avant cet accord ne sont jamais lues, et rien ne sort de ce poste. Pour retirer cet accord : consent --no.`);
    if (flags.no) return out("Refus enregistré : plus rien n'est relevé et les gardes mémoire sont arrêtés. Les fiches déjà écrites restent sur le poste : « purge mes fiches » pour les effacer.");
    out(consentLine(consent));
  },

  // Profile and hooks cut by name. Each change is checked before anything is written.
  async hooks({ flags }) {
    bootstrap();
    const asked = ['profile', 'disable', 'enable'].filter(name => flags[name] !== undefined);
    if (asked.length) {
      if (refuseIfUnreadable()) return;
      const wrong = [];
      if (flags.profile !== undefined && !Object.hasOwn(HOOK_PROFILES, flags.profile)) wrong.push(`Profil inconnu : ${flags.profile === true ? '(aucun)' : flags.profile}. Profils : ${Object.keys(HOOK_PROFILES).join(', ')}.`);
      for (const name of ['disable', 'enable']) {
        if (flags[name] !== undefined && !HOOK_NAMES.includes(flags[name])) wrong.push(`Hook inconnu : ${flags[name] === true ? '(aucun)' : flags[name]}. Hooks : ${HOOK_NAMES.join(', ')}.`);
      }
      if (wrong.length) {
        process.exitCode = 1;
        return out(wrong.join('\n'));
      }
      const current = loadSettings();
      const disabled = new Set(current.hooks.disabled);
      if (flags.disable) disabled.add(flags.disable);
      if (flags.enable) disabled.delete(flags.enable);
      const saved = saveSettings({ ...current, hooks: { profile: flags.profile ?? current.hooks.profile, disabled: [...disabled] } });
      bootstrap();
      if (!hookActive(saved, 'memory-watcher')) await watcher(m => m.stopWatcher());
      else if (hasConsent()) await watcher(m => m.ensureWatcher(saved));
    }
    const info = hooksInfo(loadSettings());
    if (flags.json) return json({ file: settingsFile(), ...info, profiles: Object.keys(HOOK_PROFILES), names: HOOK_NAMES });
    out(hooksLine(info));
  },

  async purge({ flags }) {
    bootstrap();
    if (!flags.yes) {
      const cards = readCards().length;
      return out(`Rien n'a été supprimé. La purge retirerait ${count(cards, 'fiche', 'fiches')}, avec la page de lecture, les corrections récurrentes, les revues et les exports. Relancez avec --yes pour confirmer.`);
    }
    const removed = purgeCards();
    for (const name of ['guard-log.jsonl', 'watcher.log', 'watcher-peaks.json', 'hook-errors.jsonl', 'hook-errors.1.jsonl']) rmSync(join(stateDir(), name), { force: true });
    out(`Purge faite : ${count(removed, 'fiche supprimée', 'fiches supprimées')}, avec la page de lecture, les corrections récurrentes, les revues et les exports. Les réglages sont gardés.`);
  },

  async settings({ positional }) {
    bootstrap();
    const [action, key, ...rest] = positional;
    if (action === 'set' && key) {
      if (refuseIfUnreadable()) return;
      if (getDotted(DEFAULT_SETTINGS, key) === undefined) return out(`Réglage inconnu : ${key}. Les réglages existants sont dans ${settingsFile()}`);
      const next = JSON.parse(JSON.stringify(loadSettings()));
      setDotted(next, key, parseValue(rest.join(' ')));
      const saved = saveSettings(next);
      bootstrap();
      const result = { file: settingsFile(), [key]: getDotted(saved, key) };
      if (saved.prompt_excerpts === 'none') {
        result.cards_cleaned = scrubPromptText();
        scrubInstinctText();
        writeReport();
      }
      return json(result);
    }
    json({ file: settingsFile(), settings: loadSettings() });
  },

  async uninstall({ flags }) {
    // The watcher writes its state once more while it exits: wait for it, or that write
    // would bring back the folder a purge is about to remove.
    if (await watcher(m => m.stopWatcher())) {
      for (let i = 0; i < 30 && (await watcher(m => m.watcherStatus().running)); i++) sleepSync(100);
    }
    const previousPurge = loadIndex().purged_at;
    rmSync(contractFile(), { force: true });
    const lines = ['Le plugin ne se signale plus au second cerveau. Ses hooks ne font plus rien, et le veilleur de mémoire est arrêté.'];
    if (flags.purge) {
      const cards = cardsDir();
      for (const name of ['sessions', 'reviews', 'exports']) rmSync(join(cards, name), { recursive: true, force: true });
      for (const name of ['index.html', 'machine.json', 'instincts.json', 'README.md']) rmSync(join(cards, name), { force: true });
      try {
        if (!readdirSync(cards).length) rmSync(cards, { recursive: true, force: true });
      } catch { /* already gone */ }
      rmSync(stateDir(), { recursive: true, force: true });
      rmSync(settingsFile(), { force: true });
      lines.push("Les fiches, la page de lecture, les corrections récurrentes, les réglages et l'état interne sont supprimés.");
    } else lines.push(`Les fiches restent dans ${cardsDir()}. Pour les supprimer aussi : relancez avec --purge.`);
    markUninstalled(flags.purge ? new Date().toISOString() : previousPurge);
    lines.push(`Il reste à retirer le plugin lui-même : /plugin uninstall ${INSTALL_ID}`);
    lines.push('Tant que ce n\'est pas fait, rien n\'est relevé. Demander « mon usage » ou « télémétrie » réactive le relevé.');
    out(lines.join('\n'));
  },

  async 'catch-up'() {
    const { settings } = bootstrap();
    json(await refresh(settings, { budgetMs: 60000 }));
  },

  async machine({ flags }) {
    bootstrap();
    // Without consent the snapshot is shown, never kept.
    json(flags.fresh || !hasConsent() ? await collectMachineSnapshot() : await refreshMachineSnapshot({ maxAgeHours: 24 }));
  },

  async watcher({ positional }) {
    bootstrap();
    const settings = recordingSettings();
    const action = positional[0] || 'status';
    if (action === 'stop') return json({ stopped: Boolean(await watcher(m => m.stopWatcher())) });
    if (action === 'start') await watcher(m => m.ensureWatcher(settings));
    json(await watcherInfo(settings));
  },

  async doctor({ flags }) {
    const checks = [];
    const check = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });
    const major = Number(process.versions.node.split('.')[0]);
    check('node', major >= 20, `Node ${process.versions.node} (20 ou plus attendu)`);
    let settings = null;
    try {
      ({ settings } = bootstrap());
      check('dossiers', true, kitDir());
    } catch (error) {
      check('dossiers', false, `écriture impossible dans ${kitDir()} : ${error.code || error.message}`);
    }
    const consent = readConsent();
    check('accord', consent.status === 'accepted', consentLine(consent));
    check('réglages', settings && !settings.unreadable, settings && settings.unreadable ? `illisibles, à réparer : ${settingsFile()}` : settingsFile());
    const heldInstincts = instinctsUnreadable();
    check('instincts', !heldInstincts, heldInstincts ? `illisibles ou d'une version plus récente du plugin, laissés tels quels et plus mis à jour : ${instinctsFile()}` : instinctsFile());
    const contract = readJson(contractFile(), null);
    check('contrat', contract && contract.version === 1 && typeof contract.cards_path === 'string', contractFile());
    const projects = statSafe(claudeProjectsDir());
    check('journaux de session', Boolean(projects), projects ? claudeProjectsDir() : `${claudeProjectsDir()} est absent : aucune session n'a encore tourné sur ce poste`);
    const errors = readHookErrors(Date.now() - HOOK_ERRORS_WINDOW_DAYS * DAY_MS);
    const latest = errors.slice(0, 3).map(e => `${e.when.slice(0, 16).replace('T', ' ')} ${e.event || '?'} : ${e.message}`);
    check('erreurs des hooks', !errors.length, errors.length
      ? `${count(errors.length, 'erreur', 'erreurs')} sur ${HOOK_ERRORS_WINDOW_DAYS} jours, la plus récente d'abord : ${latest.join(' | ')}`
      : `aucune sur ${HOOK_ERRORS_WINDOW_DAYS} jours`);
    if (settings) {
      const caught = await refresh(settings, { budgetMs: 30000 });
      check('fiches', true, `${count(readCards().length, 'fiche', 'fiches')}, sessions encore à lire : ${caught.remaining}`);
      check('page de lecture', Boolean(statSafe(reportFile())), reportFile());
      const processes = listProcesses();
      check('liste des processus', processes.size > 0, processes.size ? `${processes.size} processus lus` : 'lecture impossible : le garde des commandes lourdes laisse tout passer');
      const watcher = await watcherInfo(settings);
      check('veilleur de mémoire', true, watcher.wanted ? (watcher.running ? 'actif' : 'activé, se lance au début de la prochaine session') : 'inactif sur ce système (réglage memory_watcher.enabled)');
      startTracking();
      const silent = silentHooks({ settings, cards: readCards(), consent });
      check('hooks muets', !silent.length, silent.length
        ? silent.map(h => `${h.hook} ne s'est pas lancé ${h.last_seen ? `depuis le ${frenchDay(h.last_seen)}` : `depuis au moins ${HOOK_SILENT_DAYS} jours`}, alors que ${count(h.sessions_since, 'session a eu lieu', 'sessions ont eu lieu')} : vérifiez que le plugin est bien activé dans /plugin`).join(' ; ')
        : `aucun hook actif muet depuis ${HOOK_SILENT_DAYS} jours`);
    }
    if (flags.json) return json({ platform: process.platform, checks });
    out(checks.map(c => `${c.ok ? 'OK     ' : 'À VOIR '} ${c.name} : ${c.detail}`).join('\n'));
    if (checks.some(c => !c.ok)) process.exitCode = 1;
  },

  async help() {
    out([
      'telemetry-brain-kit, télémétrie locale. Rien ne sort du poste.',
      '',
      'Commandes : status, usage [--days N], report [--open], review [--done], export [--days N],',
      '            consent [--yes|--no|--status] [--json], pause, resume, purge [--yes],',
      '            settings [set <clé> <valeur>], uninstall [--purge],',
      '            instincts [--json] [--accept <id> --rule "<texte>"] [--reject <id>],',
      '            hooks [--profile off|minimal|standard] [--disable <hook>] [--enable <hook>] [--json],',
      '            catch-up, machine, watcher [status|start|stop], doctor',
    ].join('\n'));
  },
};

export async function main(argv = process.argv.slice(2)) {
  const { positional, flags } = parseArgs(argv);
  const name = positional[0] || 'help';
  const command = commands[name] || commands.help;
  // Only an acceptance brings back an uninstalled plugin: reading or refusing consent does not.
  const passive = PASSIVE_COMMANDS.has(name) || (name === 'consent' && !flags.yes);
  if (!passive && commands[name]) {
    const purgedAt = reactivate();
    if (purgedAt) {
      bootstrap();
      updateIndex(index => {
        index.purged_at = index.purged_at && index.purged_at > purgedAt ? index.purged_at : purgedAt;
      });
    }
  }
  if (!PASSIVE_COMMANDS.has(name) && !isUninstalled()) {
    try {
      migrate();
    } catch { /* tried again at the next run */ }
  }
  await command({ positional: positional.slice(1), flags });
}

if (isMainModule(import.meta.url)) {
  main().catch(error => {
    process.stderr.write(`telemetry-brain-kit : ${error && error.message ? error.message : error}\n`);
    process.exitCode = 1;
  });
}
