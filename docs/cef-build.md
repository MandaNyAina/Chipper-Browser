> **Documentation de l’implémentation Rust + CEF** (dossier `crates/`), conservée telle quelle.
> L’application livrée aujourd’hui est celle du dossier `electron/` : voir le [README principal](../README.md).
> Le build CEF précompilé n’a pas les codecs H.264/AAC, d’où le passage à Electron.

# Chipper Browser

Un navigateur macOS minimal, écrit en Rust sur Chromium (CEF, mode Alloy). Il fait peu de choses, mais les fait sans compromis :

- une **liste de blocage personnelle** (un fichier texte, éditable aussi depuis la page `chipper://blocklist`) ;
- un **bloqueur de publicités** (EasyList + EasyPrivacy) actif dès le premier chargement ;
- des **onglets**, des **favoris**, un plein écran qui se comporte comme on l'attend ;
- une **page d'accueil** (`chipper://home`) avec une zone de texte unique : rechercher sur le web ou poser une question à Claude ;
- **aucun historique, aucun gestionnaire de mots de passe**, aucune synchronisation, aucune télémétrie : en dehors des pages que vous visitez, la seule requête sortante du navigateur est le rafraîchissement des listes de publicités.

Le dépôt contient deux crates :

- `crates/chipper-core` : la logique pure et testée (liste de blocage, moteur de publicités, adresses, permissions, popups, favoris, plein écran, PAC) ;
- `crates/chipper-app` : l'application CEF (fenêtre, onglets, interface, schéma `chipper://`, outil de paquet `bundle`).

Cette branche remplace l'ancienne version Electron (toujours disponible sur la branche `feat/shiper-browser`).

## Prérequis

- macOS sur Apple Silicon (seule plate-forme construite et testée, macOS 27.3 / arm64), macOS 11 minimum d'après l'`Info.plist`.
- Les outils en ligne de commande Xcode (`xcode-select --install`).
- Rust via [rustup](https://rustup.rs) (testé avec rustc 1.100.1, édition 2024).
- `cmake` et `ninja` (par exemple `brew install cmake ninja`) : le script de build de `cef-dll-sys` compile le wrapper C++ de CEF avec CMake et le générateur Ninja.
- Les binaires CEF (environ 300 Mo, `cef_binary_158.0.7+…_macosarm64_minimal`) : le script de build les télécharge tout seul. Pour ne les télécharger **qu'une fois** et non à chaque profil de build, pointez `CEF_PATH` vers un dossier permanent. Le chemin habituel de ce projet est `~/.local/share/cef` ; s'il n'existe pas, le premier build le crée et y télécharge CEF :

```sh
export PATH="$HOME/.cargo/bin:$PATH"
export CEF_PATH="$HOME/.local/share/cef"
```

Le `Makefile` exporte déjà `CEF_PATH` (valeur par défaut `~/.local/share/cef`).

## Construire, lancer, tester

```sh
make bundle   # build release + « Chipper Browser.app » + signature ad hoc
make run      # make bundle, puis open de l'app
make dist     # make bundle, puis dist/Chipper-Browser.zip (ditto -c -k --keepParent)
make test     # cargo test --workspace
make lint     # cargo fmt --check + cargo clippy --workspace --all-targets -- -D warnings
make icon     # régénère l'icône (python3 + sips + iconutil) ; le résultat est versionné
```

Le paquet est produit dans `target/bundle-release/Chipper Browser.app`. `make bundle` enchaîne :

1. `cargo build --release -p chipper-app --bins` (binaires `chipper` et `chipper_helper`) ;
2. `cargo run --release -p chipper-app --bin bundle -- --release` (outil `bundle` : arborescence `.app`, 5 applications d'aide, `Info.plist` nom « Chipper Browser », identifiant `com.chipper.browser`, icône, nib du menu) ;
3. `codesign --force --deep -s -` (signature ad hoc ; sans elle `codesign --verify --deep --strict` échoue).

Taille mesurée sur ce dépôt : le `.app` fait environ 354 Mo sur disque (`du -sh`, 362 012 Kio) et `dist/Chipper-Browser.zip` environ 159 Mo (159 382 419 octets, soit 152 Mio).

Pour lancer le binaire de développement sans paquet (build debug), CEF doit trouver ses bibliothèques :

```sh
export DYLD_FALLBACK_LIBRARY_PATH="$CEF_PATH:$CEF_PATH/Chromium Embedded Framework.framework/Libraries"
```

`cargo test --workspace` n'en a pas besoin (vérifié). Le build debug embarque en plus un banc d'essai de bout en bout (`CHIPPER_SELFTEST`), absent du paquet release.

## Où sont les données

Tout est dans `~/Library/Application Support/Chipper Browser/` :

| Chemin | Contenu |
|---|---|
| `blocklist.txt` | votre liste de blocage (voir ci-dessous) |
| `bookmarks.json` | les favoris : un tableau JSON de `{"title","url"}`, écrit de façon atomique ; un fichier illisible est d'abord renommé en `bookmarks.json.bak` (puis `.bak.1`, `.bak.2`…) |
| `adblock/lists.txt` | EasyList + EasyPrivacy téléchargées (sa date de modification est la date du téléchargement) |
| `adblock/engine.bin` | moteur de publicités sérialisé (copie plus rapide à charger de `lists.txt`) |
| `Profile/`, `Default/`, `Local State`, … | le profil Chromium (cookies, cache, stockage des sites) |

Supprimer `adblock/` force un nouveau téléchargement ; supprimer le dossier entier remet le navigateur à zéro.

**Migration depuis « Shiper Browser »** : le produit s'appelait avant « Shiper Browser » et son dossier `~/Library/Application Support/Shiper Browser/`. Au démarrage, si cet ancien dossier existe et que `Chipper Browser/` n'existe pas, il est **renommé** en `Chipper Browser/` (une seule fois ; liste de blocage, favoris et caches sont conservés). Si le renommage échoue (droits, verrou), le dossier **ancien** est utilisé tel quel pour cette session (le nouveau n'est pas créé, donc votre liste de blocage reste active), un message s'affiche dans la barre d'outils et le renommage est retenté au lancement suivant. Si le nouveau dossier existe mais est vide (reste d'un échec d'une version précédente), l'ancien est aussi renommé à sa place. Si les deux contiennent des données, rien n'est déplacé ni supprimé : le nouveau dossier est utilisé, l'ancien reste intact et un message est écrit sur stderr. Fermez l'ancienne application avant de lancer la nouvelle. Les variables d'environnement ont suivi le nouveau nom : `SHIPER_NO_ADLIST_FETCH` devient `CHIPPER_NO_ADLIST_FETCH` (et `SHIPER_SELFTEST*` devient `CHIPPER_SELFTEST*`).

Le dossier de données et le dossier `Profile/` sont créés en mode `0700` (et resserrés à chaque démarrage si une ancienne version les avait laissés en `0755`) ; `blocklist.txt`, `bookmarks.json` et les fichiers de `adblock/` sont écrits en `0600`. Un fichier laissé en `0644` par une version antérieure garde ce mode jusqu'à sa prochaine réécriture, mais le dossier `0700` empêche déjà les autres utilisateurs d'y accéder.

Les restes du spike de faisabilité, `~/Library/Application Support/CEF/User Data`, ne sont plus utilisés : vous pouvez supprimer ce dossier.

## La liste de blocage (`blocklist.txt`)

Un motif par ligne :

```
# commentaire
ads.example.com
tracker.example.org/pixel
#off cdn.exemple.net
```

- Une ligne qui commence par `#` est un commentaire.
- Une ligne `#off <motif>` est un motif **désactivé** : il reste dans le fichier mais ne bloque plus (c'est ce que fait l'interrupteur de la page `chipper://blocklist`).
- Un motif est un nom d'hôte (`ads.example.com`) ou un hôte avec chemin (`example.com/ads`). Un motif d'hôte couvre l'hôte **et tous ses sous-domaines** ; `notevil.com` ne correspond pas à `evil.com`. Un motif avec chemin correspond au chemin exact ou à une suite à la frontière d'un segment.
- Si une même ligne existe à la fois active et en `#off` (le même motif après normalisation), c'est la ligne **active** qui l'emporte : le motif bloque.
- Vous pouvez coller une URL complète : elle est normalisée (schéma `http`, `https`, `ws`, `wss` seulement ; identifiants, port, requête, fragment, `www.` initiaux, `*.` initial et point final retirés ; hôte en minuscules et en punycode). Tout autre schéma est refusé.
- L'effet est immédiat : le fichier est lu au démarrage, puis la page `chipper://blocklist` (bouton bouclier de la barre d'outils, ou saisie de `chipper://blocklist` dans l'adresse) modifie la liste et la réécrit de façon atomique, ligne par ligne. Les onglets qui affichent une adresse désormais listée sont fermés.
- La liste est **prioritaire** sur le moteur de publicités. Une navigation vers une adresse listée est refusée avec un message dans la barre d'adresse ; une popup qui cible une adresse listée ne s'ouvre pas.
- Fail-closed : si `blocklist.txt` est illisible ou n'est pas de l'UTF-8 valide, les motifs lus restent appliqués, mais les modifications sont verrouillées (la page affiche pourquoi) pour ne pas écraser le fichier.

Éditer le fichier à la main est possible **navigateur fermé** : il ne le relit qu'au démarrage (aucune surveillance du fichier). Ne le modifiez pas pendant qu'il tourne : la modification suivante faite depuis la page réécrit le fichier à partir de la liste en mémoire et écraserait votre édition.

## Page d'accueil (`chipper://home`)

Chaque nouvel onglet (onglet de démarrage, bouton « + » de la barre d'outils, onglet qui remplace le dernier onglet fermé) s'ouvre sur `chipper://home`, et non plus sur `about:blank`. Les onglets ouverts par une page (popups, `target=_blank`) gardent leur adresse demandée, `about:blank` compris : leurs règles n'ont pas changé. Dans la barre d'outils, l'onglet s'appelle « New tab », son icône est le logo, la barre d'adresse reste **vide** (texte d'invite « Search or enter address », jamais `chipper://home`) et l'étoile des favoris est désactivée. On peut aussi y revenir en tapant `chipper://home`, avec précédent / suivant / recharger.

La page montre le logo (l'oiseau et le bouclier, sans les mots, qui seraient invisibles en thème clair), le nom, puis **une seule zone de texte** (jusqu'à 4000 caractères, qui grandit jusqu'à 6 lignes) et un sélecteur **Search | Ask** :

- **Search** : le texte est cherché avec le moteur par défaut du navigateur (DuckDuckGo, le même que la barre d'adresse). `Entrée` valide ; la zone reste sur une seule ligne.
- **Ask** : le texte est envoyé comme question (prompt) à Claude en ouvrant `https://claude.ai/new?q=<texte encodé>` **dans cet onglet**. `Entrée` envoie, `Maj+Entrée` ajoute une ligne. **Le texte n'est envoyé à claude.ai que lorsque vous validez** (`Entrée` ou la flèche) : rien ne part pendant la frappe, et la page n'a aucun accès au réseau. C'est une décision de produit : l'adresse de destination est une constante unique, `ASK_BASE_URL` dans `crates/chipper-core/src/home.rs`, que le propriétaire peut changer.

Si le texte, une fois encodé, dépasse 7000 octets (texte non latin, émojis), il est coupé à une limite de caractère pour que l'adresse reste acceptée par les serveurs. Un texte vide ne fait rien (la zone tremble légèrement). Les touches `←` `→` du sélecteur changent de mode. L'adresse ouverte est toujours calculée côté Rust à partir du mode et du texte (la page n'envoie jamais d'URL), puis chargée par le chemin normal : la liste de blocage, le bloqueur de publicités et le PAC s'appliquent. Si la destination (moteur de recherche ou `claude.ai`) est dans votre liste, la navigation est refusée comme n'importe quelle autre (un message dans la barre d'adresse) et la page d'accueil reste affichée.

Sécurité : la page n'a accès qu'à une seule opération, `home.go {mode, texte}`. Elle n'obtient ce droit que dans un onglet que le navigateur a lui-même ouvert sur cette page (identité du navigateur, URL principale exactement `chipper://home`, trame principale) ; une page web ne peut ni la charger ni l'inclure, et un onglet qui la quitte perd aussitôt ce droit. La barre d'outils, la page de blocage et les pages web ne peuvent pas appeler `home.go`, et la page d'accueil ne peut appeler aucune autre opération. La page est servie avec la même politique CSP stricte que les autres pages internes (aucun script ou style en ligne, `img-src 'self'`).

## Raccourcis

Le navigateur n'a volontairement presque pas de raccourcis propres. Ceux qui sont gérés par le code :

| Raccourci | Effet |
|---|---|
| `F11` (sans modificateur) | plein écran macOS de la fenêtre (bascule) |
| `Ctrl+Cmd+F` | idem |
| `Échap` | quitte le plein écran **HTML** d'une page (vidéo, `requestFullscreen()`) ; ne quitte jamais le plein écran macOS |
| `Cmd+Q` | quitte (fermeture ordonnée) |
| `Cmd+T` | ouvre un nouvel onglet sur la page d'accueil, comme le bouton « + » |
| `Cmd+W` | ferme l'**onglet actif**, comme la croix de l'onglet ; sur le dernier onglet, il en ouvre un nouveau (page d'accueil) à la place. Il ne ferme jamais la fenêtre et ne quitte pas l'application (le bouton rouge de la fenêtre et `Cmd+Q` quittent). Marche quelle que soit la vue qui a le clavier (page ou barre d'outils) ; l'entrée « Close Tab » du menu Fichier fait la même chose |
| `Cmd+H`, `Cmd+Option+H`, `Cmd+M` | masquer, masquer les autres, réduire |
| `Cmd+C`, `Cmd+X`, `Cmd+V`, `Cmd+A`, `Cmd+Z`, `Cmd+Maj+Z` | menu Édition standard |

Dans la barre d'onglets : flèches gauche et droite, `Début` et `Fin` déplacent la sélection, `Entrée` ou `Espace` active l'onglet, `Suppr` ou `Retour arrière` le ferme, un clic du milieu le ferme. La barre d'onglets est mise à jour **par onglet** : un titre, une adresse ou un état de chargement ne modifie que le nœud de cet onglet (aucun onglet n'est recréé, donc ni scintillement, ni perte de la position de défilement, du survol ou du focus clavier, et une rafale d'événements d'un chargement de page est regroupée en une mise à jour par image). Dans la barre d'adresse : `Entrée` ouvre, `Échap` rétablit l'adresse courante.

Il n'y a **pas** de `Cmd+L`, `Cmd+R`, `Cmd+[` ni d'autre raccourci d'onglet que `Cmd+T` et `Cmd+W` : tout passe par la barre d'outils. Les autres entrées du menu de l'application viennent du modèle de menu de CEF et ne sont pas reliées à des actions du navigateur : Ouvrir, Enregistrer ou Imprimer, mais aussi « Nouveau » (`Cmd+N`) et « Rechercher » (`Cmd+F`, `Cmd+G`) existent dans les menus et **ne font rien**.

Dans la barre d'adresse : une adresse avec schéma `http(s)://` est ouverte telle quelle ; `localhost` ou une IPv4 reçoit `http://` ; un texte sans espace contenant un point reçoit `https://` ; tout le reste est une recherche DuckDuckGo. Les schémas `javascript:`, `file:`, `data:`, `chrome:`, `devtools:`… ne sont jamais chargés (ils deviennent une recherche).

## Fenêtre

La fenêtre n'a pas de barre de titre à part (comme Chrome, Arc ou Safari) : la rangée d'onglets est tout en haut et les trois boutons de la fenêtre (rouge, jaune, vert) flottent à gauche de cette rangée, centrés sur sa ligne médiane (comme les onglets, dont l'actif est une pastille flottante), et elle leur laisse la place (les onglets ne passent jamais dessous). Le titre de la fenêtre reste défini (Mission Control, accessibilité) mais n'est pas dessiné.

- **Déplacer la fenêtre** : glissez la zone vide de la rangée d'onglets (à droite des onglets et du bouton +, et à gauche des onglets, sous les boutons). Les onglets, le bouton +, les boutons et la barre d'adresse ne déplacent pas la fenêtre. Un double-clic sur la zone vide agrandit ou réduit la fenêtre selon le réglage système.
- **Plein écran d'une page** : les trois boutons sont masqués avec la barre d'outils (rien ne flotte sur la vidéo) et reviennent à la sortie.
- **Plein écran macOS** : macOS gère les boutons ; la rangée d'onglets ne leur réserve plus de place.

## Plein écran

- **Plein écran d'une page** (bouton plein écran d'un lecteur vidéo, `element.requestFullscreen()`, y compris depuis une `<iframe allow="fullscreen">` d'un autre domaine) : seul le contenu de la fenêtre change. La barre d'outils est masquée et la page remplit la fenêtre ; **la fenêtre ne passe pas en plein écran macOS**. `Échap` ou le retour de la page rétablit la barre d'outils.
- **Notice « Press Esc to exit full screen »** : quand une page passe en plein écran dans la fenêtre (la barre d'outils disparaît), le navigateur affiche pendant 3 secondes, en haut au centre, ce message natif (en anglais, comme le reste de l'interface). C'est une vue de la fenêtre séparée de la page, au-dessus d'elle : une page ne peut ni la recouvrir ni la retirer, ce qui limite le risque qu'elle dessine une fausse barre de navigateur. Elle disparaît aussi tout de suite à la sortie du plein écran (`Échap`, changement ou fermeture d'onglet) et réapparaît à chaque nouvelle entrée.
- **Plein écran macOS** : `F11`, `Ctrl+Cmd+F` ou le bouton plein écran de la barre d'outils. En le quittant, la fenêtre retrouve la taille qu'elle avait avant. Le bouton vert de la fenêtre est traité comme votre propre demande (pas annulé), mais voir « Limites connues ».

## Permissions et popups

Politique **tout est refusé sauf** :

- autorisés : le plein écran (par le chemin de la page décrit plus haut), l'écriture « sanitisée » dans le presse-papiers (copier depuis une page, sans invite) et le verrouillage du pointeur (jeux, éditeurs 3D) ;
- refusés, sans invite, silencieusement : caméra, microphone, capture d'écran, géolocalisation, notifications, lecture du presse-papiers, MIDI, capteurs, accès au système de fichiers, installation d'applications web, tout autre type et tout type inconnu.

**Appareils et langues.** Sans autorisation (qui n'est jamais donnée), `navigator.mediaDevices.enumerateDevices()` ne révèle ni nom, ni identifiant, ni la liste réelle des appareils : au plus une entrée vide par type (`audioinput`, `videoinput`, `audiooutput`), comme Chromium avant une autorisation. Sans cela, le runtime Alloy de CEF donnait à toute page le nom de chaque micro et caméra (y compris ceux d'un iPhone voisin) ; réglé côté rendu par un petit script (`crates/chipper-app/src/media_devices_shim.js`) injecté dans chaque cadre avant les scripts de la page, car CEF 158 n'offre pas de réglage qui change cela dans le processus navigateur (le réglage de contenu micro/caméra est accepté mais sans effet sur l'énumération, mesuré). Limite : c'est une surcharge côté page, qu'une page déterminée peut détecter. Les en-têtes `Accept-Language` et `navigator.languages` suivent les **langues préférées de macOS** (Réglages Système, normalisées en `fr-FR,fr,en-US,en`, six entrées au plus), ou `en-US,en` si macOS n'en donne aucune. Le User-Agent reste celui de Chromium intégré (`Chrome/158.0.0.0`, marques `Chromium` et `Not.A/Brand`, jamais « Google Chrome ») ; ni matériel ni version ne sont falsifiés.

Les **popups** (`window.open`, `target=_blank`, Cmd+clic) n'ouvrent jamais de fenêtre native : une popup autorisée devient un **onglet ouvert en arrière-plan** (il ne prend ni le focus ni l'onglet actif ; vous passez dessus quand vous voulez). Elle est refusée :

- si elle ne vient pas d'un geste de l'utilisateur ;
- si sa cible est dans votre liste de blocage ;
- si sa cible est une publicité pour le moteur de publicités (voir plus bas) ;
- si ce n'est pas du http(s) : **une cible vide ou `about:blank` est refusée**. Les scripts publicitaires ouvrent `window.open('')` puis écrivent dans la fenêtre obtenue ; comme notre `window.open` renvoie `null` (voir « Limites connues »), cet onglet resterait blanc pour toujours ;
- **au-delà d'une popup par action réelle** : chaque clic ou appui de touche réel de l'utilisateur (compté dans l'application, une page ne peut pas le fabriquer) donne droit à une popup par onglet source. Chromium garde l'activation d'un clic environ 5 secondes et chaque `window.open` du même gestionnaire, immédiat ou retardé par un minuteur, la voit ; sans ce compte un seul clic ouvrait jusqu'à 5 onglets, puis 3 avec un minuteur. Trois Cmd+clics en une seconde ouvrent donc trois onglets, et il n'y a plus de plafond par période.

Les popups refusées parce qu'elles sont listées ou publicitaires ne consomment pas l'action et ne montrent aucun message.

**`$popup` et `$document`.** Le moteur de publicités (crate `adblock`, qui n'a pas de type de requête « popup ») n'appliquait aucune règle `$popup` ni `$document` : EasyList en compte près de 2 800 (par exemple `||omg10.com^$popup`). Au chargement des listes, un **second moteur « popup »** est donc construit à partir des mêmes listes : seules les règles qui portent `$popup`, `$document` (ou `$all`) y sont gardées, l'option est remplacée par `$document` et les options de contexte (`$third-party`, `$domain=...`, `$denyallow=`, `$important`, `$match-case`) sont conservées ; une règle avec une autre option (type de ressource, `$csp=`, `$redirect=`...) est écartée, et les exceptions `@@` sont traitées de la même façon. Ce moteur ne sert qu'aux **cibles de popup** et aux **navigations de premier niveau d'un onglet ouvert par une page** (l'adresse de la page d'origine est la source, donc `$third-party` et `$domain=` fonctionnent) ; il ne bloque jamais une navigation que vous tapez, un lien sur lequel vous cliquez dans l'onglet (dès que vous êtes passé sur l'onglet, plus rien n'y est vérifié) ni une sous-ressource, et les règles `$popup` ne bloquent donc pas les scripts de leur hôte (`crates/chipper-core/src/adblock.rs`, `popup_rules`).

**Règles d'hôte simples.** Une règle `||hôte^` sans type (par exemple `||mybestcpm.com^`) est aussi gardée par le moteur « popup » (avec ses options de contexte et ses exceptions `@@`) : uBlock et AdGuard l'appliquent aux documents, et plusieurs hôtes de publicité n'ont que cette règle. Un lien sur lequel vous cliquez reste exempté.

**Redirection de l'onglet (« tab-under »).** Une boucle publicitaire tente d'abord une popup (refusée), puis, quelques secondes plus tard, envoie l'onglet principal vers l'annonceur, sur un hôte différent à chaque chargement. Pour une navigation de premier niveau lancée par la page (lien ou script, ni redirection serveur, ni adresse tapée, barre d'outils, précédent / suivant, recharger, favori ou accueil), l'application l'annule dans deux cas : (1) la cible est un hôte que le moteur « popup » liste (règle de document ou règle `||hôte^` simple) ; (2) elle change de site dans les 10 secondes qui suivent une popup publicitaire refusée de cet onglet. Un geste n'y change rien tant qu'aucun nouveau clic réel n'a eu lieu depuis la popup refusée (le minuteur de la boucle tourne dans l'activation du même clic) ; un clic réel ultérieur sur un lien passe. Les sauts légitimes d'une page (une connexion SSO au chargement) restent permis : la règle (2) ne vaut qu'après une popup refusée. Le même message, limité à un par 5 secondes, est affiché (`crates/chipper-app/src/handlers/tab_under.rs`).

**Règles de regex.** Le moteur n'accepte pas les regex à anticipation ou à référence arrière (une vingtaine dans les listes AdGuard, dont la règle du chargeur de fss.lol) et une seule règle de ce genre désactivait en silence les autres regex de son groupe. Chaque règle `/regex/` est donc compilée seule avant la construction des moteurs ; celles qui échouent sont écartées, comptées, journalisées sur une ligne et le nombre s'affiche dans la section des listes de la page de blocage. Option non faite : les évaluer avec `fancy-regex` comme second étage.

Un onglet ouvert par une page (popup, `target=_blank`, clic du milieu) et que vous n'avez pas encore navigué vous-même est **fermé** si sa navigation est bloquée parce qu'elle va vers une adresse listée, même après avoir chargé une page intermédiaire (un raccourcisseur de liens qui redirige par script ou par `<meta refresh>`, technique de « pop-under ») ; le focus revient alors à l'onglet d'origine s'il existe encore et si l'onglet fermé était au premier plan (une popup s'ouvre en arrière-plan : c'est le cas quand vous êtes passé dessus, ou quand vous la fermez vous-même ; fermer un onglet en arrière-plan ne change jamais l'onglet actif). Dès que vous naviguez vous-même dans cet onglet (barre d'adresse, précédent, suivant, recharger), une redirection bloquée n'affiche plus qu'un message et l'onglet reste. Un clic sur un lien de la popup ne compte pas comme une navigation de votre part.

## Listes de publicités

- Une liste de départ est **embarquée** dans le binaire (`crates/chipper-app/resources/seed-filters.txt`) : les publicités les plus courantes sont bloquées dès la première requête, même hors ligne.
- Au démarrage, si les listes en cache manquent ou ont plus de **7 jours**, six listes sont téléchargées par un fil d'arrière-plan, puis le moteur est remplacé à chaud :

  | liste | adresse |
  |---|---|
  | EasyList | `https://easylist.to/easylist/easylist.txt` |
  | EasyPrivacy | `https://easylist.to/easylist/easyprivacy.txt` |
  | AdGuard Base (filtre 2) | `https://filters.adtidy.org/extension/ublock/filters/2.txt` |
  | AdGuard French (filtre 16) | `https://filters.adtidy.org/extension/ublock/filters/16.txt` |
  | AdGuard Popups (filtre 19) | `https://filters.adtidy.org/extension/ublock/filters/19.txt` |
  | AdGuard Tracking Protection (filtre 3) | `https://filters.adtidy.org/extension/ublock/filters/3.txt` |

  Les quatre listes AdGuard sont la variante **compatible uBlock** (`/extension/ublock/`) ; leurs adresses et numéros viennent des métadonnées publiées par AdGuard (`https://filters.adtidy.org/extension/ublock/filters.json`, relevées le 17/12/2026). L'extension AdGuard elle-même ne peut pas être chargée : CEF 158 n'a plus d'API d'extensions en style Alloy. La liste AdGuard Base contient déjà EasyList ; EasyList reste séparée pour qu'un téléchargement raté de la liste AdGuard laisse au moins ces règles.
- **Chaque liste est téléchargée, validée et mise en cache séparément** (`adblock/lists/<id>.txt`). Une liste qui échoue (réseau, réponse qui n'est pas une liste, trop peu de règles) est laissée de côté, **les autres s'appliquent quand même**, et la liste en échec est retentée plus tard (1, 5 puis 30 minutes) ; si elle avait une copie en cache, cette copie reste utilisée. La page `chipper://blocklist` affiche sous votre liste la **liste des filtres publics** et leur état (Active, Failed, Waiting, Not downloaded), leur taille et la date de la dernière copie.
- **Licence : les listes ne sont jamais embarquées ni redistribuées.** Les listes AdGuard sont sous GPL-3.0 (le dépôt `AdguardFilters` ; EasyList : CC BY-SA 3.0 / GPL-3.0) : elles sont téléchargées sur la machine de l'utilisateur au moment de l'exécution, depuis les serveurs de leurs auteurs, et seule la petite liste de départ écrite à la main (`seed-filters.txt`) fait partie du binaire. Le projet ne doit donc pas les copier dans le dépôt ni dans le `.app` ; le volume est d'environ 30 Mo par semaine pour les six listes (AdGuard Tracking Protection fait 19 Mo à elle seule, et le moteur compilé occupe environ 40 Mo de cache et de mémoire).
- Le moteur « popup » (`$popup` / `$document`, voir « Permissions et popups ») est construit à partir de ces mêmes listes. Les règles d'AdGuard Popups qui sont des règles cosmétiques ou des scripts (`##`, `#%#`, `##+js(...)`) ne sont **pas** appliquées : le moteur ne filtre que les requêtes réseau.
- `CHIPPER_NO_ADLIST_FETCH=1` désactive le téléchargement (la liste en cache ou celle de départ reste utilisée), par exemple :

```sh
CHIPPER_NO_ADLIST_FETCH=1 open -n "target/bundle-release/Chipper Browser.app"
```

Le moteur ne bloque jamais le document principal d'une page, seulement ses sous-ressources (comme une extension de blocage). La liste personnelle, elle, bloque aussi les pages.

## Favoris

L'étoile de la barre d'adresse ajoute ou retire la page courante (pages http(s) seulement). Le bouton Favoris ouvre un menu natif : un clic ouvre le favori dans l'onglet courant, un sous-menu « Remove Bookmark » en supprime.

## Application non signée

L'application n'est signée qu'ad hoc : elle n'est pas notariée par Apple. Après une copie reçue par le réseau (le zip), macOS la met en quarantaine et refuse de l'ouvrir. Au choix :

- Réglages Système → Confidentialité et sécurité, descendre jusqu'au message sur « Chipper Browser », puis « Ouvrir quand même » ;
- ou retirer la quarantaine :

```sh
xattr -dr com.apple.quarantine "Chipper Browser.app"
```

Une app construite sur place par `make bundle` n'est pas en quarantaine.

## Limites connues

Ce que le navigateur ne fait pas, ou fait autrement :

- **Pas d'historique** et **pas de gestionnaire de mots de passe** (ni remplissage automatique de comptes, ni synchronisation).
- **Seul macOS Apple Silicon est construit et testé.** Aucun autre OS ni Intel.
- **Interface en anglais** (barre d'outils, page d'accueil, page de blocage, notifications) ; seul ce README est en français.
- **Cookies non chiffrés par le trousseau** : l'application n'étant pas signée, elle démarre avec `--use-mock-keychain` pour éviter l'invite « Chromium Safe Storage ». Les cookies et les données du profil ne sont donc pas protégés par une clé du trousseau macOS.
- **Fermer un onglet est forcé** : `close_browser(1)` ne déclenche pas `beforeunload`. Une page ne peut donc pas vous demander « Quitter le site ? » avant la fermeture de son onglet.
- **Pas de mise à jour de composants ni de réseau d'arrière-plan** : `--disable-component-update` et `--disable-background-networking` sont actifs. Conséquence : la liste de révocation CRLSet, les journaux Certificate Transparency et le magasin de racines restent **figés** à la version livrée avec CEF. Il faut donc **mettre à jour régulièrement la version épinglée de CEF** (`cef = "=158.1.1"` dans `crates/chipper-app/Cargo.toml`). Mini-liste pour monter de version :
  1. changer la version épinglée (et le `CEF_PATH` / archive CEF correspondant), `cargo build` ;
  2. revérifier dans `crates/chipper-app/src/app.rs` les 5 noms de `DISABLED_FEATURES` (`NetworkErrorLogging`, `Reporting`, `NetworkTimeServiceQuerying`, `AimServerEligibilityEnabled`, `AimEnabled`) : un nom qui change ou disparaît réactive silencieusement du trafic ;
  3. faire un contrôle « net-log au repos » : lancer l'app sur un profil neuf avec `--log-net-log=<fichier>` sans rien ouvrir et vérifier qu'il n'y a **aucune** requête (les nouvelles fonctions de Chromium en ajoutent à chaque version) ;
  4. relancer `make lint`, `make test` et, en debug, le banc d'essai de bout en bout.
- **Widevine (DRM) ne s'installe pas** (mise à jour de composants coupée, application non signée) : les vidéos protégées (Netflix, Disney+, une partie de Prime Video…) ne se lisent pas.
- **Les appels WebRTC en UDP direct ne marchent pas** : `webrtc-ip-handling-policy=disable_non_proxied_udp` interdit STUN/TURN en UDP direct, qui contournerait le PAC et la liste de blocage. La plupart des appels audio/vidéo pair à pair sans relais TCP/TLS échouent.
- **La vidéo H.264/AAC (mp4) ne se lit pas.** Le CEF précompilé est construit avec `proprietary_codecs=false` : VP8, VP9, AV1 et Opus fonctionnent, H.264 et AAC non. YouTube s'en sort le plus souvent (VP9/AV1), mais des vidéos mp4 ou HLS (X, Instagram, Vimeo…) peuvent échouer. La solution est de compiler CEF depuis les sources avec `proprietary_codecs=true ffmpeg_branding=Chrome`, ce qui a des **implications de licence de brevets** (H.264/AAC) à régler avant toute distribution.
- **WebSockets et liste de blocage** : `ws://` et `wss://` sont bloqués par un script PAC qui ne voit que des hôtes. Donc : un motif `hôte/chemin` ne bloque que le HTTP(S), pas les WebSockets ; `localhost`, `*.localhost`, `127.0.0.1` et `[::1]` contournent toujours le PAC (Chromium), leurs WebSockets ne sont pas bloquées ; les motifs IPv6 sont aussi limités au HTTP(S). La page `chipper://blocklist` marque ces motifs « HTTP only ».
- **Les connexions déjà ouvertes** (un WebSocket établi) ne sont pas coupées quand on ajoute un motif : seules les nouvelles connexions sont refusées.
- **Le proxy système est ignoré** : le PAC de blocage est posé dans le contexte de requêtes, et Chromium n'utilise alors plus les réglages de proxy de macOS.
- **Service workers et shared workers** s'exécutent dans le contexte de requêtes de l'onglet qui les a créés (ils sont soumis à la même liste). Si ce contexte propre à l'onglet ne peut pas être créé, l'onglet **n'est pas ouvert** (message « Could not open the tab safely. » et ligne dans la sortie d'erreur) plutôt que de retomber sur le contexte global, où ces workers échapperaient aux vérifications.
- **Pas de téléchargements** : les téléchargements sont annulés silencieusement, sans boîte de dialogue ni message.
- **`window.open` ne relie pas la popup à la page d'origine** : l'onglet ouvert n'a pas de `window.opener` et `window.open()` retourne `null`. Les connexions par popup (OAuth, 3-D Secure…) qui rendent la main à la page d'origine ne fonctionnent donc pas.
- **Toute popup s'ouvre en arrière-plan**, même celle d'un lien `target=_blank` sur lequel vous venez de cliquer : l'onglet apparaît dans la barre, c'est à vous d'y passer.
- **Téléchargement des listes** : environ 30 Mo toutes les 7 jours (six listes, voir plus haut), sur `easylist.to` et `filters.adtidy.org` (désactivable, voir plus haut). Le moteur compilé de toutes les listes prend plusieurs centaines de Mo de mémoire pendant sa construction.
- **Menu des favoris natif** : tant qu'il est ouvert, la page et la barre d'outils sont en pause (la boucle de menu d'AppKit bloque les tâches de CEF), et il peut dépasser le bord droit de la fenêtre.
- **Non testé à la main** : un vrai appui sur F11 (sur un clavier Mac, F11 est souvent « Afficher le bureau » et n'arrive peut-être jamais à l'app : utilisez `Ctrl+Cmd+F` ou le bouton), le bouton vert de la fenêtre, le trackpad et Mission Control, plusieurs écrans et densités (DPI), VoiceOver, les méthodes de saisie (IME), le survol réel à la souris. Le banc d'essai (debug) pilote CEF et le DOM, pas un humain.

## Licence et polices

L'interface n'utilise qu'une police, **Nunito** (variable, graisses 200 à 1000), embarquée dans l'application et servie localement : aucune requête externe. Elle est sous SIL Open Font License 1.1 (texte, source et empreinte SHA-256 dans `crates/chipper-app/ui/fonts/LICENSES.md`). Les graisses sont une échelle de jetons CSS (`--w-regular` 400 pour tout le texte, `--w-medium` 500 pour l'onglet actif et les petites pastilles, `--w-semibold` 600 pour les boutons et les titres de section, `--w-bold` 700 pour les titres de page). La notice native « Press Esc to exit full screen » est dessinée par un libellé natif et garde la police système. Les listes de filtres (EasyList, EasyPrivacy, AdGuard) sont téléchargées depuis easylist.to et filters.adtidy.org selon leurs propres licences, jamais redistribuées avec l'application.
