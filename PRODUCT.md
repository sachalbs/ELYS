# ELYS

> Définition verrouillée — maj 2026-05-29. Source de vérité. Pas de scatter.

## La phrase

**L'API qui donne aux agents IA accès aux outils qui n'ont pas d'API.**

Le dev demande un outil → reçoit une **URL MCP hébergée par ELYS** → son agent **agit** dedans. Le dev ne configure rien ; son utilisateur se connecte une fois ; l'agent fait le reste.

## 3 piliers

1. **Pour qui** — les développeurs qui construisent des agents/apps IA.
2. **Quoi** — un **connecteur universel** plug-and-play, pas une bibliothèque à grinder ni de l'infra à scripter.
3. **Pourquoi c'est dur (= la valeur)** — outils sans API + auth par session + fiabilité + maintenance.

## Ce qu'on connecte

Tout ce qui **n'a pas d'API** : SaaS sans API publique, sites web, presse/paywall, intranets, ERP & outils **legacy**, CRM maison, portails gov/impôts. Si ça vit sur le web (rendu en DOM) et n'a pas d'API → c'est un connecteur ELYS.

## Le connecteur universel (le cœur)

Pas une bibli de connecteurs construits à la main (tapis roulant infini, économiquement impossible sur le long-tail). **Un seul moteur qui pilote n'importe quel site au runtime** — zéro sélecteur hardcodé, rien à casser quand l'UI change. Les hot paths populaires sont ensuite **compilés en chemins déterministes cachés** (rapides, reproductibles). Breadth du moteur + fiabilité du cache.

### Ce n'est PAS du computer-use

| | Computer-use (Operator, Anthropic) | **ELYS** |
|---|---|---|
| Voit | des **pixels** (screenshots) | le **DOM élagué** (texte) |
| Modèle | gros multimodal frontier | **petit SLM hébergé** |
| Cible | des **coordonnées** (drift) | des **IDs réels** (grammaire-garantis) |
| Coût / stabilité | cher, lent, instable | léger, rapide, déterministe |

Frontière assumée : les apps **canvas/WebGL** (Figma, Maps) ne sont pas lisibles en DOM → pas notre cible au début.

## Socle technique

**1. Décodage contraint par grammaire, par snapshot.** Grammaire GBNF = alternation fermée des IDs réellement présents → le sampler ne peut **physiquement pas** émettre un ID inexistant. Zéro cible fantôme (garanti, pas "rare"). *Caveat honnête : validité ≠ correction ; la fiabilité dépend du recall du pruner (`elys-core::prune`).*

**2. Provenance cryptographique.** Chaque action = triplet signé `{ before_hash, intent+action, after_hash, signature }`, rejouable. Le primitif manquant pour la prod **régulée** (finance/santé/legal). *Honnête : techniquement simple ; la valeur est d'en faire un standard de confiance.*

**3. Auth déléguée par session (le hic le plus dur).** Un outil sans API n'a **pas d'OAuth** → rien à OAuther. L'auth = login/mot de passe dans un flow isolé + capture/stockage sécurisé de la session + MFA + garder la session vivante. **Personne ne package ça** (Nango/Composio/Pipedream sont OAuth/API-only). C'est ici que va le plus d'énergie — et le plus de risque (sécurité + légal/CGU).

> **Promesse landing :** *« Un agent ELYS ne peut jamais cliquer ce qui n'existe pas — et chaque action est signée et rejouable. »* (Pas « impossible to fail ».)

## Positionnement vs le reste

- **Nango / Composio / Paragon / Merge** : plug-and-play **mais API/OAuth-only**. S'arrêtent où il n'y a pas d'API.
- **Zapier / Pipedream / Make** : catalogues API. No-API seulement via workarounds fragiles.
- **Browser-Use** : agent DOM universel (open-source) — proche, mais framework à opérer soi-même, sans auth-session managée, sans provenance, sans connecteur-produit.
- **Browserbase / Stagehand** : infra + framework (la pelle). ELYS peut tourner dessus.
- **Apify** : "website → API" — le plus proche commercialement (no-API → revenu réel), mais orienté scraping/data, pas action+auth+plug-and-play.

→ Le combo **plug-and-play + no-API + auth par session + provenance** : inoccupé aujourd'hui. Mais entouré d'acteurs financés à un pivot près.

## Modèle

Usage-based : par connecteur actif / par appel / par utilisateur final connecté. Free tier dev comme hameçon. Angle enterprise régulé (provenance) = les gros contrats.

## Risques #1

1. **Auth déléguée par session** (sécurité : on détient les sessions des users finaux).
2. **Légal / CGU** : accès automatisé à des plateformes sans API.
3. **Fiabilité / recall du pruner** ; auto-réparation.
4. **Distribution** : entrant tardif, sans audience (Browser-Use a 50k ⭐).

## MVP

Prouver le **moteur universel** sur **UNE tête de pont** (un site login-walled métier) : demande → auth par session → URL MCP → l'agent fait 3-5 actions réelles, signées. Universel dans l'archi, focalisé dans la vente.
