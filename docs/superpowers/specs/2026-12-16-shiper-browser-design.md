# Chipper Browser — Design

## Intent
Navigateur de bureau basé sur Chromium qui bloque les pubs d'office, avec une liste d'URL de pub éditable bloquée au niveau réseau, et un plein écran vidéo contenu dans la fenêtre.

## Goals
- Blocage pub actif dès le premier lancement (EasyList / EasyPrivacy / uBlock filters, pré-installés, mises à jour auto).
- Liste d'URL personnelle (domaines/patterns) : visible, éditable, appliquée avant toute requête réseau.
- Popup ou nouvel onglet vers une URL de la liste : fermé automatiquement (jamais chargé).
- Plein écran vidéo = plein écran de la fenêtre du navigateur. Bouton/raccourci séparé pour le vrai plein écran écran.

## Non-goals
- Pas de fork/compilation de Chromium. Pas de store d'extensions Chrome.
- Pas de synchronisation de compte, pas de mobile.

## Anti-goals
- Un blocage qui casse les vidéos ou les pages légitimes. Une pub qui se charge puis se ferme (le blocage doit être en amont).

## Approaches
1. **Electron + @ghostery/adblocker + règles perso (choisi)** : Chromium embarqué, blocage réseau natif, contrôle total des popups et du plein écran. Compromis : on construit nous-mêmes l'interface (onglets, barre d'adresse).
2. Fork Chromium compilé : contrôle maximal, mais plus de 100 Go, builds de plusieurs heures, suivi sécurité lourd. Écarté.
3. Firefox + uBlock Origin + réglage `full-screen-api.ignore-widgets` : rapide, mais l'interface et les popups sont moins personnalisables. Écarté.

## Design
- **Stack** : Electron, TypeScript. Interface : onglets en `WebContentsView`, barre d'adresse en HTML/CSS simple.
- **Blocage** : `ElectronBlocker` de `@ghostery/adblocker-electron` sur la session par défaut. Listes pré-chargées et mises en cache. Un second filtre lit `blocklist.txt` (un pattern par ligne) et annule la requête dans `webRequest.onBeforeRequest`.
- **Popups / nouveaux onglets** : `setWindowOpenHandler` refuse l'ouverture si l'URL est dans la liste. Sinon elle s'ouvre dans un onglet. Navigation vers une URL listée annulée dans `will-navigate` / `will-redirect`. Si un onglet atterrit quand même sur un domaine listé, il se ferme.
- **Gestion de la liste** : page interne `chipper://blocklist` (ajouter, retirer, activer). Fichier stocké dans le dossier utilisateur.
- **Plein écran vidéo** : sur `enter-html-full-screen`, on agrandit la vue à la zone de la fenêtre sans appeler le plein écran de l'OS. Échap ou bouton pour sortir. Raccourci `F11` (et bouton) pour le vrai plein écran écran.
- **Bases de navigation** (mes choix, à corriger) : onglets, retour/avance/recharger, barre d'adresse avec recherche, favoris simples. Pas d'historique ni de mots de passe en V1.

## Constraints
- macOS d'abord (ta machine), packaging multi-plateforme possible avec electron-builder.
- Les sites qui détectent les bloqueurs peuvent réagir ; hors périmètre.

## Left to the builder
Nom des fichiers, style visuel, format exact des patterns de la liste, choix des listes de filtres par défaut.
