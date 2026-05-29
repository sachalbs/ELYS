# ELYS — Product Spec (V finale)

> Source de vérité produit. Verrouillée le 2026-05-29.

## One-liner
**Composio, mais pour les outils SANS API.** Des connecteurs MCP hébergés et maintenus pour la longue traîne de logiciels web qui n'ont pas d'API officielle — pour que les agents IA puissent *agir* dedans.

## Pour qui
Les **développeurs** qui construisent des agents/apps IA et butent sur un mur : l'outil dont ils ont besoin **n'a pas d'API publique** (legacy, niche, interne, stack métier FR…). Composio / Zapier / Pipedream / Workato ne wrappent que les outils **avec** API → ELYS couvre le reste.

## Pour quoi (valeur)
Le dev demande un connecteur pour « tool X » → ELYS renvoie une **URL MCP hébergée et signée** que l'agent consomme. ELYS construit & maintient le connecteur, gère l'**auth déléguée** des utilisateurs finaux, pilote l'outil (API interne reverse-engineerée / UI), et s'auto-répare quand l'UI change.

## Comment (mécanisme)
1. Le dev demande un connecteur (registre, ou soumet une cible).
2. ELYS provisionne un **serveur MCP hébergé** (URL signée). → le backend « Konnect » le fait déjà : `/connectors`, `/api/connect`, `/api/jobs`, `/complete → mcp_url`.
3. Les utilisateurs finaux du dev s'authentifient à l'outil sous-jacent via un **flow d'auth déléguée ELYS** (« Connect your X »).
4. L'agent du dev appelle l'URL MCP ; ELYS exécute les actions **au nom de l'utilisateur, isolé**.

## Forme
**API / infra, dev-facing. Connecteurs managés clé-en-main** (le dev ne code pas le connecteur).
Le site user-facing actuel (catalogue FR, install 1-clic) = **démo / playground / landing dev**, pas le produit cœur.

## Moat
Les connecteurs **no-API** : reverse-engineering auth/session + pilotage + maintenance continue. **Structurellement absent de tous les concurrents financés** (ils wrappent uniquement des APIs officielles). Profondeur optionnelle : le stack FR/niche (URSSAF, Silae, Cegid, EBP…).

## Modèle
Usage-based : par connecteur actif / par appel / par utilisateur final connecté. **Free tier dev** comme hameçon.

## Risques #1 (à valider AVANT de scaler)
1. **Auth déléguée** pour outils no-API : capture/gestion sécurisée des sessions des utilisateurs finaux. ← le crux.
2. **CGU / légal** : zone grise de l'accès automatisé à des plateformes sans API.
3. **Fiabilité / maintenance** quand l'UI/les endpoints des cibles changent (auto-réparation).

## MVP (preuve de la tranchée)
**UN** outil **réellement sans API** (pas Pennylane/Qonto qui en ont une — viser URSSAF / Silae / un ERP legacy), nailé de bout en bout :
demandé via l'API dev → auth déléguée → URL MCP hébergée → un agent exécute 3-5 actions réelles, de façon fiable.
But : prouver qu'ELYS fait ce que **personne d'autre ne peut faire**.
