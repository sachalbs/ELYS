# watch/ — veille tech auto-générée

Fichiers produits par la GitHub Action [`tech-watch`](../.github/workflows/tech-watch.yml),
2×/jour. L'Action tourne sur un runner GitHub (Internet complet), va chercher les
sources en direct et committe le résultat ici.

| Fichier | Contenu |
|---|---|
| `digest.json` | Données structurées : la une HN (top 30), dernières soumissions HN, GitHub Trending du jour |
| `digest.md` | Même chose, version lisible |

> Ces fichiers n'existent qu'après le **premier passage** de l'Action.

## Pourquoi ce détour ?

Les sessions Claude Code (web) tournent derrière une politique réseau qui
n'autorise que GitHub : Hacker News & la plupart des API sont injoignables
directement. Mais `raw.githubusercontent.com`, lui, est joignable. Depuis une
session restreinte, on relit donc la veille fraîche sans quitter GitHub :

```bash
curl -s https://raw.githubusercontent.com/sachalbs/ELYS/main/watch/digest.json
# ou : git pull, puis lire watch/digest.md
```

L'Action est le pont (runner = Internet ouvert) ; ce dossier en est la sortie.

## Activation

- `schedule` ne se déclenche **que depuis la branche par défaut** : il faut
  fusionner ce workflow dans `main` pour que le cron tourne.
- Une fois sur `main`, lancement manuel possible : onglet **Actions →
  tech-watch → Run workflow**.

## Étendre

Ajouter une source = une fonction `async` dans
[`scripts/tech-watch.mjs`](../scripts/tech-watch.mjs) (sur le modèle de
`hnFrontPage`), branchée dans `Promise.all` via `source(...)`. Une source en
panne n'interrompt pas le digest.
