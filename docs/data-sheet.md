# Fiche données personnelles

Une page pour la personne qui doit répondre de ce que le plugin telemetry-brain-kit fait des données : un délégué à la protection des données, un responsable informatique, ou l'utilisateur lui-même. Le détail technique des fiches est dans [card-schema.md](card-schema.md), celui des fichiers dans [architecture.md](architecture.md).

## Ce que fait le plugin

Il lit les journaux de session que Claude Code écrit déjà sur le poste et en tire une fiche chiffrée par session, sans appel à un modèle. Tout reste sur le poste de la personne, qui est la seule à le lire.

## Ce qui est collecté, champ par champ

| Bloc de la fiche | Contenu |
|---|---|
| Identification | Identifiant de session de l'outil, date de calcul, outil et version, système (`client`) |
| `project` | Nom du dossier de travail, nom du dépôt git (le dernier segment du dépôt distant `origin`, jamais son adresse, sinon le dossier du dépôt principal), son chemin avec le dossier personnel remplacé par `~`, nombre de dossiers, branche git. Le dossier personnel, ou un dossier ou un dépôt qui porte le nom du compte, est nommé `~` |
| `time` | Début et fin, jour, temps actif, attentes, périodes laissées ouvertes |
| `prompts`, `turns` | Nombre de prompts écrits, automatiques ou par script, interruptions, longueur des prompts (total, médiane, max), nombre de réponses |
| `conversation` | Nombre de corrections, reformulations, validations ; l'horodatage et le genre de formulation de chaque correction (50 au plus) ; le premier prompt contient-il un critère de vérification. Texte : rien par défaut (voir plus bas) |
| `tools`, `permissions` | Appels et erreurs par outil et par connecteur MCP, autorisations accordées ou refusées et par qui |
| `skills`, `subagents` | Skills et commandes lancés, sous-agents et leur consommation |
| `tokens`, `context` | Tokens par modèle, dont l'écriture de cache à une heure, part relue depuis le cache, taille du contexte, compactions. Aucun prix : le coût estimé est calculé à la lecture, à partir du fichier de prix, et n'est qu'une estimation au tarif de l'API, pas une facture |
| `brain` | Lectures et écritures dans le second cerveau, chemins relatifs au cerveau (30 au plus) |
| `commands`, `lineage`, `memory` | Nombre de commandes shell et de commandes lourdes, sessions parentes, pic mémoire du dossier |

À côté des fiches :

- `instincts.json` : les corrections récurrentes (format dans [instincts-schema.md](instincts-schema.md)). Pour chaque groupe : un identifiant, un statut (candidate, proposée, acceptée, refusée), le genre de formulation (par exemple « déjà dit »), le nombre de corrections et de sessions, et pour chaque correction l'identifiant de session, l'horodatage, le nom du projet et celui de son dépôt git ; une confiance calculée, la portée (un projet, ou plusieurs dépôts git). Avec `prompt_excerpts` à `"none"`, aucun texte de prompt, ni en clair ni haché. Avec `"short"`, un exemple masqué de 120 caractères par groupe. Une règle n'y est écrite qu'après l'accord explicite de la personne, masquée elle aussi. Le chemin des journaux de session n'y figure pas.
- `machine.json` : système, processeur, mémoire, versions des outils, noms des configurations d'IA présentes, dossiers de travail les plus utilisés (avec `~`).
- `index.json`, dans le dossier d'état : la liste des journaux déjà lus, **avec leur chemin complet, qui contient le nom du compte**, les dates de pause et de purge.
- Journaux des gardes mémoire : refus du garde (règle, programme, script), commandes arrêtées ou réservées (texte de la commande, masqué), numéros de processus. `watcher-state.json` garde le texte brut des commandes suspendues le temps de la suspension, pour vérifier qu'il reprend le bon processus.
- `reviews/` et `exports/` : ce que la personne a elle-même demandé (revue de la semaine, export agrégé sans texte ni chemin).

## Ce qui n'est jamais collecté

Le texte complet des prompts et des réponses, le contenu des fichiers lus ou écrits, les documents, le navigateur, les messageries, le nom d'utilisateur et le nom de la machine dans les fiches.

## Extraits de prompts et masquage

Par défaut (`prompt_excerpts` à `"none"`), aucune fiche ne contient de texte de prompt. Si la personne le demande (`"short"`), une fiche garde le début du premier prompt (80 caractères) et de dix corrections ou reformulations au plus (120 caractères). Avant d'être écrit, ce texte est masqué par `client/lib/redact.mjs` : clés d'API et jetons (`sk-`, `sk_live_`, `sk_test_`, `rk_live_`, `ghp_`, `github_pat_`, `glpat-`, `xox…-`, `AKIA…`, `AIza…`, jetons signés, `Bearer`), valeurs de `password`, `pwd`, `token`, `secret`, `api_key`, le mot qui suit « mot de passe », « mdp » ou « password » (après « : », « = », « est », « c'est » ou « is », même avec un complément comme « le mot de passe du wifi est » ou un mot comme « c'est bien »), et celui qui suit « clé », « jeton », « code », « token », « key » ou « api key » dans les mêmes formes quand il ressemble à un secret (quatre chiffres ou plus, ou six caractères ou plus qui mêlent un chiffre ou un symbole rare à d'autres caractères, hors date et chemin de fichier : « status code: 404 », « le code est cassé » ou « code: src/app/main.ts » restent tels quels) deviennent `[secret]`, les adresses mail `[email]`, le dossier personnel `~`, même quand le nom du compte contient des espaces. Le masquage repose sur des motifs : un secret sans forme reconnaissable peut passer. Revenir à `"none"` efface les extraits déjà écrits.

## Consentement

Rien n'est relevé tant que la personne n'a pas accepté : les hooks n'écrivent rien, aucune fiche ni instantané du poste n'est gardé, les gardes mémoire sont arrêtés. Au début d'une nouvelle session, une ligne lui demande son accord et dit ce qui serait écrit et où. L'accord ou le refus est gardé dans `telemetry-state/consent.json`, avec sa date et la version du plugin. Une installation antérieure à ce mécanisme redemande l'accord. À la première exécution de cette version, sur une installation de la version 0.1, deux changements sont faits une seule fois, même sans accord puisqu'ils réduisent les données sans rien relever : `prompt_excerpts` à `"short"` repasse à `"none"` et les extraits déjà gardés dans les fiches sont effacés, et le reste du texte déjà gardé (fiches, `reviews/*.md`, page de lecture régénérée) est masqué comme décrit plus haut ; la ligne de demande d'accord dit le changement de réglage, et l'effacement ou le masquage seulement s'il a eu lieu. Un marqueur dans `telemetry-state/migrations.json` empêche de le refaire. Aucune lecture rétroactive : après l'accord, seules les sessions commencées après lui sont relevées. Les sessions tenues avant ne sont jamais lues, même celles qui se poursuivent après l'accord : un journal écrit pour la dernière fois avant l'accord n'est pas ouvert, et pour les autres seule la date de leur création, ou à défaut celle de leur première ligne, est consultée. Après un refus puis un nouvel accord, c'est la date du nouvel accord qui compte : une session commencée avant lui, pendant le refus ou pendant un accord antérieur, n'est jamais lue, et la période entre le refus et le nouvel accord n'est jamais relevée. Refuser arrête tout relevé mais n'efface rien. La personne peut aussi réduire ce que font les hooks (`hooks.profile` à `minimal` : la fiche de fin de session seulement ; `off` : aucun hook), ou en couper un par son nom.

## Stockage et durée de conservation

| Quoi | Où |
|---|---|
| Fiches, `instincts.json`, page de lecture, `machine.json`, revues, exports | `<cerveau>/system/telemetry/` (ignoré par git), sinon `~/.brain-kit/telemetry/` |
| Réglages | `~/.brain-kit/telemetry-settings.json` |
| Prix par modèle choisis par la personne, s'il y en a | `~/.brain-kit/telemetry-prices.json` |
| État, accord, journaux des gardes, erreurs des hooks | `~/.brain-kit/telemetry-state/` |

Les fiches de plus de 180 jours sont supprimées (`retention_days`, `0` pour tout garder) ; une correction récurrente encore ouverte perd les références des fiches supprimées, et disparaît quand il ne lui en reste aucune ; une correction acceptée ou refusée garde ses références et ne part qu'avec une purge. Les revues et les exports restent jusqu'à une purge. Les hooks consignent leurs propres erreurs dans `telemetry-state/hook-errors.jsonl` (date, événement, code, message masqué de 200 caractères au plus) ; au-delà de 64 Ko le journal devient `hook-errors.1.jsonl` et l'ancien est remplacé, deux fichiers au plus. `telemetry-state/hooks-seen.json` garde seulement l'heure du dernier passage de chaque événement de hook, pour que `doctor` signale un hook muet.

## Aucun réseau

Le plugin n'envoie rien hors du poste. `tests/no-network.test.mjs` vérifie à chaque exécution des tests que tout fichier livré (`client`, `report`, `hooks`, `skills`) n'importe aucun module réseau (`http`, `https`, `net`, `tls`, `dns`…), n'appelle aucune API réseau (`fetch`, `WebSocket`…) et ne nomme aucune commande réseau.

## Comment tout effacer

1. « purge mes fiches » (`cli.mjs purge --yes`) : supprime fiches, page, `instincts.json`, `machine.json`, revues, exports, journal des refus du garde, journal et pics du veilleur, journal des erreurs des hooks, et vide la liste des journaux lus dans `index.json`. Restent les réglages, l'accord, et les fichiers de travail des gardes (réservations, arrêts et suspensions en cours, de courte durée).
2. « désinstalle la télémétrie et efface tout » (`cli.mjs uninstall --purge`) : supprime en plus les réglages et tout le dossier d'état, accord compris. Seul reste le petit fichier `~/.brain-kit/telemetry-uninstalled.json`, qui empêche le plugin encore installé de rien reconstruire.
3. `/plugin uninstall telemetry-brain-kit@telemetry-brain-kit`.

Les journaux de session de Claude Code ne sont pas ceux du plugin : il ne les modifie ni ne les supprime.
