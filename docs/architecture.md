# Architecture

The plugin is plain Node (20 or later, ES modules, built-in modules only). It reads the session logs the AI tool already writes, and turns each one into a session card. Nothing is sent anywhere: `tests/no-network.test.mjs` fails if a shipped file imports a network module, calls a network API or shells out to a network command.

## Layout

```
.claude-plugin/        plugin and marketplace manifests
hooks/hooks.json       the five hook registrations, all pointing at client/hook.mjs (named hooks: see Hook profiles)
client/hook.mjs        single hook entry point; never blocks, always exits 0
client/worker.mjs      detached process: catch-up, retention, machine snapshot, page
client/cli.mjs         commands used by the skills and by a person in a terminal
client/sources/        one reader per AI tool: log file -> neutral trace
client/lib/            trace -> card, store, instincts, aggregate, review, export, settings, paths
client/guard/          heavy-command guard (shell parsing, classification, process table)
client/watcher/        memory watcher (engine, one adapter per system, daemon, launcher)
report/                the local reading page (template + renderer)
skills/                my-usage, weekly-review, telemetry
tests/                 node:test suites; every fixture is made up
```

## Data flow

```
session log (.jsonl)
   -> client/sources/claude-code.mjs   readSessionTrace()   neutral trace
   -> client/lib/card.mjs              buildCard()          card, schema 1
   -> client/lib/store.mjs             catchUp()            <cards>/sessions/<id>.json
   -> client/lib/instincts.mjs         updateInstincts()    <cards>/instincts.json
   -> client/lib/aggregate.mjs         aggregate()          one reading of a set of cards
        -> report/render.mjs           the page
        -> client/cli.mjs usage        the my-usage skill
        -> client/lib/review.mjs       the weekly review
        -> client/lib/export.mjs       the export
```

Every reader of the cards goes through `aggregate()`, so the page, the skill and the export cannot disagree.

`instincts.json` (schema in [instincts-schema.md](instincts-schema.md)) is a fold of the cards: each card lists its corrections in `conversation.correction_refs` (time and family, text only with short excerpts), and `updateInstincts()` groups them again from all the cards on disk, keeping the decisions already in the file. The worker and every refreshing command call it after retention and masking, under a lock, so a rebuilt card, a retention pass or a log out of scope never counts a correction twice or keeps a stale one. `cli.mjs instincts --accept|--reject` records the person's decision; the weekly review skill calls it only after an explicit yes.

## The trace, and how to add another tool

`readSessionTrace(file)` returns:

```js
{
  source, session_id, cwd, cwd_count, branch, permission_modes,
  client: { entrypoint, version },
  events: [
    { t, kind: 'prompt', origin: 'human' | 'headless' | 'automated', text },
    { t, kind: 'interrupt' },
    { t, kind: 'slash_command', name },
    { t, kind: 'response', id, model, usage, context_tokens, helper },
    { t, kind: 'tool_call', id, name, input: { path?, command?, skill?, subagent_type?, background? } },
    { t, kind: 'tool_result', id, error, permission: { accepted, by } | null },
    { t, kind: 'compaction', trigger, pre_tokens, post_tokens },
    { t, kind: 'tick' },
  ],
  lineage: { first_uuid, replayed_entries, derived_from },
  subagents: { transcripts, scanned, partial, responses, tokens, tools_total, tool_errors, by_type },
}
```

`buildCard()` only knows this shape. To support another tool, write `client/sources/<tool>.mjs` that lists its logs and produces the same trace, and have `store.catchUp()` iterate over it. The card, the page and the review need no change.

Facts about Claude Code logs the reader relies on (checked on real logs, structure only):

- One API response is written as several lines sharing `message.id`, each repeating the usage; only the last has the final output count. Usage is merged per id, keeping the highest value of each counter.
- A response that called a server-side helper carries `usage.iterations`; the top-level usage is the sum of the main model's passes, so the context size is the last `message` iteration alone.
- A human prompt can be a list of text blocks whose first ones are harness reminders.
- `origin.kind` / `turnOrigin` tell a human prompt from a turn started by another session, a task notification or a scheduled run. The desktop app marks human prompts with `promptSource: "sdk"`, so that field does not mean "headless".
- A forked or resumed session starts with a copy of its parent's lines, rewritten with the new session id. The store skips every entry an older related log already holds (same first entry, or named in a `derived-from` record).
- Subagent logs live in `<session>/subagents/**/agent-*.jsonl`.

## Hooks

| Event | What happens |
|---|---|
| `SessionStart` | Sets the plugin up (folders, settings, contract file), starts the detached worker for a catch-up, starts the memory watcher where it is on, and adds one line to the context when the weekly review is due. Without consent it does none of this: on a fresh start (`source` `startup`) it shows one line asking for consent, and writes nothing. |
| `SessionEnd` | Starts the detached worker with the ending session's log, and returns at once. The tool gives end-of-session hooks about 1.5 seconds; a plugin cannot raise that. |
| `PreToolUse` (`Bash`, `PowerShell`) | Heavy-command guard. |
| `PostToolUse`, `PostToolUseFailure` (`Bash`, `PowerShell`) | Relays the memory watcher's stop notices to the right session. |

### Hook profiles

`client/hook.mjs` reads the settings once, after the consent check: `hooks.profile` (`off`, `minimal`, `standard`, default `standard`) and `hooks.disabled` (names cut on top of the profile). The names are stable, defined in `HOOK_NAMES` of `client/lib/settings.mjs`:

| Name | Event | What it gates |
|---|---|---|
| `session-start` | `SessionStart` | the catch-up worker and the weekly review reminder |
| `session-end` | `SessionEnd` | the worker that writes the card of the session that ended |
| `heavy-guard` | `PreToolUse` | the heavy-command guard (`decide()` gets `heavy_guard.enabled: false`) |
| `memory-watcher` | `SessionStart`, tool events | starting the watcher and relaying its notices; `watcherWanted()` and `recordingSettings()` also say no, so a running watcher stops at its next tick |

`minimal` keeps `session-end` only; `off` keeps none. Consent comes first: the consent line is shown whatever the profile. A pause then stops every hook. `bootstrap()` still runs at session start and end while paused, as long as the profile keeps one of the hooks of that event. The CLI is not gated by the profile: its commands still read the logs. `cli.mjs hooks [--profile p] [--disable n] [--enable n] [--json]` shows and changes both settings, and `status` shows them.

### Consent

`telemetry-state/consent.json` holds `{ "version": 1, "consent": "accepted" | "refused", "at": "<ISO date>", "plugin_version": "<package.json version>" }`, written by `cli.mjs consent --yes | --no`. No file means no answer yet: a new install, an install from before consent existed, or one whose state was purged at uninstall. Until the answer is `accepted`, every hook returns at once, the worker skips, the CLI builds no card, the memory watcher behaves as if paused, and the contract file says `enabled: false`. Nothing is read retroactively: a session that began before the latest acceptance, its `at`, is never read, even one begun during an earlier period of acceptance; `recording_since`, written by earlier builds, is ignored. A log last written before that date is not opened; for the others only the creation date of the log, or else the time of its first line, is looked at, and the session is indexed as `before_consent` with no file path, so no later session reads it as an ancestor. Events dated before it are dropped from any card as if paused. A second `consent --yes` changes nothing. A refusal keeps every file and the cards already written; when it is followed by an acceptance, the time in between is also added to the index as a pause, and only sessions begun after the new acceptance are read. `consent --status` and `consent --no` do not lift an uninstall; `consent --yes` does.

### Migration from 0.1

`client/lib/migrate.mjs` runs at every entry point (hook, CLI, worker through `bootstrap()`), before the consent check, and acts once. On an install that has a readable settings file and no `v0.2` entry in `telemetry-state/migrations.json`, it sets `prompt_excerpts` back to `"none"` if it was `"short"` (keeping the file's modification date), erases the excerpts of every card when it turned them off (subject, excerpts, text of the correction references), masks with `redact()` the text left in the cards and every `reviews/*.md`, and renders the page again from those cards. The marker is written last and records what was done (`cards_cleared`, `cards_masked`, `reviews_masked`, `page_rewritten`); a reset of the excerpts is noted first (`pending`), so a run cut short still reports it; the consent line reads it to say that short excerpts were turned off, and that text was erased or masked only when a count is above zero. A machine with no settings file is left untouched, so a new install still writes nothing before consent; `bootstrap()` marks a settings file it has just created, so a later choice of short excerpts is not undone. An unreadable settings file is never rewritten: the step waits until it is repaired.

The catch-up rebuilds the card of every log whose size or modification time changed since it was last read. It is the normal path and the safety net at once: a session whose end hook never ran (crash, power loss, app closed) gets its card at the next session start, or at the next command of the plugin.

Every entry point (hook, worker, CLI) calls `bootstrap()`, so a plugin installed in the middle of a session is fully set up by the first skill the person runs.

## Files on the machine

| Path | Written by | Content |
|---|---|---|
| `~/.brain-kit/config.json` | the brain installer | `{ "version": 1, "brain_path": "…" }`. Read-only here. |
| `~/.brain-kit/telemetry.json` | this plugin | `{ "version": 1, "enabled": true, "cards_path": "…" }`. Tells the brain's own skills to hand over. `enabled` is `false` while paused or without consent; the file is removed by `uninstall`. |
| `~/.brain-kit/telemetry-settings.json` | this plugin, and the person | Settings, written in full so they can be read and edited by hand. A file that no longer parses is never replaced: the plugin stays paused, with no prompt text, until it is repaired or removed. |
| `~/.brain-kit/telemetry-prices.json` | the person | Optional. Prices per model, in the format of `client/prices.json`, read before it model by model. Never written by the plugin. |
| `~/.brain-kit/telemetry-uninstalled.json` | this plugin | Left by `uninstall`. While it exists, hooks and the worker do nothing, so a plugin that is still installed cannot rebuild what was removed. Any other explicit command removes it. |
| `~/.brain-kit/telemetry-state/` | this plugin | `consent.json`, `migrations.json`, `index.json` (which log gave which card, last review, pauses, purge date), locks, `guard-log.jsonl`, watcher files, `hook-errors.jsonl` (the hooks' own errors, masked, rotated at 64 KB into `hook-errors.1.jsonl`), `hooks-seen.json` (when each hook event last ran, written at most once an hour). |
| `<brain>/system/telemetry/` or `~/.brain-kit/telemetry/` | this plugin | `sessions/*.json`, `instincts.json`, `index.html`, `machine.json`, `reviews/`, `exports/`. |

`TELEMETRY_BRAIN_KIT_HOME` replaces the home directory for everything under `.brain-kit` (tests and trials). `CLAUDE_CONFIG_DIR` is honored for the location of the session logs.

## Privacy rules enforced by tests

- No network module, API or command in shipped code (`tests/no-network.test.mjs`).
- A hook outside the profile, or cut by name, does nothing; consent and pause come first (`tests/hook-profiles.test.mjs`).
- With `prompt_excerpts: "none"`, a card holds no prompt text (`tests/card.test.mjs`, `tests/cli.test.mjs`).
- Prompt text kept in a card is masked first: keys, tokens, passwords, emails, home folders (`tests/redact.test.mjs`, `tests/card.test.mjs`, `tests/cli.test.mjs`).
- The export holds no prompt text, path, project name or session id (`tests/cli.test.mjs`).
- The page loads nothing: no remote address, no outside resource, and a content security policy of `default-src 'none'` (`tests/report.test.mjs`).
- Without consent the hooks write nothing and record nothing, an older install is asked again, and a refusal keeps the cards; a session begun before the acceptance is never read (`tests/consent.test.mjs`).
- A purge is not undone by the next catch-up; events that happened during a pause are dropped before a card is built; after an uninstall the hooks rebuild nothing (`tests/store.test.mjs`, `tests/cli.test.mjs`).
- Turning excerpts off also removes the prompt text already written in cards and in the page (`tests/cli.test.mjs`).
- With excerpts off, `instincts.json` holds references and no prompt text; turning excerpts off empties its samples; a purge deletes it; a rule is recorded only by an explicit command, masked (`tests/instincts.test.mjs`).
- An install from 0.1 has short excerpts turned off and erased from its cards, and the rest of its stored text masked, once, without consent and without reading a session (`tests/migrate.test.mjs`).
