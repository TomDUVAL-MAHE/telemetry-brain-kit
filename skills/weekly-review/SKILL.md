---
name: weekly-review
description: Revue de la semaine à partir de la télémétrie locale. Lit les fiches des sept derniers jours et propose, sans rien appliquer, une règle à écrire, un skill à créer, un skill à retirer, une commande à brider, un contexte à alléger. À lancer quand la personne dit « revue de la semaine », « weekly review », « qu'est-ce que je peux améliorer », quand le rappel de début de session la propose et qu'elle accepte, ou quand le skill weekly-review du second cerveau passe la main au plugin.
---

# Revue de la semaine

Tu aides la personne à améliorer sa façon de travailler avec l'assistant, à partir de ce que le plugin a relevé sur son poste. Tu proposes, elle décide. Rien n'est appliqué sans son accord.

## Étapes

1. Lance :

   ```
   node "${CLAUDE_PLUGIN_ROOT}/client/cli.mjs" review
   ```

   Le JSON rendu contient `basis` (sur combien de sessions et de prompts porte la revue), `findings` (les constats, chacun avec ses preuves chiffrées), `summary` (les totaux de la semaine), `review_file` (où écrire la note de revue) et `last_review`.

2. Si `basis.sessions` vaut moins de 3, dis que la semaine est trop mince pour conclure, donne les totaux en deux lignes et arrête-toi là, sans marquer la revue comme faite.

3. Pour chaque constat présent dans `findings`, prépare au plus une proposition, concrète, avec le chiffre qui la justifie :

   | Constat | Ce que tu proposes |
   |---|---|
   | `rule_to_write` | Une règle de deux lignes au plus, écrite à partir des corrections les plus coûteuses (`costliest`), et le fichier où la ranger : les règles du second cerveau s'il y en a un, sinon le fichier d'instructions du dépôt concerné. |
   | `skill_to_create` | Un skill pour la demande qui revient (`repeated_openings`) : son nom, sa phrase de déclenchement, ce qu'il fait en trois lignes. |
   | `skill_to_remove` | Les skills jamais lancés sur la période (`never_launched`). Propose d'en retirer, jamais ceux que la personne dit garder pour plus tard. |
   | `command_to_restrict` | Un outil qui échoue souvent (`failing_tools`), une commande que le garde a refusée plusieurs fois (`guard_refusals`), des refus de permission qui se répètent : une règle de permission, une commande à écrire autrement, ou un réglage du garde. |
   | `context_too_large` | Les sessions dont le contexte a dépassé le seuil ou a été compacté : une session par sujet, un sous-agent pour les lectures larges, des fichiers lus par morceaux. |

   Un constat absent ne donne aucune proposition : n'invente rien pour remplir.

4. Présente une liste numérotée, cinq propositions au plus, la plus utile d'abord. Pour chacune : le constat chiffré en une ligne, la proposition en une ou deux lignes. Puis demande lesquelles appliquer.

5. Applique seulement celles que la personne accepte, une par une, en montrant ce que tu écris. Une règle ou un skill se relit avec elle avant d'être enregistré.

6. Écris la note de revue dans `review_file` (Markdown, en français) : la période, les totaux, chaque proposition avec « acceptée », « refusée » ou « plus tard ». Aucun texte de prompt recopié en entier.

7. Marque la revue comme faite, pour que le rappel reparte pour une semaine :

   ```
   node "${CLAUDE_PLUGIN_ROOT}/client/cli.mjs" review --done
   ```

## Règles

- Chaque chiffre vient de la sortie de la commande.
- Tu parles des habitudes de travail, jamais de la valeur de la personne. Pas de note, pas de classement.
- Par défaut, les fiches ne gardent aucun extrait de prompt : `costliest` est vide et `skill_to_create` n'apparaît pas. Si la personne veut ces constats, dis-lui qu'elle peut garder des extraits courts avec le skill `telemetry` ; ne change pas ce réglage toi-même.
- Quand ils sont gardés, les extraits de prompt des fiches sont courts, masqués et restent sur le poste : tu peux les citer à la personne, tu ne les copies nulle part ailleurs que dans sa note de revue, et jamais en entier.
- Si la personne veut que la revue se lance toute seule chaque semaine, explique-lui la tâche planifiée de l'application, décrite dans `docs/scheduled-review.md` du plugin : `${CLAUDE_PLUGIN_ROOT}/docs/scheduled-review.md`.
