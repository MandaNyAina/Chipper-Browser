# Chipper Browser Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Un navigateur Electron (Chromium) qui bloque les pubs d'office, applique une liste d'URL perso, ferme les popups vers ces URL, et contient le plein écran vidéo dans la fenêtre.

**Architecture:** Processus principal Electron avec une fenêtre unique. L'interface (onglets, barre d'adresse) est une page HTML. Chaque onglet est une `WebContentsView`. La logique pure (blocklist, décisions de popup, géométrie du plein écran) est isolée dans de petits modules testés avec vitest. Le blocage réseau passe par `@ghostery/adblocker-electron` plus un filtre `webRequest` sur la liste perso.

**Tech Stack:** Electron, TypeScript, vitest, `@ghostery/adblocker-electron`, `cross-fetch`.

**Spec:** `docs/superpowers/specs/2026-12-16-shiper-browser-design.md`

## Global Constraints

- Pas de fork de Chromium ; Electron uniquement.
- Blocage en amont : une URL listée ne doit jamais envoyer de requête réseau.
- Plein écran HTML = plein écran de la fenêtre, jamais celui de l'OS. Le vrai plein écran passe par `F11` ou un bouton.
- V1 sans historique ni mots de passe. macOS d'abord.
- Fichier de liste : `blocklist.txt` dans `app.getPath('userData')`, un pattern par ligne, `#` pour les commentaires.

## Review Focus

- `notevil.com` ne doit pas être bloqué par le pattern `evil.com` ; `sub.evil.com` doit l'être.
- Majuscules dans l'hôte (`EVIL.com`) et préfixe `www.` : bloqués comme le pattern.
- Lignes vides, commentaires et espaces dans `blocklist.txt` : ignorés sans erreur.
- URL non web (`about:blank`, `data:`, `file:`) : jamais bloquées par erreur, jamais de crash.
- Popup ouvert en `about:blank` puis redirigé vers un domaine listé : l'onglet se ferme.
- Redimensionnement de la fenêtre pendant un plein écran vidéo : la vue suit la taille de la fenêtre.
- Échap ou fin de vidéo : retour à la mise en page normale avec barre d'onglets.

---

### Task 1: Scaffold et blocklist perso

**Files:**
- Create: `package.json`, `tsconfig.json`, `vitest.config.ts`, `src/main/blocklist.ts`
- Test: `tests/blocklist.test.ts`

**Interfaces:**
- Produces: `parsePatterns(text: string): string[]` ; `isBlockedUrl(url: string, patterns: string[]): boolean` ; `class Blocklist { constructor(filePath: string); load(): void; list(): string[]; add(p: string): void; remove(p: string): void; isBlocked(url: string): boolean }`

- [ ] **Step 1: Initialiser le projet** (`npm init`, installer `electron`, `typescript`, `vitest`, `@ghostery/adblocker-electron`, `cross-fetch`) et créer les fichiers de config.
- [ ] **Step 2: Écrire les tests qui échouent** : `parsePatterns("# c\n\n evil.com \nads.x.net/banner")` renvoie `["evil.com","ads.x.net/banner"]` ; `isBlockedUrl("https://sub.evil.com/a",["evil.com"])` vrai ; `"https://notevil.com"` faux ; `"https://EVIL.com"` et `"https://www.evil.com"` vrais ; pattern avec `/` : correspondance par préfixe `hôte+chemin` ; `about:blank`, `data:text/html,x`, `"pas une url"` renvoient faux.
- [ ] **Step 3: Lancer `npx vitest run`**, attendu : FAIL (modules absents).
- [ ] **Step 4: Implémenter** `src/main/blocklist.ts`. Hôte normalisé en minuscules, sans `www.`. Correspondance par égalité ou suffixe `.pattern`. `Blocklist` lit/écrit le fichier, `add`/`remove` réécrivent le fichier.
- [ ] **Step 5: Lancer `npx vitest run`**, attendu : PASS.

### Task 2: Décisions de popup et de navigation

**Files:**
- Create: `src/main/popups.ts`
- Test: `tests/popups.test.ts`

**Interfaces:**
- Consumes: `isBlockedUrl`
- Produces: `decideOpen(url: string, patterns: string[]): "deny" | "open-tab"` ; `shouldCloseTab(currentUrl: string, patterns: string[]): boolean`

- [ ] **Step 1: Tests** : `decideOpen("https://evil.com/x",["evil.com"])` donne `"deny"` ; une URL saine donne `"open-tab"` ; `about:blank` donne `"open-tab"` ; `shouldCloseTab("https://evil.com",["evil.com"])` vrai, `"about:blank"` faux.
- [ ] **Step 2: Lancer vitest**, attendu : FAIL.
- [ ] **Step 3: Implémenter** les deux fonctions comme enveloppes de `isBlockedUrl`.
- [ ] **Step 4: Lancer vitest**, attendu : PASS.

### Task 3: Géométrie du plein écran dans la fenêtre

**Files:**
- Create: `src/main/layout.ts`
- Test: `tests/layout.test.ts`

**Interfaces:**
- Produces: `contentBounds(win: {width:number;height:number}, chromeHeight: number, htmlFullscreen: boolean): {x:number;y:number;width:number;height:number}`

- [ ] **Step 1: Tests** : en mode normal `contentBounds({width:1000,height:700},80,false)` donne `{x:0,y:80,width:1000,height:620}` ; en plein écran HTML donne `{x:0,y:0,width:1000,height:700}` ; une fenêtre plus petite que `chromeHeight` ne donne jamais de hauteur négative.
- [ ] **Step 2: Lancer vitest**, attendu : FAIL.
- [ ] **Step 3: Implémenter** `contentBounds`.
- [ ] **Step 4: Lancer vitest**, attendu : PASS.

### Task 4: Fenêtre, onglets et blocage réseau

**Files:**
- Create: `src/main/main.ts`, `src/main/adblock.ts`, `src/main/tabs.ts`, `src/renderer/index.html`, `src/renderer/chrome.ts`, `src/main/preload.ts`

**Interfaces:**
- Consumes: `Blocklist`, `decideOpen`, `shouldCloseTab`, `contentBounds`
- Produces: `installAdblock(session: Electron.Session, blocklist: Blocklist): Promise<void>` ; `class TabManager { newTab(url: string): number; close(id: number): void; activate(id: number): void; navigate(id: number, input: string): void }`

- [ ] **Step 1: `installAdblock`** : `ElectronBlocker.fromPrebuiltAdsAndTracking` avec cache disque, activé sur la session ; ajouter `session.webRequest.onBeforeRequest` qui annule (`cancel: true`) si `blocklist.isBlocked(url)`.
- [ ] **Step 2: `TabManager`** : un `WebContentsView` par onglet. `setWindowOpenHandler` renvoie `{action:"deny"}` et ouvre un onglet seulement si `decideOpen` donne `"open-tab"`. `will-navigate` et `will-redirect` sont annulés pour une URL listée ; après `did-navigate`, `shouldCloseTab` ferme l'onglet.
- [ ] **Step 3: Interface** : barre d'onglets, boutons précédent/suivant/recharger, barre d'adresse (une saisie sans point part vers une recherche), raccourcis `Cmd+T`, `Cmd+W`, `Cmd+L`.
- [ ] **Step 4: Vérifier à la main** avec `npm start` : une page de test de pubs (par exemple `https://d3ward.github.io/toolz/adblock.html`) montre la majorité des domaines bloqués ; ajouter `example.org` à la liste fait échouer son chargement ; un `window.open("https://example.org")` lancé depuis la console ne crée aucun onglet.

### Task 5: Plein écran vidéo contenu et plein écran écran

**Files:**
- Modify: `src/main/tabs.ts`, `src/main/main.ts`

**Interfaces:**
- Consumes: `contentBounds`

- [ ] **Step 1: Sur `enter-html-full-screen` et `leave-html-full-screen`** de chaque `webContents`, appliquer `contentBounds(..., htmlFullscreen)` à la vue active et masquer ou afficher la barre d'onglets. Ne jamais appeler `setFullScreen` à cet endroit.
- [ ] **Step 2: Sur l'événement `resize`** de la fenêtre, réappliquer `contentBounds`.
- [ ] **Step 3: `F11` et un bouton** basculent `win.setFullScreen`, indépendamment du plein écran HTML.
- [ ] **Step 4: Vérifier à la main** : sur YouTube, le plein écran vidéo remplit la fenêtre sans quitter le bureau ; `F11` passe en vrai plein écran ; Échap ramène la mise en page normale ; redimensionner pendant la vidéo adapte la taille.

### Task 6: Page de gestion de la liste et favoris

**Files:**
- Create: `src/renderer/blocklist.html`, `src/main/bookmarks.ts`
- Test: `tests/bookmarks.test.ts`
- Modify: `src/main/main.ts`

**Interfaces:**
- Produces: `class Bookmarks { constructor(filePath: string); list(): {title:string;url:string}[]; add(title: string, url: string): void; remove(url: string): void }`

- [ ] **Step 1: Tests de `Bookmarks`** : `add` puis `list` renvoie l'entrée ; un doublon d'URL n'est ajouté qu'une fois ; `remove` supprime ; un fichier absent donne une liste vide.
- [ ] **Step 2: Lancer vitest**, attendu : FAIL, puis implémenter, puis PASS.
- [ ] **Step 3: Page `chipper://blocklist`** : affichage, ajout et suppression de patterns via l'IPC du preload vers `Blocklist`. Bouton étoile pour les favoris.
- [ ] **Step 4: Vérifier à la main** : un pattern ajouté dans la page bloque aussitôt le site, sans redémarrage.

### Task 7: Lancement et packaging

**Files:**
- Modify: `package.json`
- Create: `README.md`

- [ ] **Step 1: Scripts** `start`, `build`, `test`, `dist` (electron-builder, cible macOS).
- [ ] **Step 2: Lancer `npx vitest run`** (tout PASS), puis `npm run dist`, attendu : une app `.dmg` ou `.app` qui s'ouvre.
- [ ] **Step 3: README** : lancement, emplacement de `blocklist.txt`, raccourcis.

---

## Self-review

- **Couverture du design** : blocage pré-installé (T4), liste perso (T1, T4, T6), fermeture des popups (T2, T4), plein écran contenu et `F11` (T3, T5), bases de navigation (T4, T6), packaging (T7).
- **Cohérence des types** : `isBlockedUrl`, `Blocklist`, `decideOpen`, `shouldCloseTab` et `contentBounds` gardent les mêmes noms dans toutes les tâches.
- **Review Focus** : les cas d'hôte, de lignes vides et d'URL non web sont testés en T1. Le popup en `about:blank` puis redirigé est couvert en T2 et vérifié en T4. Le redimensionnement et la sortie du plein écran sont testés en T3 et vérifiés en T5.
