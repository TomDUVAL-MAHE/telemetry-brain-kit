---
name: weekly-review
description: Revue de la semaine à partir de la télémétrie locale. Lit les fiches des sept derniers jours et les corrections récurrentes, et propose, sans rien appliquer, une règle à écrire, un skill à créer, un skill à retirer, une commande à brider, un contexte à alléger. À lancer quand la personne dit « revue de la semaine », « weekly review », « qu'est-ce que je peux améliorer », quand le rappel de début de session la propose et qu'elle accepte, ou quand le skill weekly-review du second cerveau passe la main au plugin.
---

# Revue de la semaine

Tu aides la personne à améliorer sa façon de travailler avec l'assistant, à partir de ce que le plugin a relevé sur son poste. Tu proposes, elle décide. Rien n'est appliqué sans son accord.

## Étapes

1. Lance :

   ```
   node "${CLAUDE_PLUGIN_ROOT}/client/cli.mjs" review
   ```

   Le JSON rendu contient `basis` (sur combien de sessions et de prompts porte la revue), `findings` (les constats, chacun avec ses preuves chiffrées), `summary` (les totaux de la semaine), `review_file` (où écrire la note de revue) et `last_review`.

   Puis lance :

   ```
   node "${CLAUDE_PLUGIN_ROOT}/client/cli.mjs" instincts --json
   ```

   Le JSON rendu contient `instincts` : les corrections qui reviennent d'une session à l'autre (schéma dans `${CLAUDE_PLUGIN_ROOT}/docs/instincts-schema.md`). Seules celles au statut `proposed` comptent pour la revue.

2. Si `basis.sessions` vaut moins de 3, dis que la semaine est trop mince pour conclure, donne les totaux en deux lignes et arrête-toi là, sans marquer la revue comme faite.

3. Pour chaque constat présent dans `findings`, prépare au plus une proposition, concrète, avec le chiffre qui la justifie :

   | Constat | Ce que tu proposes |
   |---|---|
   | `rule_to_write` | Pas de proposition séparée : les règles passent par les corrections récurrentes, à l'étape 4. `costliest` aide seulement à les comprendre. |
   | `skill_to_create` | Un skill pour la demande qui revient (`repeated_openings`) : son nom, sa phrase de déclenchement, ce qu'il fait en trois lignes. |
   | `skill_to_remove` | Les skills jamais lancés sur la période (`never_launched`). Propose d'en retirer, jamais ceux que la personne dit garder pour plus tard. |
   | `command_to_restrict` | Un outil qui échoue souvent (`failing_tools`), une commande que le garde a refusée plusieurs fois (`guard_refusals`), des refus de permission qui se répètent : une règle de permission, une commande à écrire autrement, ou un réglage du garde. |
   | `mcp_failing` | Les connecteurs MCP qui échouent souvent (au moins 10 appels, 3 erreurs et 20 % d'échecs sur la semaine) : vérifier sa connexion ou son jeton, le relancer, ou le couper s'il ne sert plus. |
   | `context_too_large` | Les sessions dont le contexte a dépassé le seuil ou a été compacté : une session par sujet, un sous-agent pour les lectures larges, des fichiers lus par morceaux. |

   Un constat absent ne donne aucune proposition : n'invente rien pour remplir.

4. Corrections récurrentes : pour chaque instinct `proposed`, trois au plus, la `confidence` la plus haute d'abord.

   1. Ouvre le journal de session à deux ou trois de ses `refs` pour comprendre ce que la personne corrigeait. `transcript` donne le chemin du journal (nul s'il n'existe plus : passe à la référence suivante) et `at` l'horodatage exact du prompt. Trouve la ligne avec `grep -n -F '"timestamp":"<at>"' "<transcript>" | cut -d: -f1`, puis lis seulement cette ligne et les quelques lignes d'avant (la réponse de l'assistant qui a été corrigée), par une lecture bornée, jamais le journal entier.
   2. Formule une règle de deux lignes au plus, générale, à l'impératif, qui aurait évité ces corrections. Elle ne recopie aucun prompt et ne contient ni secret, ni adresse, ni nom de client.
   3. Présente-la : le genre de correction (`family`), le nombre de fois et de sessions, la portée (`project` ou `global`, avec le projet), puis la règle. Demande : l'accepter telle quelle, la reformuler, la refuser, ou y revenir plus tard.
   4. Seulement après un oui explicite de la personne sur le texte exact, enregistre-la :

      ```
      node "${CLAUDE_PLUGIN_ROOT}/client/cli.mjs" instincts --accept <id> --rule "<texte de la règle>"
      ```

      Passe le texte de façon que le shell n'y touche pas : entre apostrophes simples (une apostrophe du texte s'écrit `'\''`), jamais entre guillemets doubles s'il contient un accent grave ou un `$`.

      Si elle dit que ça ne vaut pas une règle : `instincts --reject <id>` ; ce genre de correction ne lui sera plus proposé pendant 30 jours, puis seulement s'il revient deux fois plus souvent. « Plus tard » : rien.
   5. N'écris la règle nulle part ailleurs, ni dans le second cerveau ni dans un fichier d'instructions : dis à la personne que le skill `learn` de son second cerveau (brain-kit) peut ensuite la ranger.

5. Présente une liste numérotée des autres propositions, cinq au plus, la plus utile d'abord. Pour chacune : le constat chiffré en une ligne, la proposition en une ou deux lignes. Puis demande lesquelles appliquer.

6. Applique seulement celles que la personne accepte, une par une, en montrant ce que tu écris. Un skill se relit avec elle avant d'être enregistré.

7. Écris la note de revue dans `review_file` (Markdown, en français) : la période, les totaux, une ligne de coût estimé (`summary.totals.cost_usd` en dollars, « inconnu » s'il est nul, « + inconnu » si `cost_unpriced_tokens` dépasse 0, suivi de « estimation au tarif API, pas une facture »), chaque proposition et chaque règle avec « acceptée », « refusée » ou « plus tard ». Aucun texte de prompt recopié, ni ce que tu as lu dans les journaux.

8. Marque la revue comme faite, pour que le rappel reparte pour une semaine :

   ```
   node "${CLAUDE_PLUGIN_ROOT}/client/cli.mjs" review --done
   ```

## Règles

- Chaque chiffre vient de la sortie de la commande.
- Tu parles des habitudes de travail, jamais de la valeur de la personne. Pas de note, pas de classement.
- Par défaut, les fiches ne gardent aucun extrait de prompt : `costliest` est vide et `skill_to_create` n'apparaît pas. Les corrections récurrentes existent quand même : elles ne portent que des références, et c'est toi qui lis le journal, dans cette session, à la demande de la personne. Ce que tu y lis ne va dans aucun fichier. Si la personne veut ces constats, dis-lui qu'elle peut garder des extraits courts avec le skill `telemetry` ; ne change pas ce réglage toi-même.
- Quand ils sont gardés, les extraits de prompt des fiches sont courts, masqués et restent sur le poste : tu peux les citer à la personne, tu ne les copies nulle part ailleurs que dans sa note de revue, et jamais en entier.
- Si la personne veut que la revue se lance toute seule chaque semaine, explique-lui la tâche planifiée de l'application, décrite dans `docs/scheduled-review.md` du plugin : `${CLAUDE_PLUGIN_ROOT}/docs/scheduled-review.md`.
