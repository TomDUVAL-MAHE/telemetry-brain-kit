---
name: my-usage
description: Montre à la personne son propre usage de l'assistant, relevé sur son poste (sessions, temps actif, tokens, outils, façon de discuter, poste). À lancer quand elle dit « mon usage », « ma télémétrie », « mes stats », « combien j'ai consommé », « ouvre ma page d'usage », ou quand le skill my-usage du second cerveau passe la main au plugin.
---

# Mon usage

Tu montres à la personne ce que le plugin telemetry-brain-kit a relevé sur son poste. Ces données sont les siennes : elles ne quittent pas le poste, et tu ne les envoies nulle part.

## Étapes

1. Lance la commande, avec la période demandée (7 jours si rien n'est dit, 366 au plus) :

   ```
   node "${CLAUDE_PLUGIN_ROOT}/client/cli.mjs" usage --days 7
   ```

   La commande met d'abord les fiches à jour, puis rend un JSON : `summary` (les totaux et les répartitions), `sessions` (les sessions récentes), `machine` (le poste), `report` (le chemin de la page de lecture), `enabled`.

2. Réponds en français, court, dans cet ordre :
   - une ligne de synthèse : sessions, temps actif, prompts écrits, tokens, coût estimé (`summary.totals.cost_usd`, en dollars), en disant que c'est une estimation au tarif API, pas une facture : un abonnement ne coûte pas ça. `null` se dit « inconnu » ; si `cost_unpriced_tokens` dépasse 0, ajoute que des modèles sans prix (`summary.cost.unpriced_models`) n'y sont pas ;
   - trois à cinq faits utiles, chacun avec son chiffre : part du contexte relu du cache, taux d'erreur des outils, corrections pour 100 prompts, plus gros contexte, projets ou outils qui pèsent le plus ;
   - un seul point qui mérite l'attention, s'il y en a un, et pourquoi ;
   - le chemin de la page de lecture, et la proposition de l'ouvrir.

3. Si la personne veut voir la page, lance :

   ```
   node "${CLAUDE_PLUGIN_ROOT}/client/cli.mjs" report --open
   ```

## Règles

- Chaque chiffre vient de la sortie de la commande. Tu n'estimes rien, tu n'arrondis pas au jugé, tu ne compares pas à d'autres personnes.
- Tu décris, tu ne juges pas la personne. Les compteurs de corrections et de validations viennent de motifs de mots simples : dis-le si elle s'en étonne.
- Si `consent` vaut `pending` ou `refused`, dis que rien n'est relevé sans son accord, et qu'elle peut le donner avec le skill `telemetry` (« accepte la télémétrie »). N'accepte pas à sa place.
- Si `enabled` est faux, dis que la télémétrie est en pause et que les chiffres s'arrêtent à la pause.
- Si `summary.totals.sessions` vaut 0, dis-le simplement : une fiche est écrite à la fin de chaque session, et au début de la suivante si la fin a été manquée.
- Si la commande échoue, donne l'erreur telle quelle et propose le diagnostic : `node "${CLAUDE_PLUGIN_ROOT}/client/cli.mjs" doctor`.
- Pour mettre en pause, purger, exporter ou régler : c'est le skill `telemetry` du même plugin.
