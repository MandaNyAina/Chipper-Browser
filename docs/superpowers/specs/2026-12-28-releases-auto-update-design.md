# Releases automatiques et bouton Update

**Pourquoi.** Publier Chipper en 1.0.0, puis livrer chaque PR mergée sans étape manuelle : l'utilisateur clique sur « Update » et retrouve son navigateur à jour.

## Approches
1. **Updater maison, fichiers signés Ed25519 (choisie : pas de compte Apple).** Fonctionne avec la signature ad hoc. Coût : l'installation de chaque système est à nous, donc testée en CI par une vraie mise à jour.
2. `electron-updater` / Squirrel.Mac avec Developer ID : standard et sans avertissement, mais demande un compte Apple payant. Squirrel.Mac refuse une signature ad hoc.
3. Bouton qui ouvre la page de téléchargement : simple, mais ce n'est pas une mise à jour automatique.

## Release
- PR : contrôles existants, plus construction et vraie mise à jour (0.0.1 vers 0.0.2) sur macOS arm64, Windows x64, Linux x64.
- Push sur `main` : même chose, puis publication seulement si tout est vert. Un job en échec : rien n'est publié.
- Version = le plus grand de `package.json` et du dernier tag augmenté (`feat` : mineure ; sinon correctif). Première : 1.0.0. Une majeure se décide en changeant `package.json`. Pas de commit de robot.
- Des merges très rapprochés peuvent être regroupés dans une seule release.
- `main` : PR et CI verte obligatoires. Pas d'approbation d'un tiers : le dépôt n'a qu'un mainteneur, qui ne peut pas approuver ses propres PR.

## Confiance
- `latest.json` = `{payload, signature}`. Le contenu signé donne la version et, par système, nom, taille et SHA-256.
- Clé publique dans l'archive de l'application ; clé privée dans l'environnement GitHub `release`, réservé à `main`.
- Refus si : signature fausse, version pas plus récente, taille ou empreinte différente, nom de fichier inattendu, redirection hors https.
- L'adresse et la clé sont fixées à l'empaquetage. Aucune variable d'environnement ne les change ensuite.

## Bouton
- À gauche des favoris, caché tant qu'il n'y a rien. « Update », puis « 42% », puis « Restarting… ». Un échec est dit dans la barre et le bouton revient.
- Vérification 10 s après le démarrage puis toutes les 4 h, sans cookie. Uniquement dans l'application empaquetée.
- Les onglets web de l'utilisateur sont rouverts après la mise à jour (adresses seulement, pas ceux de l'agent).

## Installation
- macOS : extraction à côté de l'application, `codesign --verify`, échange par renommage à la fermeture, retour arrière si l'échange échoue.
- Windows : installateur NSIS par utilisateur, silencieux. Linux : AppImage remplacée par renommage.
- Dossier non modifiable ou application lancée depuis l'image de téléchargement : refus expliqué, rien n'est touché.

## Hors périmètre
Chipper Agent Browser, Mac Intel, notarisation, signature Windows, serveur MCP sous Windows, mise à jour sans clic.
