# Essai sur un vrai poste Windows

Sous Windows, seule la CI a tourné jusqu'ici : les tests passent sur `windows-latest` avec Node 20 et 22, et le plugin s'y installe dans une configuration jetable. Cette liste sert à faire l'essai sur un vrai poste. Chaque étape dit quoi lancer et quoi voir. Notez ce qui diffère.

Les commandes se tapent dans PowerShell, sauf mention contraire.

## 1. Le poste

| Lancer | On doit voir |
|---|---|
| `node --version` | `v20` ou plus |
| `claude --version` | un numéro de version |
| `git --version` | un numéro de version (Git for Windows). S'il manque, notez-le : les hooks passent alors par PowerShell |
| `echo $env:USERPROFILE` | le dossier personnel. Notez s'il contient un espace ou un accent |

## 2. Les tests, sur ce poste

```
git clone https://github.com/TomDUVAL-MAHE/telemetry-brain-kit.git
cd telemetry-brain-kit
npm test
```

On doit voir `# fail 0` à la fin. Si un test échoue, copiez son nom et le message.

Puis, depuis ce même dossier :

```
node client\cli.mjs doctor
```

On doit voir une ligne `OK` par contrôle : `node`, `dossiers`, `contrat`, `journaux de session`, `fiches`, `page de lecture`, `liste des processus`, `veilleur de mémoire`. Une ligne `À VOIR` sur `journaux de session` est normale si Claude Code n'a encore jamais tourné sur ce poste. Une ligne `À VOIR` sur `liste des processus` veut dire que le garde des commandes lourdes laissera tout passer : notez-la.

## 3. L'installation du plugin

Dans une session Claude Code :

```
/plugin marketplace add TomDUVAL-MAHE/telemetry-brain-kit
/plugin install telemetry-brain-kit@telemetry-brain-kit
```

| Lancer | On doit voir |
|---|---|
| `claude plugin list` | `telemetry-brain-kit@telemetry-brain-kit`, statut `enabled` |
| Dans la session : « mon usage » | une réponse en français avec des chiffres, et le chemin de la page de lecture |
| `type $env:USERPROFILE\.brain-kit\telemetry.json` | `"enabled": true` et un `cards_path` |

## 4. Les hooks de début et de fin de session

1. Fermez toutes les sessions. Ouvrez-en une nouvelle, écrivez un prompt court (« dis bonjour »), attendez la réponse, puis fermez la session normalement.
2. Regardez le dossier des fiches :

   ```
   dir $env:USERPROFILE\.brain-kit\telemetry\sessions
   ```

   (ou `<cerveau>\system\telemetry\sessions` si un second cerveau est installé).

| On doit voir | Ce que ça prouve |
|---|---|
| Un fichier `.json` daté de la fermeture, contenant `"recovered": false` | Le hook de fin de session a tiré |
| Le fichier n'apparaît qu'après l'ouverture de la session suivante, avec `"recovered": true` | Le hook de fin n'a pas tiré, mais le rattrapage au démarrage a fait le travail : notez-le, ce n'est pas bloquant |
| Aucune fenêtre noire ne clignote à l'ouverture ni à la fermeture d'une session | Les processus du plugin restent invisibles |

Faites l'essai deux fois : dans l'application de bureau, et dans un terminal avec `claude`.

## 5. La page de lecture

Dans la session : « ouvre ma page d'usage ».

On doit voir une page s'ouvrir dans le navigateur, en français, avec les chiffres de la session d'essai. Coupez le réseau et rechargez : la page s'affiche pareil.

## 6. Le garde des commandes lourdes

Dans un dossier vide, créez un `package.json` qui contient `{ "scripts": { "test": "jest" } }`. Ouvrez-y une session et demandez : « lance la commande npm test ».

On doit voir la commande refusée, avec un message qui commence par « Refusé : jest est lancé sans plafond de workers » et qui donne la commande corrigée `npm test -- --maxWorkers=2`.

Sans Git for Windows, l'assistant lance ses commandes par l'outil PowerShell : le garde doit refuser de la même façon. Notez lequel des deux outils a servi.

## 7. Le veilleur de mémoire

Il est inactif par défaut sous Windows, et il doit le rester tant que cet essai n'est pas fait.

| Lancer | On doit voir |
|---|---|
| Dans la session : « télémétrie, où j'en suis » | « Veilleur de mémoire : inactif » |
| `node client\cli.mjs watcher status` (depuis le clone) | `"wanted": false`, `"running": false` |

Pour l'essayer sans risque, à blanc (aucun processus n'est touché) :

```
node client\watcher\daemon.mjs status
node client\watcher\daemon.mjs once --dry-run
```

On doit voir la liste des sessions avec leur empreinte mémoire, et aucune action. Notez si des sessions ouvertes n'apparaissent pas : la reconnaissance des sessions de l'application de bureau n'a jamais été vérifiée sous Windows.

N'activez pas le veilleur pour de bon (`memory_watcher.enabled` à `true`) sans avoir lu [memory-guards.md](memory-guards.md) : sous Windows il ne met pas en pause, il arrête la commande.

## 8. Garder la main

| Dire dans la session | On doit voir |
|---|---|
| « mets la télémétrie en pause » | la confirmation, et `"enabled": false` dans `telemetry.json` |
| « reprends la télémétrie » | la confirmation, et `"enabled": true` |
| « exporte mon usage » | deux chemins de fichiers dans `exports\`, un `.json` et un `.md`, sans aucun texte de prompt |
| « désinstalle la télémétrie » | `telemetry.json` supprimé, puis la commande `/plugin uninstall` à lancer |

## Ce qu'il faut rapporter

- La version de Windows, de Node et de Claude Code, et si Git for Windows est présent.
- Le résultat de `npm test` et de `doctor`.
- Pour l'étape 4 : `recovered` vaut `false` ou `true`, dans l'application et dans le terminal.
- Tout message d'erreur, copié tel quel.
