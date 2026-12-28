<p align="center">
  <img src="assets/icon-1024.png" alt="Chipper Browser" width="128" height="128">
</p>

<h1 align="center">Chipper Browser</h1>

<p align="center">
  Le navigateur qui apprend vos tâches.<br>
  Demandez une fois à l'IA, relancez ensuite sans elle.
</p>

<p align="center">
  <img alt="macOS Apple Silicon" src="https://img.shields.io/badge/macOS-Apple%20Silicon-111111?logo=apple&logoColor=white">
  <img alt="TypeScript strict" src="https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white">
  <img alt="Pas de télémétrie" src="https://img.shields.io/badge/télémétrie-aucune-2ea44f">
</p>

<p align="center">
  <img src="docs/images/home.png" alt="Page d'accueil de Chipper Browser : une seule zone de texte, Search ou Ask" width="860">
</p>

## Le point fort : faire une fois, relancer sans IA

Un assistant qui pilote un navigateur refait tout le raisonnement à chaque demande, et vous le payez à chaque fois. Chipper garde ce qui a marché.

1. **Demandez** en langage courant : « ouvre mes commandes et lis le total ». L'agent le fait dans son onglet, sous vos yeux, avec vos sessions connectées.
2. **Enregistrez** la tâche réussie comme **action** ou comme **test**. Vous relisez les étapes, en retirez, et transformez une valeur en paramètre.
3. **Relancez** depuis `chipper://library`, **sans IA, sans fournisseur et sans dépenser un token**. Les mêmes étapes, les mêmes validations.

Plus vous enregistrez de tâches répétitives, moins vous avez à payer le modèle pour les refaire.

- 🧪 **Des tests de bout en bout sans écrire de code** : le test se crée en le demandant, puis répond réussi ou échoué, avec l'étape fautive.
- 🧩 **Des briques réutilisables** : l'agent peut lancer vos actions enregistrées au lieu de recommencer. Un fichier se copie dans un autre profil de Chipper.
- 🔑 **Votre modèle, vos clés** : Anthropic, OpenAI, Amazon Bedrock, OpenRouter, ou Ollama sur votre Mac.
- ✋ **Vous gardez la main** : envoyer, acheter ou supprimer demande votre accord. C'est le navigateur qui l'impose, pas le modèle. « Always » retient un choix, révocable.
- 🔁 **Par les clics ou par les requêtes du site** : l'agent peut lire une liste ou créer un élément avec les requêtes que le site utilise lui-même, sans connaître la valeur de vos jetons repérés.
- 📋 **Des compétences livrées** : navigation (rapports compris), automatisation par requêtes XHR, tests de bout en bout exportables vers Playwright.

## Et un navigateur qui se protège

- 🛡️ **Votre propre liste de blocage**, éditable depuis le navigateur, prioritaire sur tout le reste.
- 🚫 **Bloqueur de publicités et de traqueurs** actif dès le premier chargement, popups comprises.
- 🔒 **Refus par défaut** : caméra, micro, capture d'écran, géolocalisation, notifications, téléchargements… tout est refusé sans poser de question.
- 🎬 **Lecture vidéo complète** : H.264, AAC et HLS fonctionnent.
- 🙈 **Ni compte, ni synchronisation, ni télémétrie, ni gestionnaire de mots de passe.** Sans fournisseur configuré, l'agent n'existe pas.

**À venir, pas encore disponible** : réparer automatiquement une action cassée, piloter Chipper depuis un autre assistant (MCP), et lancer la bibliothèque depuis une API ou un pipeline.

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
| **Accueil** (`chipper://home`) | Une seule zone de texte et un sélecteur **Search \| Ask** : chercher sur le web (DuckDuckGo) ou poser la question. **Ask** lance l'agent si un fournisseur est configuré, sinon ouvre claude.ai. Le texte n'est envoyé que lorsque vous validez. |
| **Agent** (`chipper://settings`, `⌘⇧A`) | Une demande en langage courant, exécutée étape par étape dans un onglet à part, avec rapports en Markdown. Voir [plus bas](#lagent). |
| **Actions et tests** (`chipper://library`) | Une tâche réussie de l'agent s'enregistre dans un fichier et se relance sans IA. Voir [plus bas](#actions-et-tests-enregistrés). |
| **Onglets, favoris, historique** | Étoile des favoris, page d'historique (`chipper://history`) effaçable, favicons. Tout reste en local. |
| **Passkeys par téléphone** (macOS) | Quand un site demande une passkey, Chipper affiche un QR code : scannez-le avec votre téléphone, validez avec votre visage ou votre empreinte, c'est tout. Bluetooth doit être activé des deux côtés ; macOS demande votre accord la première fois. Les passkeys gardées sur le Mac (Touch ID, trousseau iCloud) ne sont pas accessibles. |
| **Suggestions d'adresse** | La barre d'adresse propose les pages de l'historique et les favoris. `↑` `↓` parcourent la liste, `Entrée` ouvre, `Tab` complète avec la ligne choisie, `Échap` referme, ou un clic. Tout est calculé sur votre Mac : ce que vous tapez n'est envoyé nulle part avant validation. Un historique effacé n'est plus proposé. |
| **Bypass** | Bouton sous la saisie du panneau Agent : la tâche en cours envoie, achète et supprime sans rien demander. Désactivé par défaut, il s'éteint quand la tâche finit ou avec Stop. Stop n'annule pas ce qui est déjà fait, et une page piégée peut alors faire agir l'agent. Sans effet sur les rejeux et les programmes MCP. |
| **Plein écran correct** | Le plein écran d'une vidéo ne vous fait pas sortir de votre propre plein écran macOS, et inversement. |

### Raccourcis

| Raccourci | Action |
|---|---|
| `⌘T` / `⌘W` | Nouvel onglet / fermer l'onglet |
| `⌘L` | Aller à la barre d'adresse |
| `⌘R`, `⌘[`, `⌘]` | Recharger, précédent, suivant |
| `⌘Y` | Historique |
| `⌘⇧A` | Ouvrir ou fermer le panneau de l'agent |
| `⌃⌘F` | Plein écran |

## Vie privée : ce qui sort de votre Mac

Rien d'autre que ceci, et c'est tout :

| Quoi | Vers qui | Pourquoi |
|---|---|---|
| Les pages que vous visitez | Les sites eux-mêmes | C'est un navigateur |
| Si vous activez MCP : ce que le programme connecté lit dans son onglet (les comptes listés seulement après votre accord) | Ce programme, et ce qu'il en fait lui-même (Claude Code l'envoie à Anthropic) | Le laisser piloter le navigateur |
| Les listes de filtres | Les serveurs de Ghostery (HTTPS, une fois par jour) | Le bloqueur de pub |
| Les noms de domaine visités | Cloudflare (DNS chiffré, repli sur le résolveur du système) | Certains résolveurs ne savent pas résoudre les hôtes des lecteurs vidéo |
| Si vous utilisez une passkey de votre téléphone : la demande et la réponse, chiffrées de bout en bout | Le serveur relais du fabricant du téléphone (Apple ou Google) | Relier Chipper au téléphone |
| L'icône d'un site que vous visitez | L'hôte de ce site, sans cookie ni référent, hôtes publics en HTTPS seulement | Afficher le favicon |
| Votre demande, quand vous validez « Ask » sans fournisseur configuré | claude.ai | Poser la question |
| Avec l'agent : votre demande **et le contenu des pages qu'il lit** (texte, parfois captures d'écran), les requêtes de ces pages et leurs réponses quand il les consulte, secrets repérés masqués, la conversation, ses notes et vos réponses à ses questions | Le fournisseur que vous avez choisi : Anthropic, OpenAI, Amazon Bedrock ou OpenRouter. Avec Ollama sur votre Mac **et un modèle local**, tout reste sur la machine ; un modèle `-cloud` d'Ollama transmet tout aux serveurs d'Ollama ; si vous donnez l'adresse d'un autre ordinateur, tout part vers lui | Faire travailler le modèle |

L'historique, les favoris et la liste de blocage ne quittent **jamais** la machine. Si vous ne voulez pas du DNS chiffré, c'est une seule ligne à retirer dans `src/main/main.ts`.

## L'agent

« Cherche des informations sur l'IA et fais un rapport » : l'agent ouvre un onglet, cherche, lit, clique et écrit, pendant que vous continuez à naviguer. Le panneau de droite montre chaque étape, et un bouton **Stop** l'arrête.

**Le configurer.** Ouvrez `chipper://settings` (l'engrenage du panneau), choisissez Anthropic, OpenAI, Amazon Bedrock, OpenRouter ou Ollama, donnez la clé (ou l'adresse du serveur Ollama), puis **Test**. La clé est chiffrée avec le trousseau de macOS et n'est plus jamais affichée. Une seule clé est gardée : enregistrer un autre fournisseur efface la précédente. macOS peut demander l'accès au trousseau au premier usage de l'agent (choix de **Ask**, panneau ou réglages) ; avec la signature ad hoc, il le redemande après chaque nouvelle compilation. Si vous refusez, l'agent n'est pas prêt jusqu'au prochain démarrage.

**Ce qu'il fait seul** : lire, faire défiler, suivre un lien, remplir un champ, lancer une recherche.

**Ce qu'il demande d'abord** : envoyer un formulaire ou une requête qui peut modifier quelque chose, acheter, publier, supprimer, utiliser un bouton qu'il ne reconnaît pas, retenir une note pour plus tard. Vous répondez **Yes**, **No** ou **Always**. « Always » est proposé pour toute action, paiement et suppression compris, et ne vaut que pour cette action-là : le même bouton sur la même page (et la même ligne d'une liste), le même texte, ou la même requête, dont seuls les champs que vous cochez peuvent changer. La carte dit ce qui sera couvert. Un achat a un montant maximum quand le total est lisible. Tout se révoque dans les réglages. Sans réponse, rien ne se passe.

**Ce qu'il ne fait jamais** : lire ou remplir un mot de passe ou un numéro de carte reconnu comme tel, ouvrir de lui-même une adresse `localhost`, de votre réseau privé, d'un fichier ou d'une page `chipper://` (voir [les limites](#limites-à-connaître)), agir dans vos propres onglets. Pour une connexion, il vous passe la main.

**Mes comptes.** L'agent partage vos sessions connectées. Listez dans les réglages les sites où sont vos données (par exemple `admin.shopify.com`) : dès qu'il en a lu un, tout ce qui part vers un autre site demande votre accord, jusqu'à la fin de la conversation. Cela vaut aussi quand c'est le site qui emmène l'onglet de l'agent ailleurs (redirection, lien, script, rafraîchissement de page, au cours d'une tâche ou d'une relance) : le chargement est arrêté avant d'atteindre l'autre site, la question montre son adresse, et elle n'est ouverte que sur **Yes**. Une note retenue après une telle lecture garde cette protection dans les conversations suivantes, tant que la mémoire de l'agent n'est pas effacée (`agent/memory/`). Les notes prises avec une version précédente ne disent pas d'où elles viennent : tant qu'elles sont là, l'agent demande avant que quoi que ce soit parte vers un site, sans « Always ». Les réglages (section **Memory**) permettent d'effacer la mémoire, après confirmation.

Les conversations, les notes et les rapports restent dans `agent/`, dans le dossier de l'application, en clair mais lisibles par votre seul compte macOS. Les conversations se suppriment depuis le panneau.

### Agir par les requêtes d'un site

Beaucoup de pages chargent leurs données par des requêtes (XHR, `fetch`, GraphQL). L'agent peut consulter celles que la page de son onglet a envoyées, puis en envoyer de semblables **depuis cette page**, avec votre session. C'est souvent plus fiable que des clics pour une liste ou un tableau. Demandez-le (« passe par les requêtes », ou « fais-le par les clics ») : votre choix l'emporte. Sinon il choisit selon le site, et reste sur la page quand celle-ci est rendue par le serveur, signe ses requêtes ou vérifie qu'il n'y a pas de robot.

- **Lire** : une requête `GET` ou `HEAD` semblable à une requête que la page a envoyée part en général sans question. Une autre demande votre accord.
- **Modifier** : `POST`, `PUT`, `PATCH` et `DELETE` demandent toujours votre accord, sauf « Always ». La carte montre l'adresse, les en-têtes et le contenu. Chipper n'envoie jamais deux fois une modification de lui-même. Si le résultat est inconnu, il le dit.
- **Vos secrets** : cookies, jetons et valeurs stockées par le site sont masqués quand ils sont reconnus. L'agent n'écrit que leur nom, par exemple « le jeton `csrf-token` de la page », et le navigateur met la valeur au moment de l'envoi. Jamais dans une adresse, jamais vers un autre site que le leur, sauf là où la page elle-même a été vue l'envoyer.
- **Réponses en plusieurs morceaux** (chat, flux) : elles sont attendues jusqu'au bout, 60 secondes par défaut et 300 au plus. Après 3 secondes de silence, la réponse est dite « partielle », jamais complète.
- **Enregistrer** : une requête devient une étape d'une **action**, relancée sans IA. Le fichier contient le nom des secrets reconnus, pas leur valeur ; au moindre doute sur une valeur, la tâche ne s'enregistre pas. Un test n'accepte pas de requête : il vérifie le site par la page.
- **Observer par les clics, rejouer par la requête** : les clics qui ont servi à voir une requête restent des étapes. Retirez-les à l'enregistrement si la page envoie la requête sans eux ; sinon la relance vous demande votre accord, ou échoue.
- **Une modification faite par un clic** peut être enregistrée comme la requête que ce clic a envoyée. Sur l'écran d'enregistrement, cochez **Send the request it sent instead of clicking** (la méthode et l'adresse sont affichées) : rien n'est envoyé une seconde fois à ce moment-là, le fichier ne contient que des références vers vos jetons et cookies, et chaque relance demande votre accord comme pour toute modification. Sans cocher, l'étape reste un clic. Quand la requête ne peut pas être gardée fidèlement, le clic reste et l'écran dit pourquoi : plusieurs modifications à la fois, réponse refusée ou inconnue, envoi de fichier, autre site, jeton à usage unique ou horodatage, secret sans référence connue. La requête contient les valeurs de ce jour-là : elle ne prend pas de paramètre, et les étapes qui ne servaient qu'à la préparer doivent être retirées.

### Actions et tests enregistrés

Quand l'agent a terminé une tâche, **Save as action** ou **Save as test**, sous sa réponse, la garde dans la bibliothèque (`chipper://library`). Elle se relance ensuite **sans IA et sans fournisseur** : le navigateur refait les mêmes étapes dans un onglet à part.

- Une **action** refait la tâche et rend les textes qu'elle a lus. Un **test** répond réussi ou échoué, avec le numéro de l'étape qui a échoué.
- **Avant d'enregistrer**, vous voyez chaque étape, vous pouvez en retirer et transformer une valeur en paramètre, à changer au lancement. Le nettoyage par l'IA est facultatif.
- **Les mêmes questions.** Une relance demande votre accord comme l'agent. Un fichier ne contient aucune autorisation : vos « Always » restent sur votre machine.
- **Au moindre doute, elle échoue.** Chaque élément doit être retrouvé, seul de son espèce, en 15 secondes au plus. Si un bouton a changé de nom, l'étape échoue et rien n'est cliqué à sa place. Deux tolérances seulement, quand rien ne correspond exactement et qu'un seul élément convient : un compteur ou une date de mise à jour dans un titre (« Inbox (3) », « Updated 12/03 ») ; et, à l'enregistrement, une ligne de tableau est désignée par sa cellule d'identifiant (numéro de commande, référence, adresse e-mail) quand elle en a une seule, plutôt que par tout son texte, statut compris. Les questions de sécurité, elles, portent toujours sur la ligne entière.
- **L'agent peut s'en servir** : demandez-lui de lancer une entrée par son nom. Ce qu'elle lit part alors chez votre fournisseur, comme toute page lue par l'agent, et la protection de « Mes comptes » s'applique.
- **Copier une entrée** : le fichier `library/<identifiant>.json`, dans le dossier de l'application, marche dans un autre profil de Chipper.

Pour créer un test, décrivez à l'agent ce qu'il doit vérifier sur le site.

### Exporter un test vers Playwright

Dans `chipper://library`, ouvrez un test puis **Export to Playwright**. Chipper écrit un fichier `.spec.ts` (localisateurs par rôle et nom accessible, assertions `expect`) dans `library/exports/`, sans jamais écraser un export précédent.

- **Aucune valeur saisie, choisie, mise dans une adresse ou servant à désigner une ligne n'est dans le fichier** : ce sont des variables d'environnement, listées en tête, y compris quand un nom ou un texte de la page la répète comme mot entier, même courte, en majuscules ou en minuscules (d'autres capitales font échouer l'export). Les parties d'un chemin qui ne se lisent pas comme des mots, ou qui suivent `reset`, `invite`, `token`, etc., le sont aussi. Les noms des éléments, les textes attendus et les mots des chemins viennent de la page : relisez avant de partager.
- **Il ne porte pas votre session** (cookies, connexion), et Playwright **ne demande aucun accord** : un test qui envoie ou supprime le fait à chaque exécution.
- **Tout ou rien** : une étape que Playwright ne sait pas faire fidèlement (attendre qu'un texte se stabilise, un élément sans rôle équivalent, un texte qui ressemble à un secret ou à une adresse e-mail) fait échouer l'export, avec son numéro.
- Un clic qui ouvre un nouvel onglet est suivi : la suite du test se joue dans cet onglet. Une étape de lecture vérifie que l'élément est là et n'est pas vide ; son texte n'est pas dans le fichier, donc pas comparé. Un test enregistré avec une version précédente ne dit pas qu'un clic ouvrait un onglet : refaites-le.
- « Sous un titre » y signifie « n'importe où après lui », un peu plus large que dans Chipper.

Pour les exécuter dans ce dépôt : copiez le fichier dans `e2e/playwright/tests/`, puis

```sh
npx playwright install --only-shell chromium   # une fois
CHIPPER_TEXT_2=… npm run e2e:playwright
```

### Piloter Chipper depuis Claude Code (MCP)

Claude Code (ou un autre client MCP de votre Mac) peut conduire un onglet à lui, enregistrer un test, le relancer sans IA et l'exporter en Playwright dans le dossier qu'il indique. Il passe par le même moteur que l'agent : mêmes outils, mêmes validations, même bibliothèque. Aucun fournisseur de modèle n'est nécessaire dans Chipper.

1. Dans `chipper://settings`, section **External programs (MCP)**, cochez **Allow programs to connect**. C'est désactivé par défaut.
2. Lancez la commande affichée, une fois :

```sh
claude mcp add --scope user chipper -- /usr/bin/nc -U "$HOME/Library/Application Support/Chipper/mcp/chipper.sock"
```

3. Chipper ouvert, demandez par exemple : « Avec chipper, crée un test qui ajoute un produit au panier sur https://…, lance-le, puis exporte-le dans /chemin/complet/du/projet/e2e ».

- **Vous validez dans la fenêtre de Chipper** tout ce qui envoie, achète, modifie ou supprime, l'enregistrement d'un test dans la bibliothèque, et la lecture d'un site de « Mes comptes » (une fois par site et par connexion). Le programme ne peut ni accorder « Always » ni changer un réglage, et ne valide rien à votre place, sauf si vous cochez l'option ci-dessous. Vos « Always » existants s'appliquent aussi à lui.
- **Export** : le dossier doit exister, être donné par son chemin réel (sans lien symbolique) et ne pas être dans le profil de Chipper. Seuls des fichiers `.spec.ts` y sont écrits, sans rien écraser. Il faut `@playwright/test` dans le projet et les variables d'environnement listées.
- **Valider sans regarder le navigateur** : cochez **Ask me in the connected program too** ; la demande s'affiche aussi dans Claude Code (élicitation MCP), et la première réponse compte. Un programme qui répondrait seul validerait à votre place : ne cochez que si vous faites confiance à tout ce qui peut se connecter.
- **Un tour à la fois** : pendant qu'un appel MCP est en cours, l'agent et les relances attendent, et inversement. **Stop** ou **Disconnect**, dans le panneau, ferment la session et son onglet ; reconnectez le serveur (`/mcp` dans Claude Code) pour recommencer.
- **Qui peut se connecter** : seulement un processus de votre compte macOS, par un socket local (`0600`, dans un dossier `0700`). Aucun port réseau : une page web ne peut pas l'atteindre. Tant que la case est cochée, **tout** programme lancé sous votre compte le peut.

### Chipper Agent Browser : une seconde application pour les agents

`npm run package` construit aussi **Chipper Agent Browser**, une application séparée (icône rouge) pour qu'un programme fasse essayer par ses agents l'aperçu local d'un projet. Le navigateur de tous les jours n'a aucun mode de ce genre et ne change pas.

- **Isolée** : un profil par projet, jamais le vôtre. Cookies et stockage disparaissent à la fin ; seule la bibliothèque de tests reste.
- **Réseau fermé** : elle n'atteint que l'adresse de l'aperçu, et les fichiers des domaines qu'on lui donne. Tout le reste est refusé.
- **Aucune validation demandée sur l'aperçu** : l'agent y clique, envoie et supprime librement. N'y mettez que des données de test.
- **À regarder seulement** : la fenêtre s'ouvre sans prendre le focus, vos clics n'atteignent pas la page, et **Stop** arrête tout.

Elle se lance avec le chemin d'un fichier JSON, et parle MCP sur son entrée et sa sortie standard :

```json
{
  "version": 1,
  "title": "Mon projet",
  "profile": "/chemin/du/profil",
  "preview": "http://127.0.0.1:4173",
  "resources": [],
  "exports": "/chemin/des/tests"
}
```

Pour des comptes de test, la toute première ligne envoyée est `{"accounts":{"client.password":"…"}}`. L'agent remplit un champ avec le nom (`fill_account`) ; la valeur n'est ni montrée, ni enregistrée. Choisissez des valeurs qui n'apparaissent pas ailleurs dans le projet : partout où l'agent les lirait, elles sont remplacées par leur nom, et un test qui en contient une est refusé. Seule limite : si une page affiche elle-même la valeur, une capture d'écran la montre.

`resources` est une sortie possible : un agent peut glisser des données dans l'adresse d'un fichier demandé à ces domaines. N'y mettez que le nécessaire. Détails dans [`docs/development.md`](docs/development.md).

### Limites à connaître

La décision de demander est prise par le navigateur, pas par le modèle : une page piégée peut tromper le modèle, pas supprimer la question. Mais cette protection a des trous, et il vaut mieux les connaître :

- **Seuls les comptes listés sont protégés** contre la fuite de données. Un site absent de « Mes comptes » est traité comme une page publique. Un compte ajouté pendant une tâche ne compte, pour les pages déjà lues, qu'à partir de la demande suivante.
- **Saisie enregistrée à la frappe.** Certaines pages enregistrent ou envoient ce qu'on tape sans bouton d'envoi. L'agent remplit un champ sans demander : rien ne peut alors l'arrêter. Chaque saisie de l'agent apparaît dans les étapes. Pour une entrée enregistrée qu'il lance, l'étape montre les valeurs qu'il a données ; le reste du texte tapé se voit dans `chipper://library`, et dans la question quand l'entrée doit demander votre accord.
- **Un site peut mentir sur ses boutons.** Un lien ou un onglet au libellé anodin qui supprime quelque chose passe sans question.
- **Un site peut mentir sur son total.** Le montant maximum d'un « Always » se compare au total affiché par la page, pas à celui qui sera débité ni à ce que contient une requête.
- **Le maximum d'un « Always » ne lit pas tous les formats de montant.** Dans un champ de requête que vous laissez libre, un montant écrit d'une façon que Chipper ne reconnaît pas n'est pas comparé au maximum.
- **« Always » n'a pas d'exception.** Une fois accordé, l'action part sans question aux lancements suivants, même irréversible, même après un résultat inconnu ou un refus du site. Sans total lisible, un achat n'a pas de maximum. Seule une même exécution ne refait rien d'elle-même après un tel résultat. Une action couverte qui a réussi, elle, peut être refaite par l'agent sans question.
- **« Always » sur un bouton ne regarde pas le contenu.** Accordé à un bouton « Send », il couvre tous les envois suivants par ce bouton sur cette page, quel que soit le texte. De même, un champ de requête que vous laissez libre peut emporter n'importe quelle donnée du compte lu.
- **Le masquage des secrets est fait au mieux, sans garantie.** Il couvre les requêtes et leurs réponses : valeurs des cookies, du stockage du site et des en-têtes d'authentification, numéros de carte, clés et longues suites d'aspect aléatoire, et, même courts, les textes rangés sous un nom de secret (`password`, `access_token`…) dans un corps JSON, formulaire ou multipart, dans un JSON écrit à l'intérieur d'un texte, et dans les paramètres d'une adresse. Peuvent rester visibles pour le modèle, donc pour votre fournisseur : un secret court que rien ne nomme, un secret que le site écrit sous une forme inconnue de Chipper, un secret qui ressemble à un identifiant ordinaire (UUID ou 24 caractères hexadécimaux) et qui n'a été vu nulle part ailleurs, un mot de passe dont le champ a disparu avant d'être repéré. Le texte affiché par une page n'est pas masqué ainsi : un jeton écrit en clair à l'écran est lu comme le reste. À l'inverse, une valeur anodine peut être masquée. Vos données elles-mêmes (noms, commandes, montants) ne sont pas des secrets : elles sont lues.
- **Toutes les requêtes ne sont pas vues.** Celles des workers et des cadres d'autres sites, comme un module de paiement, ne le sont pas, ni celles envoyées pendant que vous avez la main. Les WebSockets ne sont pas suivis.
- **Un jeton peut partir à un endroit inattendu de son propre site.** Si la page n'a pas été vue l'envoyer là, la carte le dit et nomme la destination. Si vous acceptez, il part, y compris vers un autre sous-domaine du même site. Le risque : un modèle trompé par une page peut choisir un endroit où ce jeton sera enregistré ou visible par d'autres. En cas de doute, répondez **No**.
- **Une modification peut, rarement, arriver deux fois.** Le navigateur peut renvoyer de lui-même une requête dont la connexion se coupe. Chipper l'empêche pour la page de l'agent en HTTP/1.1 et HTTP/2, pas en HTTP/3 (resté actif et non testé), ni si un autre onglet ou un worker interroge le même site au même instant. À l'inverse, sur une page très occupée, une modification peut être refusée : rien n'est alors envoyé.
- **Une page figée peut laisser une redirection sans contrôle.** Si la page ne répond plus, l'onglet peut vous être rendu alors qu'une modification déjà envoyée attend encore sa réponse : si le site la redirige, cette redirection n'est pas vérifiée.
- **Une requête enregistrée casse quand le site change.** Ces requêtes ne sont pas prévues pour vous : le site peut les changer sans prévenir. L'action échoue alors, sans réparation automatique : refaites la tâche. Certains sites signent leurs requêtes ou bloquent les automates ; il faut alors passer par la page.
- **Une adresse peut transporter des données.** Avant la lecture d'un compte listé, le modèle peut glisser une information dans le chemin d'une adresse, ou dans les paramètres d'un site déjà visité. Après, une redirection du site du compte vers un autre site fait l'objet d'une question (voir ci-dessous pour ce qu'elle ne couvre pas).
- **La barrière des redirections ne couvre que les chargements de pages et de cadres** dans l'onglet de l'agent. Ce que la page du compte envoie elle-même (images, `fetch`, scripts, navigation faite par un script à l'intérieur d'un cadre) part comme dans tout onglet. Un formulaire qui mène ailleurs n'est jamais envoyé là-bas, même avec votre accord ; après un **Yes**, les redirections en HTTPS vers un autre nom du même domaine (vers `www.`, par exemple) passent ; un autre domaine redemande. Dès que vous cliquez ou tapez dans cet onglet, la barrière est levée jusqu'à ce que l'agent reprenne.
- **Réseau privé.** Le refus porte sur les adresses que l'agent demande à ouvrir et sur les pages qu'il lit. Une page publique peut quand même, par une redirection ou un script, envoyer une requête à `localhost` ou à une machine de votre réseau, comme dans tout onglet ; l'agent refuse alors de lire la page obtenue, mais la requête est partie. Un nom de domaine public qui pointe vers une machine de votre réseau n'est pas reconnu.
- **Stop n'annule pas l'action en cours.** Un clic déjà parti peut aboutir : vérifiez sur le site.
- **Le résultat peut être faux.** Le modèle se trompe, et une page peut l'influencer. Relisez un rapport avant de vous en servir.
- **Ne tapez jamais de mot de passe dans une réponse à l'agent** : elle est envoyée au fournisseur. Connectez-vous dans son onglet.
- **Pages non prises en charge.** Les boîtes de dialogue d'une page (« Êtes-vous sûr ? ») sont fermées d'office dans l'onglet de l'agent, donc une action qui en dépend échoue. C'est encore vrai si vous gardez cet onglet pour vous : rouvrez la page dans un nouvel onglet. Ni téléchargement ni envoi de fichier.
- **Une tâche à la fois**, 50 actions au plus par tâche. Une entrée enregistrée lancée par l'agent compte pour une seule action, et peut contenir jusqu'à 200 étapes. L'onglet de l'agent se ferme quand vous passez à une autre conversation, sauf si vous l'avez utilisé ou s'il est affiché.
- **Adresses d'une entrée** : au rejeu, une adresse écrite en entier dans le fichier s'ouvre sans validation, même avec `?` ou `#` (un compte listé déjà lu fait toujours demander). Relisez un fichier reçu d'autrui avant de le lancer.
- **Actions et tests** : une tâche ne s'enregistre pas si vous avez agi dans l'onglet de l'agent sans qu'il le demande, si le résultat d'une action est incertain, si un élément ne peut pas être désigné à coup sûr, ou si elle a elle-même lancé une entrée. Il n'y a pas de réparation automatique : si le site change, refaites la tâche. Relisez les étapes avant d'enregistrer ou de partager un fichier : un nom ou une adresse visible sur la page peut s'y trouver. Les cartes et clés reconnues comme telles sont refusées ; dans une adresse, un numéro de carte n'est reconnu que s'il est à lui seul la valeur d'un paramètre.
- **Une relance dépend de la page.** Si un élément, ou le titre ou la zone où il se trouve, change de nom, l'étape échoue. Une page de connexion à la place de la page attendue arrête la relance.
- **Pages qui interrogent leur serveur en continu.** Comptez environ 4 secondes par étape sur ces pages. Une requête gardée ouverte par le site (« long polling ») et relancée juste après une action peut faire échouer l'étape : elle ne se distingue pas de ce que l'action a envoyé.
- **Réponse jamais lue.** Une réponse commencée puis muette depuis 3 secondes n'est plus attendue, sauf pour lire un texte que la page construit à partir d'elle. Une réponse en flux (événements, lignes JSON) est attendue jusqu'au bout.
- **Cadres d'autres sites.** Leurs requêtes, comme celles d'un module de paiement, ne sont pas suivies une par une : une relance peut se terminer avant elles. Vérifiez sur le site.
- **Partager des entrées** : copiez les fichiers `library/<identifiant>.json` un par un. Le dossier `library/` entier contient aussi `runs/`, qui garde le texte lu sur les pages à la dernière relance.
- **Ollama** : pas de captures d'écran, et un petit modèle peut échouer là où un grand réussit.

## Sécurité

Chipper est écrit pour échouer **fermé** : en cas de doute (erreur d'entrée-sortie, moteur qui plante, URL illisible), il bloque ou refuse plutôt que d'autoriser.

- **Isolation.** Bac à sable et isolation de contexte partout, DevTools coupés dans l'app empaquetée.
- **Fuses.** `RunAsNode`, `NODE_OPTIONS` et `--inspect` sont désactivés ; l'application ne se charge qu'à partir de son archive, dont l'intégrité est vérifiée.
- **Navigation.** Une page web ne peut jamais atteindre les pages internes `chipper://`, `file:` ni un protocole externe.
- **Permissions.** Tout est refusé, sauf le plein écran et l'écriture dans le presse-papiers. Téléchargements, certificats clients et sélecteurs d'appareils (USB, HID, série, Bluetooth) sont refusés aux pages.
- **Passkeys.** Un site ne peut demander que les siennes, depuis l'onglet affiché et après une action de votre part. Ni une page seule ni l'agent ne peuvent ouvrir la fenêtre du QR code.
- **Pont d'interface.** Chaque message est limité en taille, typé, puis filtré selon la page qui l'envoie. L'expéditeur est identifié par le processus principal à partir de l'URL du cadre, jamais d'après le message.
- **Fichiers.** Écritures atomiques en `0600`, dossiers en `0700`, pas de suivi de liens symboliques. Un fichier illisible n'est **jamais** écrasé : le magasin se verrouille et réessaie en arrière-plan.
- **Dépendances.** `npm audit --omit=dev` ne remonte aucune vulnérabilité.

## Installer

Téléchargez la [dernière version](https://github.com/MandaNyAina/Chipper-Browser/releases/latest) :

| Système | Fichier | Première ouverture |
|---|---|---|
| macOS, Apple Silicon | `…-mac-arm64.zip` | Déplacez l'application dans **Applications** et ouvrez-la. macOS la bloque, car elle n'est pas notariée : **Réglages Système › Confidentialité et sécurité › Ouvrir quand même**. |
| Windows x64 (bêta) | `…-windows-x64-setup.exe` | SmartScreen avertit, car l'installateur n'est pas signé : **Informations complémentaires › Exécuter quand même**. |
| Linux x64 (bêta) | `…-linux-x64.AppImage` | `chmod +x`, puis ouvrez-la d'un dossier à vous. Il faut FUSE 2 (`libfuse2`). Si votre distribution interdit les espaces de noms aux applications (Ubuntu 24.04 par défaut), elle ne démarre pas sans un profil AppArmor. |

Windows et Linux sont en bêta : l'intégration continue y vérifie l'installation, le démarrage et la mise à jour, pas le reste. Le serveur MCP n'existe pas sous Windows. Sous Linux, la clé de l'agent n'est gardée que si un trousseau (GNOME Keyring, KWallet) est présent.

### Mises à jour

Quand une version plus récente existe, un bouton **Update** apparaît à côté des favoris. Un clic la télécharge, l'installe et relance Chipper. Vos onglets sont rouverts, mais pas ce qui était en cours de saisie dans une page ; une tâche de l'agent est arrêtée.

- Chipper demande à GitHub s'il y a une nouvelle version 10 secondes après son démarrage, puis toutes les 4 heures, sans cookie. GitHub voit donc votre adresse IP. Rien n'est téléchargé sans votre clic.
- Chaque version est signée avec une clé propre à Chipper. Un fichier modifié, non signé ou plus ancien est refusé, et l'application en place n'est pas touchée.
- Sur macOS, le trousseau peut redemander votre accord après une mise à jour si l'agent est configuré.

### Construire soi-même

Prérequis : Node.js 22 ou plus et, sur macOS, [Rust](https://rustup.rs) 1.88 ou plus. Sur macOS :

```sh
git clone https://github.com/MandaNyAina/Chipper-Browser.git
cd Chipper-Browser
npm install
npm run package
ditto "out/Chipper Browser-darwin-arm64/Chipper Browser.app" "/Applications/Chipper Browser.app"
```

L'application est signée « ad hoc » et n'est pas notariée. Construite sur votre machine, elle s'ouvre normalement. Elle propose elle aussi les mises à jour publiées.

### Développer

```sh
npm start            # compile et lance
npm test             # tests unitaires (vitest)
npm run typecheck    # tsc --noEmit, mode strict
npm run lint         # eslint, règles strictes avec types
npm run e2e:agent    # l'agent de bout en bout : vraie application, pages locales, modèle scripté
npm run e2e:requests # les requêtes, sur un site local, dans la vraie application
npm run e2e:suggest  # les suggestions de la barre d'adresse, dans la vraie application
npm run e2e:agent-browser # Chipper Agent Browser, avec un serveur témoin qui ne doit rien recevoir
npm run e2e:playwright # les tests exportés, avec Playwright (hors de `npm test`)
npm run helper:build # le programme des passkeys, pour npm start (macOS, Rust)
npm run helper:test  # ses tests
npm run e2e:passkey  # une passkey de bout en bout, avec un faux téléphone
npm run e2e:update   # une vraie mise à jour de l'application empaquetée
npm run e2e:packaged # l'agent dans l'application empaquetée (après npm run package)
```

Les données de l'application vivent dans `~/Library/Application Support/Chipper/` : `blocklist.txt`, `bookmarks.json`, `history.json`, `agent/` (réglages, clé chiffrée, autorisations, conversations, notes et rapports de l'agent), `library/` (actions et tests, et leur dernier résultat dans `library/runs/`), le cache des listes de pub et le profil Chromium. Supprimer ce dossier remet le navigateur à zéro.

## Architecture

```
.
├─ src/shared/    logique pure, sans import d'Electron, testée : barre d'adresse,
│                 motifs de blocage, politique des popups, plein écran, pont, DNS…
├─ src/main/      processus principal : fenêtre, onglets, schéma chipper://,
│                 filtre de requêtes (liste perso, puis moteur de pub), magasins
├─ src/agent-browser/ la seconde application, Chipper Agent Browser
├─ src/agent/     processus de l'agent : modèle et outils, sans accès aux onglets
├─ src/preload/   donne `window.cefQuery` aux pages chipper:// uniquement
├─ skills/        consignes fournies à l'agent : navigateur (et rapports), tests d'un site, automatisation par requêtes
└─ ui/            barre d'outils et pages internes (accueil, blocage, historique, agent,
                  bibliothèque, réglages)
```

La règle du dépôt : **toute décision se prend dans `src/shared/`**, en fonctions pures avec des tests, et le processus principal ne fait que la brancher sur Electron. Le détail des choix, des mesures et de ce qui n'est pas fait est dans [`docs/development.md`](docs/development.md).

Chipper a d'abord été écrit en Rust sur CEF, dont les binaires ne lisent pas la vidéo H.264/AAC/HLS. Cette version est conservée dans la branche `archive/rust`.

## État du projet

Chipper est un projet personnel, utilisable au quotidien mais jeune. Ce qui n'est pas fait ou pas parfait :

- **Pas encore porté** depuis l'ancienne version Rust : la règle « tab-under » (redirection d'onglet par une pub) et le filtrage cosmétique. Le blocage est réseau seulement.
- **Agent, requêtes, actions et tests** : essayés avec un modèle scripté et des pages locales, pas encore avec un vrai fournisseur ni sur de vrais sites.
- **Passkeys** : seulement depuis un téléphone, et seulement sur macOS.
- **Téléchargements refusés** en bloc : il n'y a pas encore de confirmation.
- **Lecteurs vidéo** : Vidzy, Uqload, Filmoon et Dood sont testés et lisent ; **Voe ne démarre pas** (cause pas encore trouvée) et Dood peut demander une vérification Cloudflare.
- **Distribution** : signature ad hoc, pas de notarisation, chiffrement des cookies désactivé (il déclencherait une demande de trousseau à chaque build).
- **Plate-forme** : macOS Apple Silicon ; Windows et Linux x64 en bêta.
