# ELYS

> Définition verrouillée — 2026-05-29. Une page. Pas de scatter.

## La phrase

**L'API qui donne aux agents IA accès aux outils qui n'ont pas d'API.**

Le dev demande un outil → reçoit une **URL MCP hébergée et maintenue par ELYS** → son agent **agit** (ou lit) dedans. ELYS gère le connecteur et l'auth. **Le dev ne code rien.**

## 3 piliers

1. **Pour qui** — les développeurs d'agents IA.
2. **Quoi** — des **connecteurs managés** (URL MCP clé-en-main), pas de l'infra à scripter soi-même.
3. **Pourquoi c'est dur (= la valeur)** — outils sans API + auth + maintenance continue.

## Ce qu'on connecte

Tout ce qui **n'a pas d'API** :
- SaaS sans API publique (métier, niche, FR…)
- **sites internet** quelconques
- **journaux / presse / sources de contenu**
- intranets, ERP & outils **legacy**

Si ça vit sur le web et que ça n'a pas d'API → c'est un connecteur ELYS.

## Socle technique (le *comment*)

Deux piliers qui justifient pourquoi un dev nous prend plutôt que de bricoler son Playwright/Browserbase.

### 1. Décodage contraint par grammaire, par snapshot
ELYS observe la page, extrait les éléments réels, et compile une **grammaire GBNF spécifique au snapshot** : une alternation fermée des IDs réellement présents (`element_id ::= "r12" | "r17" | …`). Le sampler du modèle ne peut **physiquement pas** émettre un ID inexistant.

- **Ce que ça garantit** : zéro cible fantôme. L'hallucination de cible n'est pas réduite — elle est **algorithmiquement nulle**.
- **Ce que ça NE garantit PAS** : que l'agent choisit le *bon* élément (validité ≠ correction). La fiabilité dépend alors du **recall du pruner** (`elys-core::prune`) : si le bon élément n'est pas dans le set, la grammaire force une réponse valide mais fausse. → C'est là qu'est le vrai enjeu, et ça se mesure (recall@k).
- **Pourquoi c'est tenable** : OpenAI/Anthropic computer-use sont vision/pixel via API fermée → pas d'accès au sampler. Notre approche n'est viable qu'avec un **SLM open hébergé** (déjà câblé : `slm_backend::llama`). Trade-off assumé : moins cher / contrôlable, plafond plus bas sur pages crades.

### 2. Provenance cryptographique des actions
Chaque action = un triplet signé `{ snapshot_before_hash, intent + action, snapshot_after_hash, signature }`, **rejouable** par un tiers sans réexécuter.

- **Ce que ça prouve** : que l'agent a vu cet état et a fait exactement cette action (non-répudiation du *comportement*). Le primitif manquant pour passer un agent en prod **régulée** (finance/santé/legal).
- **Honnêteté** : techniquement simple (hash + signature). La valeur est d'en faire un **standard de confiance / audit**, pas un mur crypto.

> **Promesse (landing) :** *« Un agent ELYS ne peut jamais cliquer ce qui n'existe pas — et chaque action est signée et rejouable. »*
> No phantom targets, fully auditable. (Pas « impossible to fail ».)

**Note moat** : le trick GBNF est copiable en semaines par qui héberge un modèle open. Le moat durable reste **le catalogue de connecteurs maintenus + la qualité du pruner + la provenance-as-standard.**

## Modèle

Usage-based : par connecteur actif / par appel / par utilisateur final connecté. Free tier dev comme hameçon.

## Prochaine étape : MVP

**UN** connecteur, de bout en bout : demande via l'API → auth → URL MCP → un agent fait 3-5 actions/lectures réelles, de façon fiable. Prouver la boucle, pas le catalogue.
