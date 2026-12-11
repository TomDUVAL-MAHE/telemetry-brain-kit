# Changelog

All notable changes to this plugin are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [0.2.0] - 2026-12-11

### Security/Privacy

- Nothing is recorded until the person consents. Without consent the hooks write nothing, no card or machine snapshot is kept and the memory watcher does not start. The answer is kept in `telemetry-state/consent.json` with its date and the plugin version, and a new `consent` command gives or withdraws it. An install that predates consent is asked again; a refusal stops recording and keeps the cards.
- Only sessions begun after the person agrees are read. A log last written before the agreement is never opened, and the time between a refusal and a new agreement is never recorded: after a new agreement, only sessions begun after it are read, never one begun during the refusal.
- Prompt text is masked before it is written: API keys and tokens, the values of password, token, secret and API key pairs, a password said in a French or English sentence, emails and home folders. A word after « code », « clé », « jeton », "token" or "key" is masked only when it looks like a secret, so « status code: 404 », a date or a file path stay as they are. The masking also covers English sentences ("password is: …", "my token is …"), a password named with what it opens (« le mot de passe du wifi est … »), Stripe, Google and GitLab keys, `pwd=` pairs, and home folders whose account name has spaces.
- No prompt excerpt is kept by default (`prompt_excerpts: "none"`); short ones are kept only when the person asks.
- A one-page data sheet for data protection officers and IT managers (`docs/data-sheet.md`): what is collected field by field, where it stays, how long, and how to erase it.
- Commercial use terms (`COMMERCIAL.md`) and a section of the readme on use in a company: the licence stays PolyForm Noncommercial 1.0.0, and use in a company needs a commercial licence granted in writing by the author.

### Added

- Hook profiles (`standard`, `minimal`, `off`) and a switch to cut each hook by name (`session-start`, `session-end`, `heavy-guard`, `memory-watcher`), with the `hooks` command.
- Recurring corrections, grouped into instincts the person can accept or reject (`instincts.json`, schema 1, documented in `docs/instincts-schema.md`), and a weekly review that turns a proposed instinct into a rule only after an explicit yes on its wording. Decisions are stamped in `updated_at`.
- A rejected family of corrections stays quiet for 30 days, then needs twice the promotion threshold to be proposed again.
- An estimated cost in dollars at public API rates, per session, day, project and model, in the reading page (a tile, a chart per day, a column in the sessions table), in `usage`, the weekly review and the export. Prices per million tokens ship in `client/prices.json` with the date they were checked; `~/.brain-kit/telemetry-prices.json` overrides them model by model. A model without a price gives an unknown cost, never zero. It is an estimate, not an invoice.
- Cards keep the one-hour cache writes apart (`cache_creation_1h`) and split the subagents' tokens by model (`subagents.tokens.by_model`).
- Hooks log their own errors to a small journal in the state folder (`hook-errors.jsonl`, masked, rotated at 64 KB), and note when each hook event last ran (`hooks-seen.json`).
- `doctor` reports the hooks' errors of the last 7 days and a hook silent for 3 days while sessions ran, with the plugin active and consented.
- The weekly review flags an MCP server that fails past a documented threshold (at least 10 calls, 3 errors and a 20 % error rate in the week).
- Cards name the git repository (`project.repo`), read from the files under `.git` without running git. The account name never names a project: the home folder, or a repository or folder named after the account, is `~` in the card and in the references of `instincts.json`.

### Changed

- Instincts are scoped by git repository rather than folder name, so two worktrees or clones of one repository count as one project. Outside git the folder name is kept as the project, but only two distinct git repositories make an instinct global: each reference now carries its `repo` (schema still 1, a field added).
- Accepted and rejected instincts are never removed by retention, only by an explicit purge, even with no reference left; open ones still lose the references of deleted cards. An `instincts.json` that cannot be read, or of a later schema, is never rewritten, and `doctor` reports it.
- Saving the settings keeps keys the plugin does not know, whatever command saves them.
- Tokens by model in the aggregate now include the subagents' tokens; on a card written before 0.2.0 they show under one line, `sous-agents (modèle non relevé)`.
- `purge` also removes the hooks' error journal.

### Migration from 0.1

- On the first run of 0.2.0 on a 0.1 install, done once and even without consent since both only reduce data: `prompt_excerpts: "short"` is turned back to `"none"` and the excerpts already in the cards are erased, then the text still stored (cards, `reviews/*.md`, the reading page, rebuilt) is masked. The consent line says the change of setting, and the erasing or masking only when it happened; `migrations.json` counts the cards erased and masked. A marker in `telemetry-state/migrations.json` keeps it from running again. Unknown settings keys are kept.
- Consent is asked at the next session start; nothing is recorded until the person answers yes, and sessions begun before that are never read.
- Cards written by 0.1 have no `project.repo`, no `cache_creation_1h` and no split of subagent tokens by model: their one-hour cache writes are priced at the five-minute rate and the cost of their subagents is shown as unknown, until a card is rebuilt.
- References in `instincts.json` written before 0.2.0 keep the folder name as their project until their card is rebuilt.
