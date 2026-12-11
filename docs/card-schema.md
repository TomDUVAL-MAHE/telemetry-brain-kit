# Session card, schema 1

One JSON file per session, written to `<cards folder>/sessions/<session id>.json`. A card is computed from the session log alone, with no model call, so the same log always gives the same card. It is rebuilt whenever the log changes.

A card never holds a full prompt (only the short beginnings listed under `conversation`, and none at all when excerpts are off), a file's content, a user name or a host name. The working folder is stored with the home directory replaced by `~`.

Every piece of prompt text is masked before it is cut short and written (`client/lib/redact.mjs`): API keys and tokens (`sk-`, `sk-ant-`, `sk_live_`, `sk_test_`, `rk_live_`, `ghp_`, `gho_`, `github_pat_`, `glpat-`, `xox…-`, `AKIA…`, `AIza…`, signed web tokens, `Bearer` headers) and the values of `password`, `passwd`, `pwd`, `token`, `secret` and `api_key` pairs, the word that follows « mot de passe », « mdp » or "password" (after `:`, `=`, « est », « c'est » or "is", also with what it opens in between, « le mot de passe du wifi est », and after a filler such as « c'est bien »), and the word that follows « clé », « jeton », « code », "token", "key" or "api key" in the same forms when it looks like a secret (four digits or more, or six characters or more mixing a digit or a rare symbol with other characters, a date or a file path aside: « status code: 404 », « le code est cassé » and « code: src/app/main.ts » stay as they are), become `[secret]`, email addresses become `[email]`, and a home folder (`/Users/<name>`, `/home/<name>`, `C:\Users\<name>`, a name of up to three words with spaces included) becomes `~`. Cards written before masking existed are masked in place at the next refresh.

## Top level

| Field | Type | Meaning |
|---|---|---|
| `schema` | number | `1`. Readers must ignore cards with another value. |
| `generator` | string | `telemetry-brain-kit`. |
| `source` | string | Which reader produced the trace. `claude-code` today. |
| `session_id` | string | The tool's own session id. |
| `generated_at` | ISO date | When the card was computed. |
| `recovered` | boolean | `true` when the card was built by the catch-up pass rather than by the end-of-session hook. |
| `partial` | boolean | `true` when the scan of subagent logs hit its time budget. |

## `client`

`entrypoint` (for example `cli` or `claude-desktop`), `version` of the tool, `platform` of the machine.

## `project`

`label` (last segment of the working folder), `repo` (the git repository of the working folder, or `null`: see below; neither ever holds the account name: the home folder, a folder right under `/Users`, `/home` or `C:\Users`, a repository whose main folder is one of them, and any name equal to the account name are written `~`; cards written before version 0.2.0 keep the `label` they had), `cwd` (home shortened to `~`), `cwd_count` (how many working folders the session used), `branch`.

`repo` names the repository, not the folder, so that two worktrees or two clones of one repository give the same value: the last segment of the `origin` remote, without `.git`, when there is one; otherwise the name of the main worktree's folder (the folder that holds the common `.git`), or of a bare repository. It is read from the files under `.git` when the card is written, without running git, and only that name is kept, never the remote's address. `null` outside a git repository, when the working folder no longer exists, and on cards written before version 0.2.0.

## `time`

| Field | Meaning |
|---|---|
| `start`, `end` | First and last timestamp of the session, ISO, UTC. |
| `date` | Local calendar day of `start`, `YYYY-MM-DD`. Every aggregate groups on it. |
| `wall_min` | `end - start`. |
| `active_min` | Sum of the gaps shorter than 5 minutes: something was happening. |
| `wait_min`, `waits` | Gaps between 5 and 90 minutes: reading, reviewing, a break. |
| `dormant_min`, `dormant_gaps` | Gaps of 90 minutes or more: a session left open. Not work. |

A step back in time (a resumed session replays older lines) is ignored.

## `prompts`

| Field | Meaning |
|---|---|
| `human` | Prompts typed by the person. |
| `headless` | Prompts sent by a script through the non-interactive mode. |
| `automated` | Turns started by another session, a background task or a scheduled run. |
| `interrupts` | Times the person interrupted the assistant. |
| `chars` | `total`, `median`, `max` length of the human prompts. |

Harness text (reminders, skill bodies, compaction summaries, slash commands) is never counted as a prompt.

## `turns`

`responses`: API responses of the main conversation, each counted once even though the log writes one line per content block. `per_human_prompt`: their ratio to `prompts.human`.

## `conversation`

| Field | Meaning |
|---|---|
| `corrections`, `rephrasings`, `validations` | Human prompts matching generic French and English wording patterns. A rephrasing is also detected when a prompt shares most of its significant words with the previous one. A rough signal, not a judgement. |
| `first_prompt` | `chars`, and `has_verification_criterion`: whether the opening prompt names a way to check the result. `null` when there is no human prompt. |
| `subject` | First 80 characters of the opening prompt, or `null` when excerpts are off (the default: `prompt_excerpts` is `"none"` unless the person sets it to `"short"`). |
| `excerpts` | Up to 10 items `{ kind, text, responses_after, active_min_after }` for corrections and rephrasings: the first 120 characters of the prompt and what it cost until the next human prompt. Empty when excerpts are off. |
| `excerpts_kept` | Whether the card was built with excerpts on. |
| `correction_refs` | Up to 50 items `{ at, family, text }`, one per correction: `at` is the exact timestamp of the prompt line in the log (or `null`), `family` the wording family listed in [instincts-schema.md](instincts-schema.md), `text` the masked first 120 characters, or `null` when excerpts are off. Feeds `instincts.json`. Absent from cards built before this field existed. |

## `tools`

`total`, `errors`, `error_rate_pct`; `by_name`: `{ "<tool>": { calls, errors } }` (the 40 most called, the rest under `other`); `mcp`: `{ "<server>": { calls, errors } }`. A call refused by a permission decision is not an error.

## `permissions`

`accepted`, `rejected`, `rejected_by` (`hook`, `classifier`, `rule`, `safety_check`, `user`, `other`), `modes` (permission modes seen).

## `skills`

`launched`: `{ "<skill>": count }` from the skill tool; `slash_commands`: `{ "<command>": count }`.

## `subagents`

`launched` and `by_type` come from the parent conversation. `transcripts`, `scanned`, `responses`, `tokens`, `tools_total`, `tool_errors` come from the subagents' own logs and are never mixed into the parent's counts. `tokens.by_model` splits the subagents' tokens by model, with the same counters as the main `tokens.by_model` (since 0.2.0: an older card has no split, and the cost of its subagents is unknown).

## `tokens`

`input`, `output`, `cache_read`, `cache_creation`, `total`, for the main conversation; `by_model` with the same counters plus `responses`; `cache_share_pct`: share of the prompt side read from the cache; `total_with_subagents`.

`cache_creation_1h` (since 0.2.0, also in each `by_model` entry and in `subagents.tokens`) is the part of `cache_creation` written to the one-hour cache, which costs more than the five-minute one. It is a subset: no total adds it.

## Cost

A card holds no price. The cost is computed when the cards are read (`client/lib/aggregate.mjs`), from the price file: `client/prices.json` ships with the plugin, and `~/.brain-kit/telemetry-prices.json`, in the same format, wins model by model. Prices are dollars per million tokens: `input`, `output`, `cache_read`, `cache_write` (five-minute cache) and `cache_write_1h` (one-hour cache, the five-minute price when empty). A model matches by its exact name or by its name without a trailing date (`claude-haiku-4-5-20251001` takes `claude-haiku-4-5`), never by prefix. A model without all four prices is unpriced.

The aggregate gives `cost_usd` and `cost_unpriced_tokens` in `totals`, in each `by_day`, `by_project` and `by_model` entry, and in each session row. `cost_usd` sums what has a price; it is `null` when nothing had one, and `cost_unpriced_tokens` above 0 says the figure leaves those tokens out. `cost` gives the note, the date the prices were checked, their source and `unpriced_models`. It is an estimate at public API rates, not an invoice: a subscription does not cost that. Since 0.2.0, `by_model` in the aggregate also counts the subagents' tokens.

When a response called a server-side helper model, the helper's usage is added under its own model name.

## `context`

`end_tokens`: size of the context at the last response; `peak_tokens`; `compactions`, `compactions_auto`, `compaction_pre_tokens_max`.

## `brain`

Only meaningful when a second brain is declared in `~/.brain-kit/config.json` (`configured`). `reads`, `writes` (tool calls on a path under the brain), `shell_mentions`, `captures`, `end_of_day`, `files_read`, `files_written` (paths relative to the brain, 30 at most).

## `commands`

`shell_calls`, `background`, `heavy` (shell commands the heavy-command guard classifies as heavy).

## `lineage`

`replayed_entries`: lines copied from a parent session and therefore not counted here; `derived_from`: parent session ids when the log names them.

## `memory`

`peak_footprint_mb`: highest footprint the memory watcher saw that day for a session in this working folder, or `null`.

## Compatibility

Adding a field does not change the schema number. Renaming or removing one does.
