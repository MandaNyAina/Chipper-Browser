# Chipper Browser (Rust / CEF) — Design

Remplace, pour la branche `rust-rewrite`, `2026-12-16-shiper-browser-design.md` (version Electron, conservée sur `feat/shiper-browser`). Les exigences fonctionnelles sont les mêmes ; la pile et l'interface changent.

## Intent
Navigateur de bureau Chromium, écrit en Rust, qui bloque les pubs d'office, applique une liste d'URL perso au niveau réseau, ferme les popups vers ces URL, et contient le plein écran vidéo dans la fenêtre. Interface moderne, claire et sobre.

## Goals
- Moteur : vrai Chromium via CEF (crate `cef` de tauri-apps/cef-rs, version 158.x). Pas WebKit.
- Pubs : crate Rust `adblock` (le moteur de Brave), listes EasyList/EasyPrivacy embarquées à la compilation + rafraîchies tous les 7 jours.
- Liste perso : `blocklist.txt` (un motif par ligne, `#` commentaire, `#off ` = désactivé), éditable depuis `chipper://blocklist`, appliquée avant toute requête (http, https, ws, wss, sous-domaines).
- Popups / nouveaux onglets vers une URL listée : refusés avant ouverture ; un onglet qui y atterrit se ferme.
- Plein écran vidéo = plein écran de la fenêtre ; `F11` ou un bouton = vrai plein écran écran ; sortir de la vidéo ne fait pas quitter F11.
- Permissions refusées par défaut (autorisées : plein écran, écriture presse-papiers filtrée, pointer lock).
- Onglets, retour/avance/recharger, barre d'adresse + recherche (DuckDuckGo), favoris, avis quand une adresse est bloquée.

## Non-goals
- Pas de WebKit/Tauri, pas d'Electron, aucun Node.js dans le projet. Pas de store d'extensions Chrome.
- V1 sans historique, mots de passe, sync, mobile. macOS Apple Silicon d'abord (Windows/Linux possibles ensuite, hors périmètre).

## Anti-goals
- Une pub ou un domaine listé qui envoie une requête avant d'être bloqué. Un blocage qui casse les vidéos légitimes. Une interface qui charge des ressources externes (polices Google, CDN).

## Approaches
1. **CEF + crate `cef`, interface en HTML/CSS dans une vue CEF (choisi)** : vrai Chromium, contrôle fin (requêtes, popups, plein écran, permissions), le design est du web et se prête au skill de design. Coût : build lourd (~300 Mo de binaires CEF), assemblage du paquet macOS (processus auxiliaires), crate encore jeune.
2. Tauri/wry : simple, mais WebKit sur Mac, hors exigence. Écarté.
3. Interface native Rust (egui/iced/Slint) autour de CEF : plus « Rust pur », mais le plein écran/focus entre deux toolkits est fragile et le skill de design n'y sert pas. Écarté.

## Design
- **Workspace Cargo** : `crates/chipper-core` (bibliothèque pure, sans CEF, testée) et `crates/chipper-app` (binaire CEF + processus auxiliaire). Pas de logique métier dans `chipper-app` : elle appelle `chipper-core`.
- **chipper-core** : `blocklist` (normalisation canonique d'hôte via les crates `url`/`idna`, `#off`, commentaires préservés, écriture atomique), `popups` (décider ouvrir/refuser, fermer l'onglet), `address` (saisie → URL ; http/https/about:blank/chipper seulement), `permissions`, `fullscreen` (machine à états pure : entrée/sortie vidéo, F11, onglet fermé/crashé), `bookmarks` (JSON atomique, `.bak` si corrompu), `adblock` (enveloppe du moteur : charger cache sinon bundle sinon réseau, politique d'âge 7 jours, décision `should_block(url, source, type)`), `fsutil` (écriture atomique).
- **chipper-app** : fenêtre CEF Views ; une vue navigateur « barre d'outils » (80 px) chargeant `chipper://ui/index.html`, et une vue navigateur par onglet dessous ; handlers CEF : requêtes (liste perso puis `adblock`), popups, permissions, affichage (plein écran), cycle de vie (fermer onglet), schéma `chipper://` (fichiers d'interface embarqués), pont de messages UI↔Rust (MessageRouter), restreint à la vue barre d'outils et à `chipper://blocklist`.
- **Interface** : tokens du skill de design — clair `mint-pink-accounts` (fond #f8f8f8, surface #eeeeee, encre #0a0a0a, accent #1f6b3a), sombre `blue-black-cornflower` (fond #0a0d14, accent #5ab9fc) suivant le thème du système ; Instrument Sans + DM Mono embarquées en local ; rayon « soft » ; icônes SVG inline ; HTML/CSS/JS sans framework ni outil de build ; pas de texte sous les images ; survol : bouton monte d'un cran, press au clic ; mouvement réduit respecté ; focus visible ; cibles ≥ 36 px dans la barre.
- **Données** : `~/Library/Application Support/Chipper Browser/` (blocklist.txt, bookmarks.json, cache moteur).
- **Paquet** : `bundle-cef-app` de cef-rs → `Chipper Browser.app` (non signé).

## Risks (levés par un spike au premier jour, voir plan tâche 0)
1. **WebSocket** : les gestionnaires de requêtes CEF peuvent ne pas voir `ws:`/`wss:`. Repli : DevTools `Network.setBlockedURLs` ou surcharge de `WebSocket` côté rendu.
2. **Plein écran dans la fenêtre** : le framework Views peut passer la fenêtre OS en plein écran de lui-même. Repli : `on_fullscreen_mode_change` + rester fenêtré, sinon remplacer la fenêtre Views par une fenêtre native.
3. **Vues multiples** : onglets = vues navigateur empilées dans une fenêtre Views ; à valider (focus, redimensionnement).
4. **Taille/temps de build** et signature : app non signée, README explique Gatekeeper.

## Left to the builder
Découpage fin des fichiers, noms de messages du pont UI, forme exacte des icônes SVG, textes d'avis.
