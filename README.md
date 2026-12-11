# telemetry-brain-kit

Un plugin Claude Code de télémétrie **locale et personnelle**. Il relève votre usage de l'assistant sur votre poste, vous le montre, et vous propose chaque semaine des améliorations. Il porte aussi deux gardes qui évitent à l'assistant de saturer la mémoire de la machine.

**Rien ne sort du poste.** Pas de serveur, pas de compte, pas d'envoi. Le code n'importe aucun module réseau, et un test le vérifie à chaque modification.

Ce plugin accompagne le second cerveau [brain-kit](https://github.com/TomDUVAL-MAHE/brain-kit), mais il fonctionne aussi seul.

## Installer

Il faut Node 20 ou plus sur le poste (`node --version`).

Dans une session Claude Code :

```
/plugin marketplace add TomDUVAL-MAHE/telemetry-brain-kit
/plugin install telemetry-brain-kit@telemetry-brain-kit
```

Ou dans un terminal :

```
claude plugin marketplace add TomDUVAL-MAHE/telemetry-brain-kit
claude plugin install telemetry-brain-kit@telemetry-brain-kit
```

Rien n'est relevé tant que vous n'avez pas donné votre accord. Au début de chaque nouvelle session, une ligne vous le demande : elle dit ce que le plugin écrirait et où. Répondez à l'assistant « accepte la télémétrie » ou « refuse la télémétrie ». Dans un terminal, ou depuis l'installeur de brain-kit qui recueille déjà cet accord :

```
node <dossier du plugin>/client/cli.mjs consent --yes    # accepter
node <dossier du plugin>/client/cli.mjs consent --no     # refuser
node <dossier du plugin>/client/cli.mjs consent --status # voir l'état (--json pour un script)
```

L'accord est gardé avec sa date et la version du plugin. Une installation plus ancienne, qui relevait sans avoir demandé, redemande l'accord et ne relève plus rien d'ici là. À sa première exécution, cette version fait aussi deux changements, une seule fois et même sans accord, parce qu'ils ne font que réduire ce qui est gardé : des extraits courts réglés par la version 0.1 repassent à aucun extrait et ceux déjà écrits dans les fiches sont effacés (la ligne qui demande l'accord le dit), et le texte encore gardé dans les fiches, les revues de la semaine et la page de lecture est masqué.

Le relevé commence à l'accord : seules les sessions commencées après lui ont une fiche. Les sessions tenues avant ne sont jamais lues, pas même celle où vous avez répondu.

## Ce qui est relevé

Une fiche par session, calculée sans aucun appel à un modèle, à partir des journaux que Claude Code écrit déjà sur votre disque.

| Famille | Ce que la fiche contient |
|---|---|
| Temps | Début, fin, temps actif, attente, session laissée ouverte |
| Échanges | Nombre de prompts écrits, de réponses, d'interruptions, longueur des prompts |
| Façon de discuter | Corrections (avec leur heure et leur genre de formulation), reformulations, validations, premier prompt avec ou sans critère de vérification. En texte, seulement si vous le demandez : le début du premier prompt de chaque session, et le début des prompts de correction ou de reformulation |
| Outils | Appels et erreurs par outil, par connecteur MCP, refus de permission, skills lancés, sous-agents |
| Consommation | Tokens par modèle, part relue depuis le cache, taille du contexte, compactions. Le coût en dollars est calculé à la lecture, voir plus bas |
| Second cerveau | Lectures et écritures dans le cerveau, captures, fin de journée faite ou non |
| Projet | Dossier de travail (son chemin, avec votre dossier personnel remplacé par `~`), branche git |
| Poste | Système, versions des outils, configurations d'IA présentes (leurs noms seulement), mémoire |

**Jamais relevé** : vos documents, votre navigateur, vos messageries, le contenu des fichiers que l'assistant lit, le texte complet de vos prompts, votre nom d'utilisateur.

Par défaut, aucun texte de prompt n'est gardé. Pour garder des extraits courts : « télémétrie, garde des extraits courts de mes prompts » (réglage `prompt_excerpts` à `"short"`). Ils servent à la revue de la semaine, pour citer les corrections qui ont coûté le plus de tours et repérer une demande qui revient. Ces extraits font 80 caractères pour le premier prompt d'une session, 120 pour une correction ou une reformulation, dix par session au plus. Avant d'être écrits, ils sont masqués : clés d'API, jetons, mots de passe deviennent `[secret]`, y compris dans une phrase comme « le mot de passe est … » ou « mdp : … » (après « code », « clé » ou « jeton », seulement une valeur qui ressemble à un secret), les adresses mail `[email]`, votre dossier personnel `~`. Pour revenir à aucun extrait : « télémétrie, ne garde aucun extrait de prompt ». Ce réglage efface aussi ceux qui sont déjà écrits dans les fiches et dans la page.

## Où ça reste

| Quoi | Où |
|---|---|
| Les fiches, les corrections récurrentes et la page de lecture | `<votre cerveau>/system/telemetry/` si un second cerveau est installé, sinon `~/.brain-kit/telemetry/` |
| Les réglages, lisibles et modifiables à la main | `~/.brain-kit/telemetry-settings.json` |
| Vos prix, si vous corrigez ceux livrés avec le plugin | `~/.brain-kit/telemetry-prices.json` |
| L'état interne (index, journaux des gardes, votre accord) | `~/.brain-kit/telemetry-state/` |

Dans un second cerveau, le dossier `system/telemetry/` est ignoré par git : les fiches ne partent pas avec vos notes.

Pour un délégué à la protection des données ou un responsable informatique, tout cela tient sur une page : [docs/data-sheet.md](docs/data-sheet.md).

## Lire

- **La page de lecture** : `index.html` dans le dossier des fiches. Un seul fichier, sans ressource distante, régénéré à chaque fin de session. Dites « ouvre ma page d'usage ».
- **Dans la conversation** : « mon usage », ou `/telemetry-brain-kit:my-usage`.

### Le coût estimé

La page, « mon usage », la revue et l'export donnent un coût en dollars : par session, par jour, par projet et par modèle. **C'est une estimation au tarif public de l'API Anthropic, pas une facture** : avec un abonnement, vous ne payez pas ça. Les prix par million de tokens (entrée, sortie, lecture et écriture du cache) sont dans `client/prices.json`, avec la date de leur relevé (11 décembre 2026). Un modèle sans prix connu donne un coût « inconnu », jamais zéro ; un total qui en contient le signale (« + inconnu »). Pour corriger ou ajouter un prix, copiez ce fichier dans `~/.brain-kit/telemetry-prices.json` et modifiez la copie : elle passe avant les prix livrés, modèle par modèle.

## La revue de la semaine

« Revue de la semaine », ou `/telemetry-brain-kit:weekly-review`. L'assistant lit les fiches des sept derniers jours et propose, sans rien appliquer :

- une règle à écrire, quand la même correction revient (voir plus bas) ;
- un skill à créer, quand la même demande revient ;
- un skill jamais lancé à retirer ;
- une commande à brider, quand elle échoue ou qu'elle est refusée souvent ;
- un contexte à alléger.

### Les corrections récurrentes

À chaque fin de session, le plugin range les corrections que vous faites à l'assistant (« je t'ai déjà dit… », « ce n'est pas ce que j'ai demandé », « ça ne marche toujours pas »…) par genre de formulation, dans `instincts.json`, à côté des fiches. Sans aucun modèle : des motifs de mots seulement. Une correction vue au moins trois fois dans au moins deux sessions est **proposée** à la revue de la semaine ; elle est **globale** dès qu'elle revient dans deux dépôts git distincts (des dossiers hors git ne comptent pas). Après un refus, ce genre de correction n'est plus proposé pendant 30 jours, puis seulement s'il revient deux fois plus souvent (six fois dans quatre sessions). Une règle acceptée et un refus restent jusqu'à une purge, même quand les fiches d'origine sont parties.

Par défaut, ce fichier ne garde aucun texte : seulement où et quand chaque correction a eu lieu (session, horodatage, projet). Pendant la revue, l'assistant ouvre le journal de session à ces endroits, dans votre session, pour comprendre la correction, et vous propose une règle. Elle n'est enregistrée qu'après votre accord explicite, masquée comme tout texte gardé. Le plugin ne l'écrit nulle part ailleurs : le skill `learn` de votre second cerveau peut ensuite la ranger. Le format du fichier : [docs/instincts-schema.md](docs/instincts-schema.md).

```
node <dossier du plugin>/client/cli.mjs instincts                            # la liste (--json pour un script)
node <dossier du plugin>/client/cli.mjs instincts --accept <id> --rule "<règle>"
node <dossier du plugin>/client/cli.mjs instincts --reject <id>
```

Passé une semaine sans revue, le début de session suivant glisse une ligne qui propose de la lancer. Pour la planifier dans l'application : [docs/scheduled-review.md](docs/scheduled-review.md).

## Les gardes mémoire

Une session qui lance des tests sur tous les cœurs, plus un build, peut geler un poste. Deux gardes l'évitent.

- **Le garde des commandes lourdes**, actif sur Windows, Mac et Linux. Avant chaque commande de l'assistant, il refuse un lancement de `jest` ou `vitest` sans plafond de workers, en donnant la commande corrigée, et il refuse une deuxième commande lourde (build, tests, installation) tant qu'une autre tourne dans une session.
- **Le veilleur de mémoire.** Quand la mémoire du poste est sous pression, il met en pause les commandes des sessions qui dépassent leur budget, les relance quand la mémoire revient, et arrête une commande restée trop longtemps en pause pour rendre la main à la session. Il ne touche jamais à Claude Code lui-même, ni aux serveurs MCP.

Le veilleur arrête des processus : il n'est actif par défaut que là où il a été essayé pour de vrai.

| Système | Garde des commandes lourdes | Veilleur de mémoire |
|---|---|---|
| macOS | Actif | Actif |
| Linux | Actif | Inactif par défaut |
| Windows | Actif | Inactif par défaut. Windows ne sait pas mettre un processus en pause : le veilleur y arrête directement la commande après le délai. |

Pour l'activer ailleurs, en connaissance de cause : « télémétrie, active le veilleur de mémoire » (réglage `memory_watcher.enabled`).

## Garder la main

Dites « télémétrie » à l'assistant, ou utilisez `/telemetry-brain-kit:telemetry`.

| Vous voulez | Dites |
|---|---|
| Savoir où vous en êtes | « télémétrie, où j'en suis » |
| Donner ou retirer votre accord | « accepte la télémétrie », « refuse la télémétrie » |
| Mettre en pause, reprendre | « mets la télémétrie en pause », « reprends la télémétrie » |
| Effacer vos fiches | « purge mes fiches » |
| Exporter un résumé à montrer | « exporte mon usage » : un résumé agrégé, sans texte de prompt, sans chemin, sans nom de projet, de connecteur ni de skill |
| Régler | « télémétrie, garde les fiches 90 jours », « ne relève que ce dossier » |
| Choisir ce que font les hooks | « télémétrie, ne garde que la fiche de fin de session », « coupe le garde des commandes lourdes » (voir plus bas) |
| Vérifier l'installation | « télémétrie, diagnostic » : signale aussi les erreurs récentes des hooks et un hook resté muet depuis 3 jours |

Refuser l'accord n'efface rien : le relevé s'arrête, les fiches déjà écrites restent, et la purge reste le moyen de les effacer. Comme pendant une pause, ce qui se passe entre un refus et un nouvel accord n'est jamais relevé.

Pendant une pause, rien n'est relevé et les deux gardes mémoire sont arrêtés. Ce qui se passe pendant une pause n'est jamais relevé, même après la reprise, et même dans une session commencée avant la pause ou poursuivie après. Une purge vaut pour tout ce qui la précède : une session qui continue après la purge ne garde que la suite.

Si le fichier de réglages devient illisible après une modification à la main, le plugin ne le remplace pas : il reste en pause et ne garde aucun nouveau texte de prompt, jusqu'à ce que le fichier soit réparé ou supprimé. Une pause posée à la main dans ce fichier (`"enabled": false`) compte comme une pause demandée à l'assistant.

### Les hooks

Chaque hook du plugin porte un nom stable, utilisable dans le fichier de réglages et en ligne de commande.

| Nom | Ce qu'il fait |
|---|---|
| `session-start` | Au début d'une session : rattrapage des fiches et rappel de la revue de la semaine |
| `session-end` | À la fin d'une session : sa fiche |
| `heavy-guard` | Avant une commande : le garde des commandes lourdes |
| `memory-watcher` | Lance le veilleur de mémoire et relaie ses avis ; coupé, le veilleur s'arrête |

Un profil choisit l'ensemble : `standard` (tous, par défaut), `minimal` (la fiche de fin de session seulement, ni garde ni veilleur), `off` (aucun hook n'agit). `hooks.disabled` coupe en plus un hook nommé. L'accord et la pause passent avant : sans accord ou en pause, aucun hook n'agit, quel que soit le profil, et la ligne qui demande l'accord s'affiche même avec `off`. Les commandes du plugin (« mon usage », la page) lisent toujours les sessions, quel que soit le profil.

```
node <dossier du plugin>/client/cli.mjs hooks                       # voir le profil et les hooks coupés
node <dossier du plugin>/client/cli.mjs hooks --profile minimal     # off, minimal ou standard
node <dossier du plugin>/client/cli.mjs hooks --disable heavy-guard # couper un hook
node <dossier du plugin>/client/cli.mjs hooks --enable heavy-guard  # le rétablir (--json pour un script)
```

### Les réglages

| Réglage | Défaut | Effet |
|---|---|---|
| `enabled` | `true` | `false` met tout en pause |
| `prompt_excerpts` | `"none"` | `"short"` garde des extraits courts et masqués des prompts ; toute autre valeur vaut `"none"` |
| `retention_days` | `180` | Les fiches plus anciennes sont supprimées. `0` garde tout |
| `include_paths` | `[]` | Si la liste n'est pas vide, seules les sessions de ces dossiers ont une fiche. Vaut pour les sessions à venir : une purge efface les fiches déjà écrites |
| `exclude_paths` | `[]` | Les sessions de ces dossiers n'ont jamais de fiche. Même remarque |
| `weekly_review.reminder` | `true` | Le rappel de la revue au début d'une session |
| `hooks.profile` | `"standard"` | `"minimal"` : la fiche de fin de session seulement ; `"off"` : aucun hook n'agit |
| `hooks.disabled` | `[]` | Hooks coupés par leur nom : `session-start`, `session-end`, `heavy-guard`, `memory-watcher` |
| `heavy_guard.enabled` | `true` | Le garde des commandes lourdes |
| `heavy_guard.max_workers` | `2` | Plafond de workers pour `jest` et `vitest` |
| `heavy_guard.max_heavy` | `1` | Nombre de commandes lourdes en même temps. `0` retire cette limite |
| `memory_watcher.enabled` | `"auto"` | `true`, `false`, ou `"auto"` : actif seulement sur un système éprouvé |
| `memory_watcher.budget_gb` | `5` | Budget mémoire d'une session |
| `memory_watcher.stop_after_min` | `5` | Durée de pause cumulée avant l'arrêt d'une commande. `0` : jamais d'arrêt |

### Désinstaller

Dans cet ordre :

1. « désinstalle la télémétrie » : le plugin cesse de se signaler au second cerveau, qui reprend son propre relevé à la demande. Vos fiches restent, sauf si vous demandez de tout effacer : votre accord est alors effacé aussi, et sera redemandé.
2. `/plugin uninstall telemetry-brain-kit@telemetry-brain-kit`

Entre les deux étapes, le plugin est encore installé mais ne relève plus rien : un petit fichier, `~/.brain-kit/telemetry-uninstalled.json`, le lui interdit. Si vous redemandez « mon usage » ou « télémétrie », le relevé reprend.

## Ce qui est prouvé, système par système

| | macOS | Linux | Windows |
|---|---|---|---|
| Tests automatiques, à chaque modification | Oui | Oui | Oui |
| Installation du plugin dans une configuration vierge | Oui | Oui | Oui |
| Vraies sessions : hooks, fiche, rattrapage, garde, skills, page | Oui | Non | Non |
| Veilleur de mémoire sur une vraie session | Oui, sur une session d'essai, pression et budget forcés | Non : seulement sur des processus de substitution, dans un conteneur | Non |

Pas encore essayé nulle part : le plugin installé dans l'application de bureau elle-même (seul le programme qu'elle embarque a été essayé, piloté de la même façon), et un terminal interactif. Dans les deux cas, une session dont la fin n'est pas vue reçoit sa fiche au démarrage de la suivante.

L'essai sur un vrai poste Windows suit la liste [docs/windows-checklist.md](docs/windows-checklist.md).

## Pour les développeurs

- [docs/architecture.md](docs/architecture.md) : how the pieces fit, and how to plug another tool's logs in.
- [docs/card-schema.md](docs/card-schema.md) : the session card, field by field.
- [docs/data-sheet.md](docs/data-sheet.md) : what is collected, kept and erased, for a data protection officer (in French).
- [docs/memory-guards.md](docs/memory-guards.md) : the heavy-command guard and the memory watcher.
- Tests : `npm test` (Node 20 ou plus, aucune dépendance).

## Remerciement

L'idée de départ, deux hooks et une fiche par session calculée sans modèle, vient d'un capteur écrit par un collègue pour un autre environnement, repris ici avec son accord et réécrit pour que rien ne quitte le poste. Merci à lui.

## Usage en entreprise

Le plugin est libre pour un usage personnel et non commercial. Dans une entreprise, il demande une licence commerciale, accordée par l'auteur quand il accompagne l'entreprise dans une mission. [COMMERCIAL.md](COMMERCIAL.md) dit ce qui est permis, ce qui ne l'est pas et comment le contacter.

## Licence

[PolyForm Noncommercial 1.0.0](LICENSE). Copyright (c) 2026 Tom Duval-Mahé.

Required Notice: Copyright 2026 Tom Duval-Mahé (https://github.com/TomDUVAL-MAHE/telemetry-brain-kit)

L'usage est gratuit pour un usage non commercial. **L'usage par une entreprise demande une licence commerciale, accordée par écrit par l'auteur : voir [COMMERCIAL.md](COMMERCIAL.md).**
