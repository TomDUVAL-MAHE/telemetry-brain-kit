# Instincts, schema 1

An instinct is a correction the person keeps making to the assistant, grouped across sessions until it is worth turning into a rule. The plugin finds them with word patterns only: no model call, no network. It never writes a rule by itself: a rule exists only once the person has accepted a wording, through the weekly review skill or the command line.

This file is a contract. Other tools read `instincts.json` (the `learn` skill of brain-kit files accepted rules into the brain): a reader can rely on every field below, must ignore fields it does not know, and must accept a `family` value it does not know.

## Where

`<cards folder>/instincts.json`, next to the `sessions/` folder of the session cards. The cards folder is `cards_path` in `~/.brain-kit/telemetry.json` (`<brain>/system/telemetry/` when a brain is declared, otherwise `~/.brain-kit/telemetry/`). The file is absent until a correction has been seen.

## When it is written

At the end of every session, right after the session card is written, and at every catch-up. The file is rebuilt from the cards on disk and from the decisions already in the file, under a lock, so the same cards always give the same instincts: running it twice changes nothing, apart from what depends on the date (`confidence` from one day to the next, and the end of the quiet month after a rejection, see Status). The file is not written again when its content would not change. Nothing is written without the person's consent, nor while the plugin is paused. A file that cannot be read as schema 1, because it is broken, was written by a later version, or holds an accepted or rejected instinct without its `id` or its `family`, is never rewritten, since it may hold accepted rules: it stays as it is, is no longer updated, and `doctor` reports it.

## Top level

| Field | Type | Meaning |
|---|---|---|
| `schema` | number | `1`. Readers must ignore a file with another value. |
| `generator` | string | `telemetry-brain-kit`. |
| `updated_at` | ISO date | When the content of the file last changed: a rebuild that changed something, or a decision. |
| `excerpts_kept` | boolean | `true` when the person keeps short prompt excerpts (`prompt_excerpts` is `"short"`). When `false`, the file holds no prompt text at all. |
| `promotion` | object | `{ "min_occurrences": 3, "min_sessions": 2, "after_rejection": { "quiet_days": 30, "factor": 2 } }`: the threshold described under Status, and how it changes after a rejection. `after_rejection` was added in version 0.2.0 of the plugin; a reader must not require it. |
| `instincts` | array | The instincts, sorted by status (`proposed`, `candidate`, `accepted`, `rejected`), then by `confidence`, highest first, then by `id`. |

## An instinct

| Field | Type | Meaning |
|---|---|---|
| `id` | string | `ins-` followed by 12 hexadecimal characters. Stable: given once, when the instinct first appears, and never recomputed. It is derived from the family and the session and time of the first correction, never from prompt text. |
| `status` | string | `candidate`, `proposed`, `accepted` or `rejected`. See Status. |
| `rule` | string or null | The rule the person validated, masked like any stored text. `null` until the instinct is accepted, and always `null` when it is rejected. |
| `family` | string | The family of wording the corrections matched. See Families. |
| `occurrences` | number | Number of corrections in `refs`. |
| `sessions` | number | Number of distinct sessions in `refs`. |
| `refs` | array | One item per correction, oldest first: `{ "session_id": string, "at": ISO date or null, "project": string or null, "repo": string or null }`. See References. |
| `first_seen`, `last_seen` | ISO date or null | Time of the oldest and of the newest dated correction in `refs`. |
| `confidence` | number | Between `0.3` and `0.9`, two decimals. See Confidence. |
| `scope` | string | `global` when the corrections come from two distinct git repositories or more (two distinct `repo` values in `refs`), `project` otherwise. Folders outside git, and references with no `repo`, never make an instinct global. Before version 0.2.0 two distinct projects of any kind did. |
| `project` | string or null | The project when every correction comes from one project, `null` otherwise: always when `scope` is `global`, and when a `project` instinct comes from more than one project that is not a distinct git repository (several folders outside git, a repository and a folder outside git, or references with no `repo`). |
| `projects` | array of strings | Every distinct project in `refs`, sorted. |
| `sample` | string or null | Only when `excerpts_kept` is `true`: the first 120 characters of one correction of the group, masked. `null` otherwise. |
| `decided_at` | ISO date or null | When the person accepted or rejected the instinct. `null` while it is `candidate` or `proposed`. |

## References

A reference points at one correction without holding its text. `session_id` is the id of the session in the AI tool, and names its log file (`<session_id>.jsonl` under the tool's projects folder). `at` is the exact `timestamp` of the prompt line in that log, as the tool wrote it, so a reader finds the correction with a plain search for that string and reads the few lines around it. `project` is the project of the session card: its `project.repo` when the session ran in a git repository, so that two worktrees of one repository count as one project, otherwise its `project.label`, the last segment of the working folder. It never holds the account name: the home folder, or a project named after the account, is `~`, even on a card written before that rule. `repo` is the card's `project.repo`, `null` outside git; it was added in version 0.2.0, and a reference written before has none, which a reader must take as `null`. Before version 0.2.0 it was always `project.label`; references written then keep that value until their card is rebuilt.

The command `instincts --json` adds a `transcript` field to each reference: the full path of the log on this machine. It is never stored in `instincts.json`, because that path carries the account name.

## Families

Each correction is put in the first family, in this order, whose wording it matches. The patterns are in `client/lib/conversation.mjs`; text is compared lowercased and without accents.

| Family | Wording, in French and English |
|---|---|
| `already_said` | « je t'ai déjà dit », « je vous l'avais précisé »; "I told you", "I already said", "you forgot", "you ignored" |
| `misunderstood` | « tu as mal compris », « mal lu », « tu t'es trompé »; "you misunderstood", "you misread" |
| `not_what_i_asked` | « ce n'est pas ce que », « c'est pas bon », « je n'ai pas demandé »; "not what I asked", "not what I meant" |
| `still_failing` | « toujours pas », « encore faux », « ça marche pas »; "still broken", "doesn't work", "you broke" |
| `undo` | « annule ça », « reviens en arrière »; "revert that", "undo this" |
| `wrong` | « c'est faux »; "that's wrong", "that's not", "that's incorrect" |
| `flat_no` | A prompt that opens with « non » or "no", « pas du tout », « pas ça » |

New families may be added without changing the schema number.

## Grouping

Corrections are grouped by family, not by project: the projects of a group only set its `scope`.

When `excerpts_kept` is `false`, there is one open instinct per family. When it is `true`, a correction long enough to compare (four words of four letters or more) joins the open instinct of its family whose `sample` shares at least half of its significant words with it (the `similarity()` of `client/lib/conversation.mjs`, Jaccard on words of four letters or more), or starts a new one; a shorter correction joins the family's instinct without a sample. Turning excerpts off empties every `sample` and merges the groups of each family again; the ids of the merged groups are kept where they can be.

## Status

| Status | Meaning |
|---|---|
| `candidate` | Seen, not yet often enough. |
| `proposed` | Seen at least `promotion.min_occurrences` times (3) in at least `promotion.min_sessions` sessions (2), with the stricter rule below when its family was rejected. The weekly review shows these to the person. An instinct whose references shrink below the threshold (retention, a rebuilt card) goes back to `candidate`. |
| `accepted` | The person accepted a rule for it. `rule` holds the text. |
| `rejected` | The person said it is not worth a rule. |

`candidate` and `proposed` are open: new corrections of the same family (and, with excerpts, of a similar wording) join them. `accepted` and `rejected` are closed: they keep the references they had when the person decided, and a later correction of the same kind starts a new instinct, with a new id. A decision is only made by the person: `cli.mjs instincts --accept <id> --rule "<text>"` or `cli.mjs instincts --reject <id>`, on an open instinct.

### After a rejection

A rejection quiets the whole family, so the person is not asked the same question again the next week. Take the latest `decided_at` among the `rejected` instincts of a family. For `after_rejection.quiet_days` (30) days after it, every open instinct of that family stays `candidate`, however often it is seen: its corrections are still counted, they are just not proposed. From then on, an open instinct of that family becomes `proposed` only once it reaches `after_rejection.factor` (2) times the usual threshold: 6 corrections in 4 sessions. The corrections made during the quiet month count towards it. A later rejection in the same family starts a new quiet month, with the same factor; an accepted instinct changes nothing. Other families are not affected.

## Confidence

```
confidence = 0.3 + 0.6 × (0.4 × occ + 0.4 × ses + 0.2 × rec)
occ = min(occurrences, 10) / 10
ses = min(sessions, 5) / 5
rec = 1 when last_seen is 7 days old or less, 0 at 60 days or more, linear in between (0 with no dated reference)
```

Rounded to two decimals. One correction seen today gives `0.49`; ten corrections over five sessions, the last one this week, give `0.9`. It is computed again at every rebuild, so it fades when a correction stops coming back.

## Text and privacy

With `prompt_excerpts` at `"none"` (the default), the file holds no prompt text, neither in clear nor hashed: references, counts, families and project labels only. With `"short"`, `sample` holds 120 masked characters. Every text written (`sample`, `rule`) goes through `client/lib/redact.mjs` first.

Retention (`retention_days`) applies through the cards: for an open instinct (`candidate`, `proposed`), a reference whose session card was removed disappears, and an open instinct left with no reference is removed. A decided instinct (`accepted`, `rejected`) is never removed by retention: it keeps the references it was decided on, even once their cards are gone, and stays even with no reference left, so a rule and a rejection outlive the cards. Only a purge and an uninstall with purge remove decisions: they delete `instincts.json`.

## Compatibility

Adding a field or a family does not change the schema number. Renaming or removing one does.
