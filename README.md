<p align="center">
  <img src="assets/icon-1024.png" alt="Chipper Browser" width="128" height="128">
</p>

<h1 align="center">Chipper Browser</h1>

<p align="center">
  Un navigateur macOS minimal et durci.<br>
  Il fait peu de choses, mais les fait sans compromis.
</p>

<p align="center">
  <img alt="macOS Apple Silicon" src="https://img.shields.io/badge/macOS-Apple%20Silicon-111111?logo=apple&logoColor=white">
  <img alt="Electron 45" src="https://img.shields.io/badge/Electron-45-47848F?logo=electron&logoColor=white">
  <img alt="TypeScript strict" src="https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white">
  <img alt="Pas de télémétrie" src="https://img.shields.io/badge/télémétrie-aucune-2ea44f">
</p>

<p align="center">
  <img src="docs/images/home.png" alt="Page d'accueil de Chipper Browser : une seule zone de texte, Search ou Ask" width="860">
</p>

## Pourquoi Chipper ?

La plupart des navigateurs veulent être tout à la fois : synchronisation, comptes, assistants, boutiques d'extensions, mesures d'usage.
Chipper prend le chemin inverse. C'est un navigateur **qui bloque ce que vous lui dites de bloquer**, qui **refuse par défaut** tout ce qui touche à votre machine, et qui **ne parle à personne** en dehors des sites que vous visitez.

- 🛡️ **Votre propre liste de blocage**, éditable depuis le navigateur, prioritaire sur tout le reste.
- 🚫 **Bloqueur de publicités et de traqueurs** actif dès le premier chargement, popups comprises.
- 🔒 **Refus par défaut** : caméra, micro, capture d'écran, géolocalisation, notifications, téléchargements… tout est refusé sans poser de question.
- 🎬 **Lecture vidéo complète** : H.264, AAC et HLS fonctionnent (c'est la raison d'être de la version Electron, voir plus bas).
- 🙈 **Ni compte, ni synchronisation, ni télémétrie, ni gestionnaire de mots de passe.**

## Ce que ça donne

<p align="center">
  <img src="docs/images/blocklist.png" alt="La page chipper://blocklist : sa propre liste, et les listes publiques de filtres" width="860">
</p>

## Fonctionnalités

| | |
|---|---|
| **Liste de blocage** (`chipper://blocklist`) | Un motif par ligne : un hôte (il couvre ses sous-domaines) ou un hôte avec chemin. Vous pouvez coller une URL complète, elle est normalisée. Chaque motif a son interrupteur. Les onglets qui affichent un site désormais listé sont fermés. |
| **Bloqueur de pub** | Moteur [Ghostery](https://github.com/ghostery/adblocker) (publicités et traqueurs). Les listes sont téléchargées à l'exécution, jamais embarquées, mises en cache et rafraîchies une fois par jour. En cas d'erreur du moteur, la requête est **bloquée** (jamais autorisée « par défaut »). |
| **Popups** | Aucune fenêtre native ne s'ouvre jamais. Une popup autorisée devient un onglet **en arrière-plan**, à condition qu'elle vienne d'un vrai geste de l'utilisateur, qu'elle soit en http(s), qu'elle ne soit ni dans votre liste ni une publicité, et dans la limite d'une popup par action réelle. |
| **Accueil** (`chipper://home`) | Une seule zone de texte et un sélecteur **Search \| Ask** : chercher sur le web (DuckDuckGo) ou poser la question à Claude. Le texte n'est envoyé que lorsque vous validez. |
| **Onglets, favoris, historique** | Étoile des favoris, page d'historique (`chipper://history`) effaçable, favicons. Tout reste en local. |
| **Plein écran correct** | Le plein écran d'une vidéo ne vous fait pas sortir de votre propre plein écran macOS, et inversement. |

### Raccourcis

| Raccourci | Action |
|---|---|
| `⌘T` / `⌘W` | Nouvel onglet / fermer l'onglet |
| `⌘L` | Aller à la barre d'adresse |
| `⌘R`, `⌘[`, `⌘]` | Recharger, précédent, suivant |
| `⌘Y` | Historique |
| `⌃⌘F` | Plein écran |

## Vie privée : ce qui sort de votre Mac

Rien d'autre que ceci, et c'est tout :

| Quoi | Vers qui | Pourquoi |
|---|---|---|
| Les pages que vous visitez | Les sites eux-mêmes | C'est un navigateur |
| Les listes de filtres | Les serveurs de Ghostery (HTTPS, une fois par jour) | Le bloqueur de pub |
| Les noms de domaine visités | Cloudflare (DNS chiffré, repli sur le résolveur du système) | Certains résolveurs ne savent pas résoudre les hôtes des lecteurs vidéo |
| L'icône d'un site que vous visitez | L'hôte de ce site, sans cookie ni référent, hôtes publics en HTTPS seulement | Afficher le favicon |
| Votre question, quand vous validez « Ask » | claude.ai | Poser la question |

L'historique, les favoris et la liste de blocage ne quittent **jamais** la machine. Si vous ne voulez pas du DNS chiffré, c'est une seule ligne à retirer dans `electron/src/main/main.ts`.

## Sécurité

Chipper est écrit pour échouer **fermé** : en cas de doute (erreur d'entrée-sortie, moteur qui plante, URL illisible), il bloque ou refuse plutôt que d'autoriser.

- **Isolation.** Bac à sable et isolation de contexte partout, DevTools coupés dans l'app empaquetée.
- **Fuses Electron.** `RunAsNode`, `NODE_OPTIONS` et `--inspect` sont désactivés ; l'application ne se charge qu'à partir de son archive, dont l'intégrité est vérifiée.
- **Navigation.** Une page web ne peut jamais atteindre les pages internes `chipper://`, `file:` ni un protocole externe.
- **Permissions.** Tout est refusé, sauf le plein écran et l'écriture dans le presse-papiers. Téléchargements, certificats clients et sélecteurs d'appareils (USB, HID, série, Bluetooth) sont refusés.
- **Pont d'interface.** Chaque message est limité en taille, typé, puis filtré selon la page qui l'envoie. L'expéditeur est identifié par le processus principal à partir de l'URL du cadre, jamais d'après le message.
- **Fichiers.** Écritures atomiques en `0600`, dossiers en `0700`, pas de suivi de liens symboliques. Un fichier illisible n'est **jamais** écrasé : le magasin se verrouille et réessaie en arrière-plan.
- **Dépendances.** `npm audit --omit=dev` ne remonte aucune vulnérabilité.

## Installer

Prérequis : macOS sur Apple Silicon (seule plate-forme construite et testée) et Node.js 22 ou plus.

```sh
git clone https://github.com/MandaNyAina/Chipper-Browser.git
cd Chipper-Browser/electron
npm install
npm run package
ditto "out/Chipper Browser-darwin-arm64/Chipper Browser.app" "/Applications/Chipper Browser.app"
```

L'application est signée « ad hoc » et n'est pas notariée. Construite sur votre machine, elle s'ouvre normalement ; si vous récupérez un `.app` déjà construit et que macOS refuse de l'ouvrir, faites un clic droit puis **Ouvrir**, ou `xattr -dr com.apple.quarantine "/Applications/Chipper Browser.app"`.

### Développer

```sh
cd electron
npm start            # compile et lance
npm test             # tests unitaires (vitest)
npm run typecheck    # tsc --noEmit, mode strict
npm run lint         # eslint, règles strictes avec types
```

Les données de l'application vivent dans `~/Library/Application Support/Chipper/` : `blocklist.txt`, `bookmarks.json`, `history.json`, le cache des listes de pub et le profil Chromium. Supprimer ce dossier remet le navigateur à zéro.

## Architecture

```
electron/
├─ src/shared/    logique pure, sans import d'Electron, testée : barre d'adresse,
│                 motifs de blocage, politique des popups, plein écran, pont, DNS…
├─ src/main/      processus principal : fenêtre, onglets, schéma chipper://,
│                 filtre de requêtes (liste perso, puis moteur de pub), magasins
├─ src/preload/   donne `window.cefQuery` aux pages chipper:// uniquement
└─ ui/            barre d'outils et pages internes (accueil, blocage, historique)
```

La règle du dépôt : **toute décision se prend dans `src/shared/`**, en fonctions pures avec des tests, et le processus principal ne fait que la brancher sur Electron. Le détail des choix, des mesures et de ce qui n'est pas fait est dans [`electron/README.md`](electron/README.md).

### Pourquoi Electron, après une version Rust ?

Chipper a d'abord été écrit en **Rust sur CEF** (le dossier [`crates/`](crates/) le contient toujours, documenté dans [`docs/cef-build.md`](docs/cef-build.md)). Le CEF précompilé est construit sans codecs propriétaires : **les lecteurs vidéo H.264/AAC/HLS ne démarrent pas**. Compiler CEF avec les codecs demande environ 100 Go de disque et plusieurs heures, et a fait planter la machine de développement. Electron embarque un Chromium qui décode ces formats : la logique de `chipper-core` et l'interface ont été portées en TypeScript, avec les mêmes règles.

## État du projet

Chipper est un projet personnel, utilisable au quotidien mais jeune. Ce qui n'est pas fait ou pas parfait :

- **Pas encore porté** depuis la version Rust : la liste de suggestions de la barre d'adresse, la règle « tab-under » (redirection d'onglet par une pub) et le filtrage cosmétique. Le blocage est réseau seulement.
- **Téléchargements refusés** en bloc : il n'y a pas encore de confirmation.
- **Lecteurs vidéo** : Vidzy, Uqload, Filmoon et Dood sont testés et lisent ; **Voe ne démarre pas** (cause pas encore trouvée) et Dood peut demander une vérification Cloudflare.
- **Distribution** : signature ad hoc, pas de notarisation, chiffrement des cookies désactivé (il déclencherait une demande de trousseau à chaque build).
- **Plate-forme** : macOS Apple Silicon seulement.
