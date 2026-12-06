# Lancer la revue de la semaine toute seule

Le plugin ne dépend d'aucune tâche planifiée : passé une semaine sans revue, le début de session suivant propose de la lancer, et vous pouvez toujours dire « revue de la semaine ».

Si vous préférez qu'elle se lance à heure fixe, l'application de bureau sait planifier une tâche locale.

## Dans l'application de bureau

1. Ouvrez les tâches planifiées de l'application.
2. Créez une tâche locale, avec la fréquence « chaque semaine », le jour et l'heure qui vous conviennent (le vendredi en fin de journée, par exemple).
3. Donnez-lui le dossier de votre second cerveau comme dossier de travail, s'il y en a un.
4. Comme consigne, écrivez :

   ```
   /telemetry-brain-kit:weekly-review
   ```

La tâche tourne seulement si l'application est ouverte et le poste allumé. Si l'heure est manquée, l'application rattrape la tâche à sa prochaine ouverture, dans la limite de sept jours.

La revue propose, elle n'applique rien : vous retrouvez ses propositions dans la session créée par la tâche, et vous répondez quand vous voulez.

## Dans un terminal

Il n'y a rien à installer. Ouvrez une session et lancez :

```
/telemetry-brain-kit:weekly-review
```

## Couper le rappel

« Télémétrie, coupe le rappel de la revue », ou dans les réglages : `weekly_review.reminder` à `false`. Pour changer le rythme : `weekly_review.every_days`.
