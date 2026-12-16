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

## Données utilisateur

Tout est stocké dans `app.getPath('userData')`, soit sur macOS `~/Library/Application Support/shiper-browser/` (le nom du dossier vient du champ `name` de `package.json`, en lancement normal comme dans l'application empaquetée) :

- `blocklist.txt` : votre liste de blocage personnelle
- `bookmarks.json` : les favoris
- `adblock-cache.bin` : cache du moteur de blocage des publicités

## Liste de blocage personnelle

Page `shiper://blocklist` (bouton dédié dans la barre). Format de `blocklist.txt` : un motif par ligne, les lignes vides sont ignorées, `#` commence un commentaire. Une URL collée en entier est normalisée avant d'être enregistrée.

## Raccourcis

Ceux définis dans le menu de l'application :

| Raccourci | Action |
|---|---|
| Cmd+T | Nouvel onglet |
| Cmd+W | Fermer l'onglet |
| Cmd+L | Barre d'adresse |
| Cmd+R | Recharger |
| F11 | Plein écran du système |
| Ctrl+Cmd+F | Plein écran du système (macOS) |

(Cmd devient Ctrl hors macOS.) Les menus standard Édition et Fenêtre sont aussi présents.

## Plein écran

Le plein écran d'une vidéo remplit uniquement la fenêtre du navigateur. Pour passer en vrai plein écran du système, utilisez F11 ou le bouton prévu dans la barre.

## Limites connues

- Application non signée : la première fois, clic droit sur l'application puis Ouvrir.
- Pas d'historique ni de gestionnaire de mots de passe en V1.
- Testé uniquement sur macOS (build Apple Silicon).
- Les comportements d'interface n'ont pas encore été testés à la main par un humain : page de test des publicités et plein écran vidéo sur un vrai YouTube notamment.
