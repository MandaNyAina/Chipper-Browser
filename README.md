# Shiper Browser

Navigateur de bureau basé sur Electron (Chromium) : blocage des publicités préinstallé, liste de blocage personnelle, favoris, et plein écran vidéo qui reste dans la fenêtre.

Conception : `docs/superpowers/specs/2026-12-16-shiper-browser-design.md`
Plan : `docs/superpowers/plans/2026-12-16-shiper-browser.md`

## Lancer

```
npm install
npm start
```

## Tester

```
npm test
```

## Construire l'application

```
npm run dist
```

Produit dans `dist/` un `.dmg` et une application `Shiper Browser.app` (dossier `dist/mac-arm64/` sur Apple Silicon).

Avant l'empaquetage, `scripts/build-adblock-bundle.js` télécharge les listes publicitaires (publicités + traqueurs) et les sérialise dans `resources/adblock-engine.bin`, livré dans l'application. Si ce téléchargement échoue (hors ligne), un avertissement bien visible s'affiche et la construction continue **sans** moteur embarqué : le premier lancement hors ligne n'aura alors aucun blocage publicitaire tant que les listes n'ont pas pu être téléchargées. Le fichier `resources/adblock-engine.bin` est un artefact généré, non versionné. `npm run bundle:adblock` le régénère seul.

## Données utilisateur

Tout est stocké dans `app.getPath('userData')`, soit sur macOS `~/Library/Application Support/shiper-browser/` (le nom du dossier vient du champ `name` de `package.json`, en lancement normal comme dans l'application empaquetée) :

- `blocklist.txt` : votre liste de blocage personnelle
- `bookmarks.json` : les favoris
- `adblock-cache.bin` : cache du moteur de blocage des publicités (voir ci-dessous)

## Blocage des publicités

Au démarrage, le moteur est chargé dans cet ordre : cache (`adblock-cache.bin`), sinon moteur embarqué dans l'application, sinon téléchargement. Cache et moteur embarqué sont lus immédiatement, donc le blocage est actif dès la première requête. Si le cache a plus de 7 jours (ou n'existe pas), les listes sont retéléchargées en arrière-plan puis le nouveau moteur remplace l'ancien sans redémarrage ; en cas d'échec, nouvelle tentative après 1, 5 puis toutes les 30 minutes (erreurs écrites dans la console). Votre liste personnelle reste prioritaire et active en permanence. Le moteur est un ensemble de listes tierces : la qualité du blocage dépend d'elles.

## Permissions des sites

Toutes les demandes de permission des pages (caméra, micro, géolocalisation, notifications, MIDI, lecture du presse-papiers, etc.) sont **refusées par défaut**. Seules sont autorisées : le plein écran, l'écriture « sûre » dans le presse-papiers et le verrouillage du pointeur. Il n'y a pas d'interface pour accorder d'autres permissions en V1.

## Liste de blocage personnelle

Page `shiper://blocklist` (bouton dédié dans la barre). Format de `blocklist.txt` : un motif par ligne, les lignes vides sont ignorées, `#` commence un commentaire. Une URL collée en entier est normalisée avant d'être enregistrée : schéma, `www.`, port, identifiants, requête et fragment sont retirés, l'hôte est mis en minuscules (les noms internationaux en punycode, `*.` initial retiré). Les motifs invalides (`ftp://...`, caractères interdits) sont refusés. Le blocage couvre `http`, `https`, `ws` et `wss` (WebSocket compris), pour le domaine et ses sous-domaines.

Chaque ligne peut être désactivée depuis la page (case à cocher « activé ») sans être supprimée : elle est alors écrite `#off exemple.com` dans le fichier, et ne bloque plus. Vous pouvez faire de même à la main. Quand la page ajoute, retire ou désactive une ligne, les autres lignes (commentaires et lignes vides compris) sont conservées telles quelles. Le fichier est surveillé : une modification faite à la main est prise en compte en une fraction de seconde, sans redémarrage. Si `blocklist.txt` est illisible au démarrage, la liste est ignorée (message dans la barre) et le fichier n'est jamais écrasé.

## Raccourcis

Ceux définis dans le menu de l'application :

| Raccourci | Action |
|---|---|
| Cmd+T | Nouvel onglet |
| Cmd+W | Fermer l'onglet |
| Cmd+L | Barre d'adresse |
| Cmd+R | Recharger |
| Ctrl+Cmd+F | Plein écran du système (macOS) |
| F11 | Plein écran du système (sur un clavier Mac, F11 est souvent « Afficher le bureau » : utilisez plutôt Ctrl+Cmd+F ou le bouton de la barre) |

(Cmd devient Ctrl hors macOS.) Les menus standard Édition et Fenêtre sont aussi présents.

## Plein écran

Le plein écran d'une vidéo remplit uniquement la fenêtre du navigateur. Pour passer en vrai plein écran du système, utilisez Ctrl+Cmd+F, le bouton prévu dans la barre, ou F11 si votre clavier le permet.

## Limites connues

- Application non signée. Sur macOS 15 et plus récent, le clic droit puis Ouvrir ne suffit plus : tentez d'ouvrir l'application, puis allez dans Réglages Système → Confidentialité et sécurité et cliquez sur « Ouvrir quand même ». Une archive téléchargée (mise en quarantaine) peut afficher « endommagé » ; pour une application construite localement : `xattr -dr com.apple.quarantine "Shiper Browser.app"`.
- Les permissions des sites sont refusées sans possibilité de les accorder (voir plus haut).
- Les listes publicitaires viennent de tiers ; sans réseau et sans moteur embarqué, seul votre blocage personnel agit.
- Pas d'historique ni de gestionnaire de mots de passe en V1.
- Testé uniquement sur macOS (build Apple Silicon).
- Pas d'interface pour modifier les listes publicitaires ; seul `blocklist.txt` est personnalisable.
- Les comportements d'interface n'ont pas encore été testés à la main par un humain : seuls des tests unitaires et un banc d'essai automatisé du processus principal ont été exécutés. Page de test des publicités, plein écran vidéo sur un vrai YouTube, glisser-déposer sur la barre, et clics sur la page de liste de blocage restent à vérifier à la main.
