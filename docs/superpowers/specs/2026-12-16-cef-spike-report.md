# Rapport du spike CEF (tâche 0) : go / no-go

Date : 2026-12-16. Machine : macOS 27.3 (26C62), Apple Silicon arm64, Xcode installé, Rust 1.100.1.
Code du spike (jetable, hors dépôt) : `/private/tmp/claude-501/s/118261423307/scratchpad/cef-spike/spike` (peut être effacé ; les extraits utiles sont recopiés ici).

## Verdict

| Risque | Verdict | En une ligne |
|---|---|---|
| 1. WebSocket / blocage réseau | **REPLI** | `ResourceRequestHandler` bloque http/https (fetch, img, iframe, sous-cadre, worker) mais **ne voit jamais `ws:`/`wss:`**. Repli retenu : script **PAC** posé par la préférence `proxy` (modifiable à chaud), qui bloque aussi les WebSocket des pages, sous-cadres et workers. |
| 2. Plein écran dans la fenêtre | **OK** (style Alloy) | Avec le style Alloy, `requestFullscreen()` ne touche pas à la fenêtre OS ; on cache la barre d'outils dans `on_fullscreen_mode_change`. Échap doit être géré par l'app. F11 (`Window::set_fullscreen`) + vidéo + sortie vidéo : la fenêtre reste en plein écran OS. |
| 3. Vues multiples (onglets) | **OK** (style Alloy obligatoire) | `BoxLayout` vertical (barre 80 px + panneau `FillLayout` d'onglets empilés), `set_visible` pour changer d'onglet, redimensionnement et focus clavier OK. **Le style Chrome refuse plusieurs BrowserView dans une fenêtre.** Un piège de focus au démarrage, contournement trouvé. |
| 4. Build / taille / signature | **OK** | Build 34 s à froid, 24 s en release. `.app` de 343 Mo (zip 156 Mo). Lancement par `open` OK sans signature Apple ; la vérification `codesign` du paquet échoue tant qu'on n'a pas fait une signature ad hoc `codesign --force --deep -s -`. |

Aucun risque n'est `BLOQUANT`. **Décision structurante pour les tâches 4 à 6 : toutes les vues (barre d'outils et onglets) en `RuntimeStyle::ALLOY`.**

Ce qui a été observé par log ou automatisation, et ce qui ne l'a pas été, est indiqué dans chaque section. Les vérifications visuelles se limitent à deux captures d'écran (fenêtré / plein écran HTML) ; le scintillement des transitions n'a pas été évalué.

---

## 1. Installation, build, bundle (étape 1)

### Versions
- crate `cef` **158.1.1+158.0.7** (crates.io), `cef-dll-sys` 158.1.1+158.0.7.
- CEF `cef_binary_158.0.7+g8900448+chromium-158.0.8127.108_macosarm64_minimal`.
- `objc2` 0.6.5, `objc2-app-kit` 0.3.2, `objc2-foundation` 0.3.2.

### Commandes qui marchent ici
```sh
export PATH="$HOME/.cargo/bin:$PATH"
# une seule fois par version de cef (depuis une copie du dépôt cef-rs v158.1.1) :
cargo run -p export-cef-dir -- --force $HOME/.local/share/cef   # 1 min 36 s (téléchargement + extraction + compilation de l'outil)

# dans chaque shell de build :
export CEF_PATH="$HOME/.local/share/cef"
export DYLD_FALLBACK_LIBRARY_PATH="$DYLD_FALLBACK_LIBRARY_PATH:$CEF_PATH:$CEF_PATH/Chromium Embedded Framework.framework/Libraries"

# cefsimple (dans la copie du dépôt cef-rs) :
cargo run --bin bundle-cef-app -- cefsimple -o target/bundle   # 46 s, 127 crates
open target/bundle/cefsimple.app --args --url=about:blank         # fenêtre "about:blank - Chromium", 7 processus (GPU, réseau, stockage, rendu)
```
Pour un crate qui dépend de `cef` depuis crates.io, `bundle-cef-app` n'est pas disponible (binaire d'un autre crate). Le spike a son propre petit binaire `bundle` (20 lignes) qui appelle `cef::build_util::mac::{build_bundle, bundle}` :
```sh
cargo run --bin bundle -- spike target/bundle                      # debug : build_bundle() lance cargo build des 2 bins
cargo build --release --bins && cargo run --bin bundle -- spike target/bundle-release --release   # release : bundle() avec target/release
codesign --force --deep --sign - target/bundle-release/spike.app   # nécessaire pour que `codesign --verify --deep --strict` passe
open target/bundle-release/spike.app
```
`build_bundle()` ne sait faire que du **debug** (`target/debug` codé en dur) ; pour la release il faut appeler `bundle(app_path, target_dir, exe_name, helper_name, resources, BundleInfo)`.

### Cargo.toml du spike (ce qui a marché tel quel)
```toml
[[bin]]
name = "spike"
path = "src/main.rs"
[[bin]]
name = "spike_helper"
path = "src/bin/spike_helper.rs"
[[bin]]
name = "bundle"
path = "src/bin/bundle.rs"

[package.metadata.cef.bundle]
helper_name = "spike_helper"
resources_path = "resources"        # resources/mac/English.lproj/{MainMenu.xib,InfoPlist.strings} copiés de cefsimple

[dependencies]
cef = "=158.1.1"                    # features par défaut : sandbox + build-util + resources
semver = "1"                        # pour BundleInfo
objc2 = "0.6.3"
objc2-foundation = "0.3.2"
objc2-app-kit = { version = "0.3.2", default-features = false, features = ["NSApplication", "NSEvent", "NSResponder", "NSUserInterfaceValidation", "NSView", "NSWindow"] }
```
`src/mac.rs` est le `examples/cefsimple/src/mac/mod.rs` de cef-rs presque tel quel (sous-classe `NSApplication` conforme à `CefAppProtocol`, délégué qui charge `MainMenu`) ; seul `terminate:` a été rebranché sur la fermeture de la fenêtre.

### Durées et tailles
| Élément | Valeur |
|---|---|
| Archive CEF téléchargée (CDN Spotify) | 141 Mo (140 860 980 octets) |
| `$HOME/.local/share/cef` extrait | 359 Mo (framework 346 Mo) |
| Build à froid du spike (cef-dll-sys + cef + spike, CEF déjà extrait) | 34 s |
| Build release | 24 s |
| Bundle (copie du framework + 5 helpers) | moins de 2 s |
| `.app` debug / release | 347 Mo / 343 Mo (exécutable release : 756 Ko) |
| `.app` release zippé (`ditto -c -k`) | 156 Mo |
| Dossier `target/` du spike (debug + release) | 2,5 Go |

### Pièges macOS relevés
- **Signature** : exécutables et framework sont « adhoc, linker-signed ». Le `.app` se lance par `open` sans rien faire, mais `codesign --verify --deep` échoue (« code has no resources but signature indicates they must be present »). Il faut `codesign --force --deep --sign - X.app`. Le paquet signé ad hoc lance tout de même `ERROR: process_requirement.cc ... Signature validation of current process failed (-67030)` sur stderr ; ce message est sans effet. À filtrer dans le critère « aucune erreur sur stderr » de la tâche 4.
- **Quarantaine** : un build local n'a que `com.apple.provenance`, pas de quarantaine. Un zip téléchargé sera en quarantaine : le README devra expliquer `xattr -dr com.apple.quarantine "Chipper Browser.app"` (ou clic droit > Ouvrir). L'`Info.plist` généré met `LSFileQuarantineEnabled = true` (les fichiers téléchargés par l'app seront eux aussi en quarantaine).
- **Bac à sable** : la feature `sandbox` marche sans signature Apple. Les helpers tournent avec `--seatbelt-client` et `Settings.no_sandbox = 0`. Le helper doit initialiser `cef::sandbox::Sandbox` puis `LibraryLoader::new(exe, true)`, comme dans cefsimple.
- **Trousseau** : ajouter `--use-mock-keychain` dans `App::on_before_command_line_processing`, sinon une app non signée risque la boîte « Chromium Safe Storage ». Pour le produit, il faut décider : mock (pas de chiffrement des cookies) ou trousseau réel avec une invite au premier lancement.
- **Profil** : sans `root_cache_path`, CEF écrit dans `~/Library/Application Support/CEF/User Data` (cefsimple l'a créé). Le produit doit poser `Settings.root_cache_path` et `cache_path` (le second sous le premier) dans `~/Library/Application Support/Chipper Browser/`.
- **Instance unique** : un 2e lancement sur le même `root_cache_path` affiche « Opening in existing browser session. » et **`initialize()` renvoie 0**. Il faut le gérer (quitter proprement, pas `assert!`). Un lancement juste après un plantage a eu le même effet une fois.
- **cefsimple de cef-rs** : la logique `use_views` est inversée (`--use-native` *active* Views). Sans option, cefsimple crée une fenêtre native au style Chrome. À ne pas copier.
- `DYLD_FALLBACK_LIBRARY_PATH` n'est utile que pour lancer `target/debug/<bin>` hors du paquet. Dans le `.app`, `LibraryLoader` trouve le framework tout seul.

---

## 2. Risque 3 : vues multiples (étape 2) → OK, style Alloy

**Observé (log)** :
- Avec le **style Chrome** (`RuntimeStyle::DEFAULT`), ajouter un 2e BrowserView à la fenêtre donne `ERROR: browser_view_impl.cc:322] Cannot add multiple Chrome style BrowserViews`, puis un SIGSEGV (code 139) quand on touche aux vues refusées. **Une barre d'outils et des onglets en BrowserView dans une même fenêtre imposent `RuntimeStyle::ALLOY`** pour chaque BrowserView (via `BrowserViewDelegate::browser_runtime_style`) et pour la fenêtre (`WindowDelegate::window_runtime_style`).
- En Alloy (`run-tabs-alloy.log`), avec une fenêtre de 1000×700 :
  - barre d'outils `1000x80@0,0`, panneau de contenu `1000x588@0,80` (700 − 80 − 32 de barre de titre), onglet A visible `has_focus=1`, onglet B `visible=0 drawn=0`, page B `visibilityState=hidden` ;
  - frappe niveau OS (`Window::send_key_press('A')`) → `PREKEY[b2]` puis `TAB A keydown a` ;
  - bascule vers B (`set_visible` + `request_focus`) → A : `blur`, `visibility hidden` ; B : `visible`, `focus`, `resize 1000x588` ; la touche 'B' arrive dans B ;
  - `window.set_size(800x560)` → barre d'outils `800x80`, onglet `800x448`, la page voit `resize 800x448`. L'onglet caché garde son ancienne taille jusqu'à ce qu'il soit réaffiché, puis reçoit `resize 800x448` ;
  - retour sur A → la touche 'C' arrive dans A.

**Piège de focus au démarrage (observé en lançant par `open`, 3 fois sur 3)** : l'onglet caché créé en dernier prend le focus natif à sa navigation. Views dit `tab0 has_focus=1`, mais la page B cachée a `document.hasFocus()=true` et reçoit les touches. `request_focus()` seul ne corrige rien, refuser le focus dans `FocusHandler::on_set_focus` non plus. **Contournement validé (3 fois sur 3)** : dans `LoadHandler::on_load_end` (cadre principal) d'un onglet caché, faire `host.set_focus(0)` sur les onglets cachés, `toolbar.request_focus()`, puis `active.request_focus()` et `active.browser().host().set_focus(1)`. Pour changer d'onglet ensuite, `set_visible` + `request_focus` a toujours suffi.

Layout utilisé : FillLayout. Les vues cachées restent dans le panneau ; inutile de calculer les bornes à la main.
```rust
// WindowDelegate::on_window_created
let s = BoxLayoutSettings { horizontal: 0, cross_axis_alignment: AxisAlignment::STRETCH, ..Default::default() };
let layout = window.set_to_box_layout(Some(&s)).unwrap();
window.add_child_view(Some(&mut View::from(&toolbar)));      // hauteur = preferred_size() du BrowserViewDelegate (80)
let mut cv = View::from(&content);                           // content = panel_create(None).unwrap()
window.add_child_view(Some(&mut cv));
layout.set_flex_for_view(Some(&mut cv), 1);
content.set_to_fill_layout();
for (i, t) in tabs.iter().enumerate() { content.add_child_view(Some(&mut View::from(t))); t.set_visible((i == 0) as i32); }
window.show(); window.activate();

wrap_browser_view_delegate! {
    struct BvDel { pref_h: i32, style: RuntimeStyle }
    impl ViewDelegate { fn preferred_size(&self, _v: Option<&mut View>) -> Size { Size { width: 400, height: self.pref_h } } }
    impl BrowserViewDelegate { fn browser_runtime_style(&self) -> RuntimeStyle { self.style } }   // RuntimeStyle::ALLOY
}
```
Fermeture propre : `Window::close()` → `can_close` appelle `host.try_close_browser()` sur chaque vue et renvoie 1 quand toutes ont dit oui. Ensuite `on_before_close` compte les navigateurs restants et appelle `quit_message_loop()` au dernier, puis `shutdown()`. Aucune erreur dans le log.

Non testé : glisser-déposer entre vues, accessibilité, plus de 2 onglets (rien ne laisse penser que ça change).

---

## 3. Risque 1 : WebSocket / blocage réseau (étape 3) → REPLI : PAC

Banc d'essai : page locale `http://127.0.0.1:8765/block.html` et serveur « piège » Python sur `:8766` qui journalise chaque connexion HTTP et chaque poignée de main WebSocket (une ligne `TRAP-HIT` pour un hôte listé = une fuite). La page tente : `fetch`, `<img>`, `<iframe>`, `ws://` vers l'hôte listé, `wss://blocked.test` (hôte qui ne se résout pas), un WebSocket témoin vers un hôte non listé, plus un sous-cadre de même origine (`fetch` + `ws`) et un Worker dédié (`fetch` + `ws`). Hôtes listés : `localhost` et `blocked.test`, puis `trap.test` (dirigé vers 127.0.0.1 par `--host-resolver-rules`) pour le PAC, qui ignore les hôtes de bouclage.

| Mécanisme | fetch / img / iframe | sous-cadre | worker fetch | ws page | ws sous-cadre | ws worker |
|---|---|---|---|---|---|---|
| `RequestHandler::get_resource_request_handler` + `on_before_resource_load → CANCEL` | bloqué | bloqué | bloqué | **FUITE (handler jamais appelé)** | **FUITE** | **FUITE** |
| DevTools `Network.setBlockedURLs` (`urls` ou `urlPatterns`) | bloqué (`blockedReason:"inspector"`) | bloqué | bloqué | **FUITE** (`Network.webSocketCreated` puis 101) | **FUITE** | **FUITE** |
| Surcharge JS de `WebSocket` dans `on_context_created` | (sans objet) | (sans objet) | (sans objet) | bloqué (exception) | bloqué | **FUITE** (pas de contexte V8 de worker) |
| `--host-resolver-rules="MAP host ~NOTFOUND"` | bloqué | bloqué | bloqué | bloqué | bloqué | bloqué, mais **statique** (au lancement seulement) |
| **PAC via la préférence `proxy`** (`PROXY 127.0.0.1:9` pour un hôte listé, sinon `DIRECT`) | bloqué | bloqué | bloqué | **bloqué** | **bloqué** | **bloqué** |

Preuves (log) :
- Handler seul (`run-block-rrh.log`) : `BLOCK[b2] type=RT_XHR .../fetch`, `RT_IMAGE`, `RT_SUB_FRAME`, `fetch-subframe`, `fetch-worker` ; **aucune ligne `RRH-GET` pour une URL `ws:`/`wss:`**. Le piège voit `TRAP-HIT /ws Host=localhost:8766 Upgrade=websocket` (idem `/ws-subframe`, `/ws-worker`). Côté page, `fetch` donne `TypeError: Failed to fetch`, l'image `onerror`, l'iframe ne déclenche pas `onload`.
- `wss://` vers un hôte sans DNS : la page voit `ERROR` puis `CLOSE code=1006`, le handler n'est pas appelé. Une erreur DNS et un blocage sont donc indiscernables pour la page (fermeture 1006 dans les deux cas). Le message DevTools donne `net::ERR_NAME_NOT_RESOLVED`.
- PAC à chaud (`run-block-pacdyn.log`, handler désactivé pour isoler le PAC) : 1er chargement sans PAC → 9 `TRAP-HIT` ; `set_pac([trap.test, blocked.test])` puis rechargement → **seul le témoin non listé `/ws-control` touche le piège** ; la page voit `ws-listed ERROR / CLOSE 1006` en 5 ms et `worker-ws ERROR`. PAC vidé puis rechargement → tout repasse. PAC posé dans `on_context_initialized` → bloqué **dès le premier chargement**, 3 lancements sur 3.

Repli retenu pour la tâche 5 : **handler + PAC**.
1. `ResourceRequestHandler::on_before_resource_load` → `ReturnValue::CANCEL` pour http/https. Il couvre page, sous-cadres et workers, et l'erreur est franche et immédiate.
2. Script PAC reconstruit à chaque modification de `blocklist.txt` et posé par `RequestContext::set_preference("proxy", {mode:"pac_script", pac_url:"data:application/x-ns-proxy-autoconfig;base64,…"})`. Il couvre `ws`/`wss` partout (service réseau). Le nom listé n'est même pas résolu, la résolution étant confiée au « proxy ».
3. Optionnel : `--host-resolver-rules` en dur pour une liste figée.

Limites du PAC :
- Chromium contourne **toujours** le proxy pour `localhost`, `*.localhost`, `127.0.0.1` et `[::1]`. Ces hôtes ne passent pas par le PAC (pour eux, le handler couvre http mais pas ws).
- Les connexions déjà ouvertes ne sont pas coupées.
- La préférence est **persistée** dans le profil : la reposer à chaque démarrage.
- Si un service local écoute sur 127.0.0.1:9, il recevrait le CONNECT ; choisir un port fermé.

```rust
pub fn set_pac(hosts: &[String]) {           // thread UI
    let list = hosts.iter().map(|h| format!("\"{h}\"")).collect::<Vec<_>>().join(",");
    let pac = format!("function FindProxyForURL(url, host) {{ host = host.toLowerCase(); var B = [{list}]; \
        for (var i = 0; i < B.length; i++) {{ if (host == B[i] || dnsDomainIs(host, '.' + B[i])) return 'PROXY 127.0.0.1:9'; }} return 'DIRECT'; }}");
    let url = format!("data:application/x-ns-proxy-autoconfig;base64,{}", CefString::from(&base64_encode(Some(pac.as_bytes()))));
    let ctx = request_context_get_global_context().unwrap();
    let dict = dictionary_value_create().unwrap();
    dict.set_string(Some(&"mode".into()), Some(&"pac_script".into()));
    dict.set_string(Some(&"pac_url".into()), Some(&url.as_str().into()));
    let mut v = value_create().unwrap();
    v.set_dictionary(Some(&mut dict.clone()));
    let mut err = CefString::from(" ");      // PIÈGE : CefString::default() => pointeur NULL => CEF renvoie 0 sans message
    let ok = ctx.set_preference(Some(&"proxy".into()), Some(&mut v), Some(&mut err));
}
```
**Piège important de la crate `cef`** : tout paramètre de sortie `Option<&mut CefString>` initialisé avec `CefString::default()` est passé comme pointeur **NULL**. `set_preference` échouait alors (renvoyait 0) sans message pour *toutes* les préférences, même `webkit.webprefs.default_font_size`. Il faut initialiser avec `CefString::from(" ")`.

Branchement du handler :
```rust
wrap_client! { struct C; impl Client {
    fn request_handler(&self) -> Option<RequestHandler> { Some(Req::new()) }
}}
wrap_request_handler! { struct Req; impl RequestHandler {
    fn resource_request_handler(&self, _b: Option<&mut Browser>, _f: Option<&mut Frame>, _r: Option<&mut Request>,
        _nav: i32, _dl: i32, _init: Option<&CefString>, _dd: Option<&mut i32>) -> Option<ResourceRequestHandler> { Some(Rrh::new()) }
}}
wrap_resource_request_handler! { struct Rrh; impl ResourceRequestHandler {
    fn on_before_resource_load(&self, _b: Option<&mut Browser>, _f: Option<&mut Frame>, r: Option<&mut Request>, _cb: Option<&mut Callback>) -> ReturnValue {
        let url = CefString::from(&r.unwrap().url()).to_string();   // appelé sur le thread IO : état partagé thread-safe
        if is_blocked(&url) { ReturnValue::CANCEL } else { ReturnValue::CONTINUE }
    }
}}
```
Les Service Workers n'ont pas été testés ; leurs requêtes passent par le même service réseau, donc le PAC s'applique.

---

## 4. Risque 2 : plein écran dans la fenêtre (étape 4) → OK, style Alloy

Comportement documenté par CEF (`cef_display_handler.h`) et confirmé ici : « With Alloy style the client is responsible for triggering the fullscreen transition. With Chrome style the fullscreen transition will be triggered automatically. » Comme le style Chrome est de toute façon exclu par le risque 3, seul Alloy a été mesuré. Le style Chrome mono-vue n'a pas été testé.

Observé (log, `run-fs-alloy-keep.log`, `run-f11.log`, `run-f11-esc.log`) :
- **Geste utilisateur** : `BrowserHost::send_mouse_click_event` (avec `send_mouse_move_event`) sur une vue Views fenêtrée suffit, la page logue `click isTrusted userActivation=true`. `Window::send_mouse_move` + `send_mouse_events` (niveau OS) marche aussi. `Runtime.evaluate {userGesture:true}` via `send_dev_tools_message` marche aussi.
- **Entrée** : `on_fullscreen_mode_change(fullscreen=1)` avec `window.is_fullscreen=0`. On cache la barre d'outils, et la page passe de `1000x588` à `1000x668` (tout le contenu sous la barre de titre) : `content 1000x668@0,0`. La fenêtre OS **reste fenêtrée**. Une capture d'écran confirme : barre d'outils absente, onglet sur toute la zone.
- **Redimensionnement pendant la vidéo** : `set_size(820x580)` → page `820x548`, toujours en plein écran.
- **Échap** : en Alloy, **CEF ne sort pas du plein écran sur Échap**. Une frappe OS d'Échap arrive dans la page (`keydown Escape`) et la page reste `fs:true`. Correctif validé : `KeyboardHandler::on_pre_key_event`, si `windows_key_code == 27` et plein écran HTML, appeler `host.exit_fullscreen(1)` et renvoyer 1. On reçoit alors `on_fullscreen_mode_change(0)` et on réaffiche la barre d'outils.
- **`document.exitFullscreen()`** : `on_fullscreen_mode_change(0)`, barre d'outils revenue, page `820x468`.
- **F11** : `Window::set_fullscreen(1)` → `on_window_fullscreen_transition(completed=0 puis 1)`, `is_fullscreen=1`, fenêtre `2294x1441`. Clic → plein écran HTML (barre cachée, page `2294x1441`) ; Échap (gestionnaire) ou `exitFullscreen()` → barre revenue et **`is_fullscreen=1` conservé**. Un 2e Échap sans plein écran HTML ne fait pas sortir du plein écran OS.
- **Piège en sortie de F11** : après `set_fullscreen(0)`, la fenêtre reste à la taille de l'écran (`2294x1441` au lieu de `1000x700`). Correctif validé : mémoriser `window.bounds()` dans `on_window_fullscreen_transition(is_completed=0)` quand `is_fullscreen()==1`, puis `window.set_bounds(saved)` à `is_completed=1` quand `is_fullscreen()==0`. Résultat : `1000x700@120,120`.
- `BrowserHost::send_key_event` sur une vue fenêtrée n'arrive nulle part (ni `on_pre_key_event` ni la page). C'est une limite de l'automatisation, pas du produit : pour tester, utiliser `Window::send_key_press`.

Mécanisme pour la tâche 6 :
```rust
fn on_fullscreen_mode_change(&self, _b: Option<&mut Browser>, fullscreen: i32) {   // DisplayHandler, thread UI
    // Ne PAS appeler window.set_fullscreen : le plein écran HTML reste dans la fenêtre.
    toolbar.set_visible((fullscreen == 0) as i32);   // le BoxLayout donne toute la place au panneau d'onglets
    window.layout();
}
fn on_pre_key_event(&self, b: Option<&mut Browser>, e: Option<&KeyEvent>, _os: *mut u8, _sc: Option<&mut i32>) -> i32 {
    let e = e.unwrap();
    if e.type_ == KeyEventType::RAWKEYDOWN && e.windows_key_code == 27 && html_fullscreen() {
        b.and_then(|b| b.host()).unwrap().exit_fullscreen(1);
        return 1;
    }
    0
}
```
Le repli « fenêtre NSWindow native » n'a pas été nécessaire et n'a pas été testé. Non testé : fermeture ou plantage de l'onglet en plein écran (à couvrir dans la tâche 6 : réafficher la barre si l'onglet en plein écran disparaît), changement d'onglet pendant le plein écran, plein écran déclenché depuis une iframe, `<video>` réelle (le test utilise une `<div>`).

---

## 5. Noms d'API de la crate `cef` réellement utilisés

Tout vient de `use cef::*;` ; les `Impl*` sont des traits à importer (inclus dans `*`).
- Démarrage : `library_loader::LibraryLoader::new(&exe, false|true).load()`, `api_hash(sys::CEF_API_VERSION_LAST, 0)`, `args::Args::new()`, `execute_process(Some(args.as_main_args()), app, null_mut())`, `initialize(Some(..), Some(&Settings{..}), Some(&mut app), null_mut()) == 1`, `run_message_loop()`, `quit_message_loop()`, `shutdown()`.
- Macros : `wrap_app!`, `wrap_browser_process_handler!` (`on_context_initialized`, `on_before_child_process_launch`), `wrap_client!` (`display_handler`, `life_span_handler`, `request_handler`, `keyboard_handler`, `focus_handler`, `load_handler`), `wrap_display_handler!` (`on_console_message` → i32, `on_fullscreen_mode_change(browser, fullscreen: i32)`), `wrap_life_span_handler!` (`on_after_created`, `on_before_close`), `wrap_request_handler!` (`resource_request_handler(...)`, c.-à-d. `GetResourceRequestHandler`), `wrap_resource_request_handler!` (`on_before_resource_load -> ReturnValue`), `wrap_keyboard_handler!` (`on_pre_key_event`), `wrap_focus_handler!` (`on_set_focus(browser, FocusSource) -> i32`), `wrap_load_handler!` (`on_load_end`), `wrap_browser_view_delegate!` (`impl ViewDelegate { preferred_size }`, `impl BrowserViewDelegate { browser_runtime_style }`), `wrap_window_delegate!` (`impl ViewDelegate {}`, `impl PanelDelegate {}`, `impl WindowDelegate { on_window_created, on_window_destroyed, can_close, initial_bounds, window_runtime_style, on_window_fullscreen_transition(window, is_completed: i32), on_window_bounds_changed }`), `wrap_task!` (champs `Clone` ; `Rc<dyn Fn()>` convient), `wrap_dev_tools_message_observer!`, `wrap_render_process_handler!` (`on_context_created` côté helper).
- Views : `browser_view_create(client, url, settings, None, None, delegate) -> Option<BrowserView>`, `panel_create(None)`, `window_create_top_level(Some(&mut delegate))`, `View::from(&browser_view | &panel)`, `Panel::set_to_box_layout / set_to_fill_layout / add_child_view`, `BoxLayout::set_flex_for_view`, `View::set_visible / is_visible / is_drawn / bounds / set_size / set_bounds / request_focus / has_focus / convert_point_to_screen`, `Window::show / activate / close / layout / set_fullscreen / is_fullscreen / send_key_press / send_mouse_move / send_mouse_events`, `BrowserView::browser()`, `browser_view_get_for_browser(browser)`.
- Navigateur : `Browser::identifier()`, `host()`, `main_frame()`, `reload_ignore_cache()` ; `BrowserHost::try_close_browser`, `exit_fullscreen(1)`, `set_focus(i32)`, `send_mouse_click_event`, `send_dev_tools_message(&[u8])`, `add_dev_tools_message_observer -> Option<Registration>` (garder la `Registration`) ; `Frame::execute_java_script`.
- Réseau / préférences : `Request::url()` (→ `CefStringUserfree`, convertir avec `CefString::from(&x).to_string()`), `Request::resource_type()`, `request_context_get_global_context()`, `RequestContext::set_preference / can_set_preference`, `dictionary_value_create()`, `value_create()`, `base64_encode`.
- Tâches : `post_delayed_task(ThreadId::UI, Some(&mut task), ms)`, `currently_on(ThreadId::UI)`.

---

## 6. Ajustements recommandés aux tâches 4 à 6

- **Tâche 4** : forcer `RuntimeStyle::ALLOY` (fenêtre + toutes les BrowserView). Pour le bundle, prévoir un petit binaire `bundle` qui appelle `cef::build_util::mac::bundle()` (release) plus `codesign --force --deep -s -`. Poser `root_cache_path`/`cache_path`, gérer `initialize()==0` (instance déjà ouverte) et ajouter `--use-mock-keychain` (ou documenter l'invite du trousseau). Ajouter le contournement de focus au démarrage (section 2). Dans le critère « aucune erreur sur stderr », ignorer la ligne `process_requirement.cc` du paquet signé ad hoc. Si le pont UI passe par le `MessageRouter`, le helper doit recevoir une `App` avec `render_process_handler` : déjà fait dans le spike, `execute_process(.., Some(&mut app), ..)` côté helper.
- **Tâche 5** : le blocage `ws`/`wss` ne peut pas reposer sur `ResourceRequestHandler`. Ajouter `pac.rs` (génération du PAC depuis la liste + `set_preference("proxy")` à chaque changement et au démarrage) en plus du handler http/https. Les hôtes de bouclage échappent au PAC (sans conséquence pour une liste de domaines publics). Le moteur `adblock` reste sur le handler (http/https).
- **Tâche 6** : pas de `Window::set_fullscreen` pour le plein écran HTML. Cacher et réafficher la barre d'outils dans `on_fullscreen_mode_change`, gérer Échap soi-même (`on_pre_key_event` → `exit_fullscreen(1)`) et restaurer les bornes de la fenêtre après la sortie de F11 (`on_window_fullscreen_transition`). Pour le banc d'essai, `send_mouse_click_event` fournit un vrai geste utilisateur, et `Window::send_key_press` simule Échap.
- **Tâche 8** : taille attendue d'environ 345 Mo pour le `.app`, environ 156 Mo zippé. Le README doit documenter la quarantaine et la signature ad hoc.
