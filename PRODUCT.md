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

## Modèle

Usage-based : par connecteur actif / par appel / par utilisateur final connecté. Free tier dev comme hameçon.

## Prochaine étape : MVP

**UN** connecteur, de bout en bout : demande via l'API → auth → URL MCP → un agent fait 3-5 actions/lectures réelles, de façon fiable. Prouver la boucle, pas le catalogue.
