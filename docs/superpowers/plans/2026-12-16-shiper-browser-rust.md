# Chipper Browser (Rust / CEF) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Réécrire Chipper Browser en Rust sur Chromium (CEF), avec une interface propre et moderne, mêmes fonctions que la version Electron.

**Architecture:** Workspace Cargo : `chipper-core` (logique pure, testée par `cargo test`, sans CEF) et `chipper-app` (binaire CEF, fenêtre Views, vues d'onglets, gestionnaires CEF). L'interface est du HTML/CSS/JS embarqué servi par le schéma `chipper://`, dans une vue barre d'outils.

**Tech Stack:** Rust stable (1.100), crate `cef` 158.x (tauri-apps/cef-rs), crate `adblock` (Brave), `url`, `idna`, `serde_json`, `tempfile` (tests). Aucun Node.js.

**Spec:** `docs/superpowers/specs/2026-12-16-shiper-browser-rust-design.md`
**Référence de comportement :** la version Electron reste lisible sur la branche `feat/shiper-browser` (`git show feat/shiper-browser:src/main/blocklist.ts`, `.../tests/blocklist.test.ts`, etc.). Les cas de test de cette version sont à porter, pas à réinventer.

## Global Constraints

- Aucun fichier Node.js/JavaScript d'outillage (pas de `package.json`). L'interface (HTML/CSS/JS vanilla) est embarquée sans étape de build.
- Rust stable, `cargo` dans `~/.cargo/bin` (ajouter au PATH dans les commandes : `export PATH="$HOME/.cargo/bin:$PATH"`).
- Une URL listée ne doit jamais envoyer de requête réseau (http, https, ws, wss).
- Plein écran HTML = plein écran de la fenêtre, jamais celui de l'OS ; `F11`/bouton = plein écran OS ; sortir de la vidéo ne coupe pas F11.
- Permissions refusées par défaut ; autorisées : plein écran, écriture presse-papiers filtrée, pointer lock.
- Pas d'historique ni de mots de passe en V1. macOS Apple Silicon d'abord.
- Aucune ressource externe au runtime pour l'interface (polices, scripts, images embarqués). Seul le rafraîchissement des listes de pubs sort sur le réseau.
- Données : `~/Library/Application Support/Chipper Browser/` ; `blocklist.txt` : un motif par ligne, `#` commentaire, `#off ` motif désactivé.
- Design : tokens `mint-pink-accounts` (clair) et `blue-black-cornflower` (sombre, suit le système), Instrument Sans + DM Mono, rayon soft (voir spec).
- **Résultats du spike (tâche 0, rapport `docs/superpowers/specs/2026-12-16-cef-spike-report.md`, à lire avant les tâches 4, 5, 6, 8)** : fenêtre et TOUTES les vues en `RuntimeStyle::ALLOY` (le style Chrome refuse plusieurs BrowserView) ; `ws`/`wss` bloqués par un script PAC posé via la préférence `proxy` (le handler de requêtes ne les voit jamais) en plus du handler pour http/https ; plein écran HTML sans `Window::set_fullscreen`, Échap géré par l'app ; `cef = "=158.1.1"`.

## Review Focus

- `notevil.com` non bloqué par `evil.com` ; `sub.evil.com`, `EVIL.com`, `www.evil.com`, `*.evil.com`, hôte IDN en punycode : bloqués.
- `wss://listed.com` et `ws://` bloqués ; `about:`, `data:`, `file:`, `chipper:` jamais bloqués.
- Lignes vides, commentaires, espaces, CRLF dans `blocklist.txt` ignorés ; commentaires préservés quand l'interface réécrit le fichier ; une saisie contenant un retour à la ligne est rejetée.
- Écritures atomiques ; `bookmarks.json` corrompu conservé en `.bak`.
- Popup ouvert en `about:blank` puis redirigé vers un domaine listé : l'onglet se ferme.
- Plein écran : redimensionnement pendant la vidéo, crash/fermeture de l'onglet plein écran, F11 pendant une vidéo, Échap.
- Pas de requête vers un domaine listé même avant que le moteur de pubs soit chargé (la liste perso est active dès le premier appel).
- La page `chipper://blocklist` n'est atteignable ni modifiable que par la barre d'outils et elle-même ; un site ne peut pas appeler le pont.

---

### Task 0: Spike de faisabilité CEF (go / no-go)

**Files:**
- Create: `spike/` (jetable, hors workspace final) et `docs/superpowers/specs/2026-12-16-cef-spike-report.md`

**Interfaces:**
- Produces: un rapport avec, pour chacun des 4 risques de la spec, `OK` / `REPLI` (avec le repli retenu) / `BLOQUANT`, et la liste exacte des commandes de build/bundle qui marchent ici (chemins, variables d'environnement, version de `cef`).

- [ ] **Step 1: Installer CEF et lancer l'exemple** `cefsimple` de `tauri-apps/cef-rs` (clone en lecture seule dans le dossier temporaire du scratchpad ; `cargo run -p export-cef-dir -- --force $HOME/.local/share/cef`, variables `CEF_PATH` et `DYLD_FALLBACK_LIBRARY_PATH` du README, `cargo run --bin bundle-cef-app -- cefsimple -o target/bundle`, `open` le `.app`). Noter durée et taille du build.
- [ ] **Step 2: Spike risque 3** : une fenêtre Views contenant une vue « barre d'outils » en haut (80 px, page locale) et une vue navigateur dessous ; créer et empiler 2 vues d'onglet, afficher l'une, masquer l'autre ; redimensionner la fenêtre ; vérifier focus clavier dans l'onglet actif.
- [ ] **Step 3: Spike risque 1** : un `ResourceRequestHandler` qui annule une URL listée ; vérifier qu'il voit une requête `fetch`, une iframe, et **un `new WebSocket('wss://...')`** lancé depuis une page de test locale. Si les WebSocket ne passent pas par le handler, tester le repli (`Network.setBlockedURLs` via DevTools, ou surcharge côté rendu) et dire lequel marche.
- [ ] **Step 4: Spike risque 2** : une page de test appelle `element.requestFullscreen()` (avec geste utilisateur) ; mesurer si la fenêtre OS passe en plein écran ; tester `DisplayHandler::on_fullscreen_mode_change` et le mécanisme qui garde la fenêtre fenêtrée tout en agrandissant la vue ; puis F11 (`Window::set_fullscreen`) puis vidéo puis sortie vidéo.
- [ ] **Step 5: Écrire le rapport** et le critère de décision : si un risque est `BLOQUANT`, s'arrêter et rendre la main à l'humain avec les options.

### Task 1: Workspace, `fsutil` et `blocklist`

**Files:**
- Create: `Cargo.toml` (workspace), `crates/chipper-core/Cargo.toml`, `crates/chipper-core/src/lib.rs`, `src/fsutil.rs`, `src/blocklist.rs`
- Test: `crates/chipper-core/tests/blocklist.rs`

**Interfaces:**
- Produces: `fsutil::write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()>` ; `blocklist::normalize_pattern(input: &str) -> Option<String>` ; `blocklist::is_blocked_url(url: &str, patterns: &[String]) -> bool` ; `struct Blocklist { fn open(path: PathBuf) -> Self; fn load(&mut self) -> io::Result<()>; fn patterns(&self) -> Vec<String> /* actifs */; fn entries(&self) -> Vec<Entry /* {pattern, enabled} */>; fn add(&mut self, input: &str) -> Result<(), BlocklistError>; fn remove(&mut self, pattern: &str) -> io::Result<()>; fn set_enabled(&mut self, pattern: &str, enabled: bool) -> io::Result<()>; fn is_blocked(&self, url: &str) -> bool }`

- [ ] **Step 1: Initialiser le workspace** Cargo (edition 2021, résolveur 2) avec `chipper-core` seul pour l'instant ; `.gitignore` : `target/`, `*.bin`, `.superpowers/`, `.DS_Store`.
- [ ] **Step 2: Écrire les tests qui échouent** (portés de `feat/shiper-browser:tests/blocklist.test.ts` et des cas du Review Focus) : `normalize_pattern("https://Evil.com/")` → `Some("evil.com")` ; `"http://www.x.net/banner?a=1#f"` → `Some("x.net/banner")` ; `"evil.com:8080"` → `Some("evil.com")` ; `"*.doubleclick.net"` → `Some("doubleclick.net")` ; `"bücher.de"` → `Some("xn--bcher-kva.de")` ; `"evil.com."` → `Some("evil.com")` ; `"ftp://x.com"`, `""`, `"a.com/x\ny.com"` → `None` ; idempotence ; `is_blocked_url("https://sub.evil.com/a",["evil.com"])` vrai, `"https://notevil.com"` faux, `wss://evil.com/s` vrai, `about:blank`/`data:text/html,x`/`file:///a`/`chipper://blocklist` faux sans panique ; motif avec chemin = préfixe `hôte+chemin` ; `Blocklist` : fichier absent → liste vide ; `#off evil.com` désactivé ; ajout/retrait/bascule préservent commentaires et lignes vides, fins de ligne CRLF lues ; écriture atomique sans fichier temporaire résiduel.
- [ ] **Step 3: Lancer `cargo test -p chipper-core`**, attendu : FAIL (modules absents).
- [ ] **Step 4: Implémenter** `fsutil::write_atomic` (fichier temporaire dans le même dossier + rename, nettoyage si échec) et `blocklist` (hôte canonisé via `url::Url::parse("http://"+hôte)`, `www.` retiré une seule fois de façon déterministe, tolérance au `*.`/`.` initial ; `Blocklist` garde les lignes brutes et ne modifie que la ligne concernée).
- [ ] **Step 5: Lancer `cargo test -p chipper-core`**, attendu : PASS, sortie sans avertissement.
- [ ] **Step 6: Commit** (`git add` des fichiers nommés ; message se terminant par `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`).

### Task 2: Décisions pures : popups, adresse, permissions, favoris, plein écran

**Files:**
- Create: `crates/chipper-core/src/{popups,address,permissions,bookmarks,fullscreen,pac}.rs`
- Test: `crates/chipper-core/tests/{popups,address,permissions,bookmarks,fullscreen,pac}.rs`

**Interfaces:**
- Consumes: `blocklist::is_blocked_url`, `fsutil::write_atomic`
- Produces: `pac::build_pac(patterns: &[String]) -> String` (script PAC : pour chaque motif **sans chemin** — les motifs avec `/` ne se voient pas dans un PAC —, hôte égal ou sous-domaine (`dnsDomainIs(host, '.'+h)`) renvoie `'PROXY 127.0.0.1:9'`, sinon `'DIRECT'` ; hôte mis en minuscules ; guillemets, antislashs et `</script>` échappés ; liste vide → script qui renvoie toujours `DIRECT`) ;
  `popups::decide_open(url: &str, patterns: &[String]) -> OpenDecision /* Deny | OpenTab */` ; `popups::should_close_tab(current_url: &str, patterns: &[String]) -> bool` ; `address::resolve_input(input: &str) -> String` ; `permissions::is_allowed(permission: &str) -> bool` ; `struct Bookmarks { fn open(PathBuf) -> Self; fn list(&self) -> Vec<Bookmark /* {title,url} */>; fn toggle(&mut self, title: &str, url: &str) -> io::Result<bool>; fn contains(&self, url: &str) -> bool }` ; `fullscreen::{State, Event, Effect, reduce(state: State, event: Event) -> (State, Vec<Effect>)}` avec `Event` ∈ `HtmlEnter(tab)`, `HtmlLeave(tab)`, `TabActivated(tab)`, `TabClosed(tab)`, `TabCrashed(tab)`, `UserOsToggle`, `OsFullscreenChanged(bool)` et `Effect` ∈ `LayoutInWindow(bool)`, `SetOsFullscreen(bool)`, `RevertOsFullscreen`.

- [ ] **Step 1: Tests qui échouent**, valeurs exactes : `decide_open("https://evil.com/x",["evil.com"])` → `Deny` ; `about:blank` → `OpenTab` ; `should_close_tab("https://sub.evil.com/x",…)` vrai, `""` faux ; `resolve_input("example.com")` → `https://example.com`, `"hello world"` → URL de recherche DuckDuckGo encodée, `"localhost:3000"` → `http://localhost:3000`, `"192.168.1.1:8080"` → `http://192.168.1.1:8080`, `""` → `about:blank`, `"HTTPS://X.COM"` conservé en http(s), `"javascript:alert(1)"` et `"file:///etc/passwd"` → recherche ou `about:blank` (jamais chargés) ; `is_allowed("fullscreen")` vrai, `"media"`, `"geolocation"`, `"notifications"` faux ; favoris : doublon une fois, seulement http/https, fichier corrompu → renommé `.bak` puis liste vide, jamais d'écrasement du `.bak` existant ; `reduce` : `HtmlEnter` → `LayoutInWindow(true)` sans `SetOsFullscreen(true)`, `HtmlLeave` pendant F11 laisse l'OS en plein écran, `TabCrashed` du plein écran → `LayoutInWindow(false)`, `OsFullscreenChanged(true)` pendant `HtmlEnter` sans demande utilisateur → `RevertOsFullscreen`, `TabActivated` d'un autre onglet pendant la vidéo → `LayoutInWindow(false)`.
- [ ] **Step 1b: Tests de `pac::build_pac`** : `build_pac(&["evil.com".into()])` contient `FindProxyForURL`, `"evil.com"`, `PROXY 127.0.0.1:9` et `DIRECT` ; un motif avec chemin (`x.net/banner`) est ignoré ; `["EVIL.com"]` est mis en minuscules ; un motif contenant `"` ou `\` ne casse pas la syntaxe JS (échappé, pas d'injection) ; liste vide → toujours `DIRECT` ; sortie déterministe pour une même liste.
- [ ] **Step 2: Lancer `cargo test -p chipper-core`**, attendu : FAIL.
- [ ] **Step 3: Implémenter** les six modules purs (aucun import CEF). `reduce` est une fonction pure sans effet de bord.
- [ ] **Step 4: Lancer `cargo test -p chipper-core`**, attendu : PASS.
- [ ] **Step 5: Commit.**

### Task 3: Moteur de pubs (`adblock`) et politique de rafraîchissement

**Files:**
- Create: `crates/chipper-core/src/adblock.rs`, `crates/chipper-core/src/decision.rs`
- Test: `crates/chipper-core/tests/{adblock,decision}.rs`

**Interfaces:**
- Consumes: `Blocklist::is_blocked`, `fsutil::write_atomic`
- Produces: `adblock::AdEngine { fn from_rules(rules: &str) -> Self; fn from_serialized(bytes: &[u8]) -> Result<Self>; fn serialize(&self) -> Vec<u8>; fn check(&self, url: &str, source_url: &str, resource_type: &str) -> bool }` ; `adblock::cache_is_stale(modified: SystemTime, now: SystemTime) -> bool` (> 7 jours) ; `adblock::retry_delay(attempt: u32) -> Duration` (1, 5, 30 minutes puis 30) ; `decision::should_block(custom: &Blocklist, ads: Option<&AdEngine>, url: &str, source: &str, rtype: &str) -> bool` (la liste perso est évaluée en premier, même si `ads` vaut `None`).

- [ ] **Step 1: Tests** : une règle `||ads.example.com^` bloque `https://ads.example.com/x` mais pas `https://example.com/` ; sérialiser puis relire donne la même décision ; `cache_is_stale` à 6 j 23 h faux, 7 j 1 h vrai ; `retry_delay(0..4)` = 1, 5, 30, 30 min ; `should_block` : domaine listé bloqué avec `ads = None` ; domaine de pub bloqué avec liste perso vide ; `about:blank` jamais.
- [ ] **Step 2: Lancer `cargo test -p chipper-core`**, attendu : FAIL.
- [ ] **Step 3: Implémenter** en utilisant l'API de la crate `adblock` effectivement installée (lire sa doc : `Engine`, `FilterSet`, `Request`), sans toucher au réseau dans cette crate de logique ; le téléchargement et la planification vivent dans `chipper-app` (tâche 5).
- [ ] **Step 4: Lancer `cargo test -p chipper-core`**, attendu : PASS.
- [ ] **Step 5: Commit.**

### Task 4: Coque CEF : fenêtre, barre d'outils, onglets, schéma `chipper://`

**Files:**
- Create: `crates/chipper-app/Cargo.toml`, `src/main.rs`, helper selon `cefsimple`, `src/app.rs`, `src/window.rs`, `src/tabs.rs`, `src/scheme.rs`, `src/bridge.rs`, `ui/index.html` (provisoire, brut), `build/` selon le rapport du spike (task 0)

**Interfaces:**
- Consumes: tout `chipper-core` ; le rapport du spike pour les commandes de build.
- Produces: `tabs::TabManager { new_tab(url) -> TabId; close(TabId); activate(TabId); navigate(TabId, &str); go_back/forward/reload(TabId) }` ; un pont `bridge` avec messages JSON `{op, ...}` restreints à la vue barre d'outils (liste d'ops : `tab.new`, `tab.close`, `tab.activate`, `tab.navigate`, `tab.back`, `tab.forward`, `tab.reload`, `bookmark.toggle`, `bookmark.list`, `os.fullscreen.toggle`, `blocklist.open`) ; événements poussés vers l'UI : `tabs.changed {tabs:[{id,title,url,active,loading}]}`, `notice {text}`.

- [ ] **Step 1: Écrire un test d'intégration léger** (sans CEF) pour la sérialisation des messages du pont : `bridge::parse(r#"{"op":"tab.navigate","id":2,"input":"x.com"}"#)` → `Op::TabNavigate{...}` ; un `op` inconnu, un JSON invalide et un `id` négatif → `Err` sans panique ; `cargo test -p chipper-app bridge`.
- [ ] **Step 2: Lancer** ce test, attendu : FAIL. Puis implémenter `bridge::{parse, Op}`.
- [ ] **Step 3: Implémenter la fenêtre CEF Views** (taille 1280x800), la vue barre d'outils (`chipper://ui/index.html`), les vues d'onglet, le `TabManager`, le schéma `chipper://` servant des fichiers embarqués (`include_dir!` ou `include_bytes!` ; table fixe de chemins, 404 sinon, types MIME corrects, aucun accès disque par chemin demandé) et le `MessageRouter` accepté seulement pour les navigateurs `chipper://ui/*` et `chipper://blocklist` ; fermer le dernier onglet ouvre un onglet vide ; titre/URL/chargement poussés à l'UI.
- [ ] **Step 3b: Reprendre les décisions du spike** (rapport sections 1-3 et 6) : `RuntimeStyle::ALLOY` pour la fenêtre et chaque BrowserView ; disposition `BoxLayout` vertical (barre 80 px + panneau `FillLayout` d'onglets empilés, `set_visible` pour changer d'onglet) ; contournement du vol de focus au démarrage (re-donner le focus à l'onglet actif quand un onglet caché finit de charger) ; `Settings.root_cache_path`/`cache_path` sous `~/Library/Application Support/Chipper Browser/` ; `initialize() == 0` (instance déjà ouverte) → quitter proprement sans `assert!` ; `--use-mock-keychain` dans `on_before_command_line_processing` (noter la décision dans le README : pas de chiffrement des cookies par le trousseau) ; petit binaire `bundle` appelant `cef::build_util::mac::bundle()` en release puis `codesign --force --deep -s -`.
- [ ] **Step 4: Vérifier** : `cargo test --workspace` PASS, build + bundle du `.app` comme dans le rapport du spike, lancement 10 s sans erreur sur stderr (hors la ligne `process_requirement.cc` du paquet signé ad hoc) ; décrire ce qui n'a pas pu être testé à la main.
- [ ] **Step 5: Commit.**

### Task 5: Blocage réseau, popups, permissions, moteur de pubs actif

**Files:**
- Modify: `crates/chipper-app/src/{app,tabs}.rs` ; Create: `src/handlers/{request,lifespan,permission}.rs`, `src/adblock_runtime.rs`, `build.rs` (listes embarquées si le spike le confirme), `resources/` générés ignorés par git

**Interfaces:**
- Consumes: `decision::should_block`, `popups::decide_open/should_close_tab`, `permissions::is_allowed`, `adblock::{cache_is_stale, retry_delay}`, `address::resolve_input`
- Produces: gestionnaires CEF branchés sur **toutes** les vues (barre d'outils comprise) ; `adblock_runtime::start(data_dir) -> SharedEngine` (cache → bundle → réseau, rafraîchissement en arrière-plan, échange atomique du moteur, jamais de panique).

- [ ] **Step 1: Tests purs d'abord** si de la logique nouvelle apparaît (ex. `adblock_runtime::pick_source(cache_age, has_bundle) -> Source`), RED puis GREEN.
- [ ] **Step 2: Requêtes** : `ResourceRequestHandler::on_before_resource_load` (thread IO : état partagé thread-safe) renvoie `ReturnValue::CANCEL` si `should_block` (liste perso d'abord) pour http/https. Pour `ws`/`wss` (jamais vus par le handler) : poser un PAC généré par `pac::build_pac` via `RequestContext::set_preference("proxy", {mode:"pac_script", pac_url:"data:application/x-ns-proxy-autoconfig;base64,…"})` dans `on_context_initialized` (avant le premier chargement), puis à chaque modification de `blocklist.txt`. Piège de la crate : le paramètre d'erreur de `set_preference` doit être initialisé avec `CefString::from(" ")`, jamais `CefString::default()` (pointeur NULL, échec silencieux) — vérifier la valeur de retour et journaliser. Limite connue à documenter : `localhost`/`127.0.0.1`/`[::1]` contournent toujours le PAC ; les connexions déjà ouvertes ne sont pas coupées.
- [ ] **Step 3: Popups** : `LifeSpanHandler::on_before_popup` refuse toujours le popup natif et rouvre en onglet via `TabManager::new_tab` seulement si `decide_open == OpenTab` ; `on_before_browse`/redirection : annuler une URL listée et fermer un onglet qui n'a rien chargé ; après chargement, `should_close_tab` ferme l'onglet. Une adresse tapée et bloquée envoie `notice` à l'UI et restaure l'URL réelle.
- [ ] **Step 4: Permissions** : `PermissionHandler` refuse sauf `is_allowed` ; couvrir demandes et vérifications.
- [ ] **Step 5: Moteur de pubs** : charger cache puis bundle puis réseau ; la liste perso est active dès la création des handlers ; rafraîchir si `cache_is_stale` avec `retry_delay` ; écriture atomique du cache.
- [ ] **Step 6: Vérifier avec un banc d'essai** (scratchpad, non commité) : page locale qui tente `fetch`, iframe et `WebSocket` vers un hôte listé (bloqués), `window.open` vers un hôte listé (aucun onglet), une demande de géolocalisation (refusée), et une requête vers un domaine de pub connu (bloquée). Joindre la sortie au rapport.
- [ ] **Step 7: Commit.**

### Task 6: Plein écran dans la fenêtre et F11

**Files:**
- Create: `crates/chipper-app/src/handlers/display.rs` ; Modify: `window.rs`, `tabs.rs`

**Interfaces:**
- Consumes: `fullscreen::{State, Event, Effect, reduce}`, le mécanisme validé au spike (risque 2)

- [ ] **Step 1: Brancher `reduce`** : `DisplayHandler::on_fullscreen_mode_change` → `HtmlEnter/HtmlLeave` ; activation/fermeture/crash d'onglet et basculement F11 → événements ; interpréter les `Effect` : en style Alloy la page en plein écran ne touche pas à la fenêtre OS, donc masquer la barre d'outils (`View::set_visible(false)`) pour que l'onglet remplisse toute la fenêtre, et la réafficher à la sortie ; `Window::set_fullscreen` uniquement pour `SetOsFullscreen`/`RevertOsFullscreen` ; **Échap** : `KeyboardHandler::on_pre_key_event` → `BrowserHost::exit_fullscreen(1)` (CEF ne le fait pas seul) ; **sortie de F11** : mémoriser les bornes de la fenêtre avant l'entrée et les restaurer dans `WindowDelegate::on_window_fullscreen_transition` (sinon la fenêtre garde la taille de l'écran).
- [ ] **Step 2: Raccourcis** : `F11` et `Ctrl+Cmd+F` (menu/accélérateurs de la fenêtre), bouton plein écran dans la barre d'outils via le pont (`os.fullscreen.toggle`).
- [ ] **Step 3: Vérifier avec le banc d'essai** : vidéo plein écran → fenêtre non plein écran OS et vue sur toute la zone ; redimensionnement pendant la vidéo ; sortie (Échap et `document.exitFullscreen()`) → barre d'outils revenue ; F11 puis vidéo puis sortie vidéo → toujours plein écran OS ; fermeture de l'onglet en plein écran → barre d'outils revenue. Joindre les sorties.
- [ ] **Step 4: Commit.**

### Task 7: Interface propre : design system, barre d'outils, page de la liste

**Files:**
- Create: `crates/chipper-app/ui/{index.html,blocklist.html,css/tokens.css,css/app.css,js/app.js,js/blocklist.js,fonts/*,icons.svg}`

**Interfaces:**
- Consumes: le pont de la tâche 4 (`tabs.changed`, `notice`, ops) ; les ops de la page liste : `blocklist.list`, `blocklist.add`, `blocklist.remove`, `blocklist.set_enabled` (ajoutées au pont ici, avec tests `bridge::parse`).

- [ ] **Step 1: Ajouter les ops de la page liste** au pont avec leurs tests (RED, GREEN) ; accessibles seulement depuis `chipper://blocklist`.
- [ ] **Step 2: Tokens** (`tokens.css`) : variables `--p-*` des deux palettes de la spec, thème sombre via `prefers-color-scheme`, polices Instrument Sans (variable, wght/wdth) et DM Mono depuis `fonts/` (aucune requête externe), rayon soft, échelle d'espacement 4 px, durées 120-180 ms, `prefers-reduced-motion` respecté.
- [ ] **Step 3: Barre d'outils** : rangée d'onglets (titre tronqué, favicon neutre, bouton fermer au survol, bouton +), rangée de navigation (précédent, suivant, recharger/stop, champ d'adresse arrondi avec sélection totale au focus, étoile favoris, menu favoris, bouton liste de blocage, bouton plein écran), zone d'avis non bloquante (texte seulement via `textContent`), états survol (+2 px de relief ou fond), press, focus visible, cibles ≥ 36 px, aucune bordure lourde ; aucune légende sous les icônes (étiquettes accessibles via `aria-label` et `title`). Icônes SVG inline cohérentes (trait 1.5 px).
- [ ] **Step 4: Page `chipper://blocklist`** : titre, champ + bouton Ajouter, liste avec interrupteur par ligne, bouton Retirer, état vide, messages d'erreur sous le champ, compteur ; tout via `textContent` ; CSP stricte (`default-src 'none'; style-src 'self'; script-src 'self'; font-src 'self'; img-src 'self'`).
- [ ] **Step 5: Vérifier** : captures d'écran du `.app` en clair et en sombre (outil de capture système ou Chrome DevTools sur la vue d'UI selon le spike), relues contre la liste de contrôle du skill de design pertinente pour une UI (contraste, alignements, cibles tactiles, pas de débordement à 900 px de large) ; `cargo test --workspace` PASS ; dire ce qui n'a pas pu être contrôlé à la main.
- [ ] **Step 6: Commit.**

### Task 8: Paquet macOS, README, vérification finale

**Files:**
- Create/Modify: `README.md`, `Makefile` (ou script `cargo xtask`), icône `.icns`

- [ ] **Step 1: Commande unique** de build du paquet (le binaire `bundle` du spike : build release, `cef::build_util::mac::bundle(...)` avec nom « Chipper Browser » et identifiant `com.chipper.browser`, puis `codesign --force --deep -s -`) documentée dans le Makefile ; taille attendue ≈ 345 Mo (≈ 156 Mo zippé) ; le `.app` s'ouvre ; stderr propre pendant 10 s (hors la ligne `process_requirement.cc` du paquet signé ad hoc).
- [ ] **Step 2: README en français** : ce que c'est, prérequis (Rust, ~300 Mo CEF), build, test (`cargo test --workspace`), emplacement des données, format de `blocklist.txt`, raccourcis réels, comportement du plein écran, politique de permissions, listes de pubs (embarquées + rafraîchies), app non signée (Réglages Système → Confidentialité et sécurité → « Ouvrir quand même » ; `xattr -dr com.apple.quarantine`), « Limites connues » (pas d'historique ni de mots de passe, macOS seulement, comportements non testés à la main).
- [ ] **Step 3: Vérification finale** : `cargo test --workspace` PASS, `cargo clippy --workspace -- -D warnings` propre, `cargo fmt --check`, lancement du paquet.
- [ ] **Step 4: Commit.**

---

## Self-review

- **Couverture de la spec** : liste perso (T1, T5, T7), popups (T2, T5), permissions (T2, T5), plein écran/F11 (T2, T6), pubs bundle+refresh (T3, T5), favoris (T2, T4, T7), interface et design (T7), paquet et README (T8), risques de la spec (T0).
- **Cohérence des types** : `Blocklist`, `AdEngine`, `should_block`, `reduce/State/Event/Effect`, `Op`, `TabManager` portent les mêmes noms dans toutes les tâches.
- **Review Focus** : hôtes/IDN/ws/non-web en T1 ; fichier perso/atomicité/`.bak` en T1-T2 ; popup `about:blank` en T2-T5 ; plein écran en T2-T6 ; liste active avant le moteur en T3-T5 ; accès au pont en T4/T7.
- **Proportion** : plan beaucoup plus court que le code qu'il décrit ; les corps de fonctions sont laissés à l'implémenteur.
