# Agent IA dans Chipper : socle et pilotage du navigateur

Statut : en attente d'approbation (2026-12-22). Couvre les parties 1 et 2 de la feuille de route ci-dessous.
Les points marqués **(proposé)** sont des choix de conception non encore validés.

## Intention

« Ask » devient un agent qui fait le travail dans le navigateur, avec les comptes déjà connectés :
chercher et produire un rapport, analyser des statistiques de vente sur Shopify. La différence visée
(partie 3) : l'agent enregistre ce qu'il a fait sous forme d'action déterministe, réutilisable, pour
dépenser de moins en moins de tokens sur les tâches répétées.

## Feuille de route

| Partie | Contenu | Spec |
|---|---|---|
| 1. Socle | providers, agent dans Ask, skills, mémoire | ce document |
| 2. Navigateur | outils de pilotage, validation, rapports | ce document |
| 3. Actions | enregistrer, nettoyer par une IA, rejouer | à venir |
| 4. Partage | librairie publique (API + base de données) | reportée |

Tout est privé et local. Pas de base de données dans les parties 1 à 3.

## Objectifs

- Choisir un provider dans les réglages : Anthropic, OpenAI, AWS Bedrock, OpenRouter, Ollama.
- Poser une demande dans Ask et voir l'agent travailler dans un onglet, étape par étape.
- Deux skills fournis : usage du navigateur (générique) et rédaction de rapport.
- Mémoire de conversation dans un dossier du profil.
- Validation avant tout envoi, achat ou suppression, avec des autorisations « fais-le directement »
  accordées une à une.

## Hors périmètre

Enregistrement et rejeu d'actions (partie 3) ; partage ; synchronisation ; Replicate (LangChain JS
n'y expose qu'un modèle de complétion, sans appel d'outils) ; skills ajoutés par l'utilisateur ;
téléchargement ou envoi de fichiers ; tâches planifiées ou en arrière-plan sans fenêtre ; plusieurs
tâches en parallèle.

## Ce qui ferait échouer le projet

- L'agent envoie, achète ou supprime sans accord.
- Une page web détourne l'agent (instructions cachées, fuite de données, autorisation forgée).
- La navigation normale devient plus lente ou moins sûre quand l'agent n'est pas utilisé.
- Une clé d'API ou un mot de passe finit dans un fichier en clair, un journal ou un prompt.

## Existant et contraintes

- App vivante : `electron/` (Electron 45.8.2, Node 24.24.0 embarqué, TypeScript strict, CommonJS,
  vitest). Le `CLAUDE.md` à la racine décrit l'ancienne version Rust : suivre les conventions du code
  Electron (logique pure testée dans `src/shared/`, colle Electron dans `src/main/`).
- Nos pages sont servies en `chipper://`, parlent au processus principal par un pont typé
  (`shared/bridge`, `shared/sender`) ; chaque page n'a droit qu'à ses opérations.
- Aujourd'hui Ask ouvre `https://claude.ai/new?q=…` (`shared/home.ts`).
- Les onglets sont des `WebContentsView` sur la session par défaut, persistante : les comptes
  connectés y restent.
- `deepagents` 1.18.0 (`createDeepAgent` : `model`, `tools`, `middleware`, `skills`, `memory`,
  `backend`, `checkpointer`, `interruptOn`, `permissions`).
- Paquets modèles : `@langchain/anthropic`, `@langchain/openai`, `@langchain/aws`
  (`ChatBedrockConverse`), `@langchain/openrouter`, `@langchain/ollama`.
- App signée ad hoc, fuses durcis, asar avec contrôle d'intégrité (`scripts/package.mjs`).

## Approches envisagées

| | Principe | Pour | Contre |
|---|---|---|---|
| **A. Processus séparé (retenue)** | deepagents dans un `utilityProcess`, pilotage par le protocole DevTools exécuté côté principal | plantage ou charge isolés, clics fiables et enregistrables | messagerie à écrire |
| B. Processus principal | même pilotage, deepagents dans le cœur | plus simple | un blocage fige le navigateur |
| C. Scripts injectés | JavaScript dans la page | le plus simple | clics refusés, cadres inaccessibles, page capable de tromper l'agent |

A est retenue parce que l'agent lit des pages inconnues et appelle des services lents.

## Architecture

```
panneau chipper://agent  <->  processus principal  <->  processus agent (utilityProcess)
      (affiche, valide)        (onglets, CDP,            (deepagents, modèle,
                                politique, fichiers)       skills, mémoire)
                                      |
                                 onglet de l'agent
```

- Le processus agent n'a aucun accès aux onglets. Chaque outil navigateur est une requête typée et
  bornée en taille, exécutée par le processus principal.
- **La politique de validation vit dans le processus principal**, au moment d'agir. Ni le modèle ni
  le processus agent ne peuvent la contourner. `interruptOn` de deepagents n'est pas la barrière.
- Le processus agent démarre à la première demande, pas au lancement du navigateur.
- S'il meurt, la tâche est marquée interrompue ; le navigateur continue.

## Interface **(proposé)**

- **Panneau latéral** à droite (`chipper://agent`) qui réduit la zone de l'onglet : conversation,
  étapes en direct, demandes de validation, bouton Arrêter, tokens consommés par tâche, liste des
  conversations passées.
- **Depuis l'accueil**, Ask ouvre le panneau et lance la demande. Sans provider configuré, Ask garde
  le comportement actuel (claude.ai) et propose d'ouvrir les réglages.
- **`chipper://settings`** : provider, modèle, identifiants, bouton « Tester » (vérifie la connexion
  et l'appel d'outils), autorisations accordées (révocables), liste « Mes comptes ».

```
+--------------------------------------------------------------------+
| onglets / barre d'adresse                                          |
+-------------------------------------------+------------------------+
|                                           | Agent         [Arrêter]|
|   onglet piloté par l'agent               | ✓ ouvre google.com     |
|                                           | ✓ lit les résultats    |
|                                           | ⚠ Cliquer « Publier »  |
|                                           |   sur admin.shopify    |
|                                           | [Oui] [Toujours] [Non] |
+-------------------------------------------+------------------------+
```

## Providers et identifiants

- Un provider actif à la fois, avec son nom de modèle en texte libre et une valeur par défaut.
- Anthropic, OpenAI, OpenRouter : clé d'API. Bedrock : région et clés AWS. Ollama : adresse, par
  défaut `http://localhost:11434`.
- La qualité est validée avec un modèle distant performant. Avec Ollama, on garantit la connexion et
  l'appel d'outils, pas la réussite des tâches par de petits modèles. **(proposé)**
- Secrets chiffrés avec `safeStorage` (trousseau macOS) dans le profil. Si le chiffrement est
  indisponible, on refuse d'enregistrer. Une clé n'est jamais renvoyée à une page (seulement
  « configurée / non configurée ») et n'est transmise qu'au processus agent.

## Outils navigateur

`open_url`, `snapshot` (arbre d'accessibilité avec références d'éléments), `read_text`, `click`,
`type`, `select`, `press_key`, `screenshot`, `scroll`, `wait`, `go_back`, `ask_user`, `save_report`.

- Pas d'outil d'exécution de JavaScript arbitraire.
- `screenshot` sert aux graphiques illisibles en texte. Il n'est offert qu'aux modèles qui lisent les
  images, avec une taille bornée et les champs mot de passe et carte masqués. **(proposé)**
- L'utilisateur continue à naviguer pendant une tâche : l'onglet de l'agent travaille même masqué. S'il
  agit lui-même dans cet onglet, l'agent se met en pause. Au moment d'agir après une validation,
  l'élément est revérifié ; s'il a changé, on redemande. **(proposé)**
- L'agent n'agit que dans les onglets qu'il a ouverts. Il partage les sessions connectées.
- Refusés : `file:`, `chipper:`, `localhost` et réseau privé, et tout ce que la liste de blocage ou le
  bloqueur refusent déjà.
- L'agent ne lit ni ne remplit les champs mot de passe et carte bancaire. Devant une connexion, il
  s'arrête et demande à l'utilisateur de se connecter lui-même.
- Chaque appel est décrit par une structure typée (outil, site, description stable de l'élément :
  rôle, nom accessible, position dans la page), conservée avec la conversation. La partie 3 en partira.

## Politique de validation

Module pur `shared/agent-policy`, testé par table de vérité. Il reçoit les faits d'une action et rend
`autoriser`, `demander` ou `refuser`. **En cas de doute : demander.**

- Sans demande : lire, faire défiler, suivre un lien `http(s)` présent dans la page, déplier un menu
  ou changer d'onglet à l'intérieur d'une page, saisir et lancer une recherche.
- Avec demande : envoi de formulaire, bouton non reconnu comme inoffensif, Entrée dans un formulaire,
  libellé d'envoi, d'achat, de publication ou de suppression, lien dont le libellé ou l'adresse
  désigne une telle action.
- Une adresse **composée par le modèle** vers un site pas encore visité et portant des paramètres
  demande validation (fuite de données). Les recherches sur le moteur par défaut sont exceptées.
- Le modèle peut rendre une action plus stricte, jamais moins.

**Mes comptes (niveau « Équilibré », retenu)** : l'utilisateur liste dans les réglages les sites où
sont ses comptes (ex. `admin.shopify.com`).

- Sur ces sites, les filtres, onglets, sélecteurs de date et la pagination passent sans demande quand
  ils sont reconnus comme tels. Les écritures et les boutons non reconnus demandent.
- Dès que la conversation a lu l'un de ces sites, tout ce qui part vers un autre site (ouvrir une
  adresse, suivre un lien, saisir, rechercher) demande validation. La règle dure toute la conversation,
  car les données restent dans le contexte du modèle. **(proposé)** Les règles « Sans demande » ci-dessus
  ne s'appliquent librement qu'avant cela.
- La protection ne couvre que les sites listés : le README et les réglages le disent.
- Approches écartées : « Prudent » (trop d'interruptions) et « Fluide » (fuite seulement documentée).

**« Toujours » (proposé)** : la règle vaut pour *cette action sur ce site* (type, origine, chemin,
description de l'élément). Si l'élément ne correspond plus exactement, on redemande. Pour un achat,
la règle porte un montant maximum et la devise (champ prérempli avec le total affiché, modifiable) ; si le total affiché ne peut pas être lu sans
ambiguïté, on redemande. Les règles sont listées et révocables dans les réglages.

La validation ne peut venir que du panneau (nouvel expéditeur du pont). Sans réponse, rien ne se
passe.

**Limite connue** : certaines pages enregistrent à la frappe, sans clic d'envoi. La politique ne peut
pas le voir. L'agent ne saisit que dans les champs nécessaires à la tâche et chaque saisie apparaît
dans les étapes.

## Skills, mémoire, fichiers

- Skills fournis avec l'app, en lecture seule : `skills/browser/SKILL.md` (observer avant d'agir,
  vérifier après, chercher, s'arrêter si bloqué ; Google n'est qu'un exemple) et
  `skills/report/SKILL.md` (structure, sources citées, distinguer faits et analyse).
- Dans le profil, `agent/` : `conversations/` (un fichier par conversation), `memory/AGENTS.md`
  (notes durables), `reports/`, `approvals.json`. Fichiers privés (0600, dossiers 0700), écriture
  atomique, lecture bornée, jamais d'écrasement d'un fichier illisible (comme les favoris).
- Le backend de fichiers de deepagents est confiné à `agent/memory/` et aux skills ; il n'atteint ni
  `approvals.json` ni les identifiants. Pas de shell.
- Écrire dans la mémoire durable demande validation : une page piégée ne doit pas laisser une
  instruction qui revient à chaque tâche.
- Les conversations sont listables et supprimables depuis le panneau.
- Les rapports sont en Markdown, affichés dans le panneau sans `innerHTML`, avec « Afficher dans le
  Finder ».

## Sécurité et limites

- Le texte des pages est présenté au modèle comme une donnée non fiable. La protection réelle est la
  politique ci-dessus, pas la consigne.
- Limites par tâche : nombre d'étapes (50 par défaut), taille de ce qui est lu à chaque étape.
  Arrêter interrompt aussi l'appel au modèle.
- Aucune donnée de page ni clé dans les journaux.
- Le README doit dire qu'avec un provider distant, la demande **et le contenu des pages lues** lui
  sont envoyés ; avec Ollama, ils restent sur la machine.

## Vérification

- Tests unitaires : politique, analyse des messages, stockage, configuration des providers.
- Bout en bout avec un faux modèle à réponses écrites et des pages locales (exception au refus de
  `localhost` réservée aux tests, hors app empaquetée) : une recherche suivie d'un rapport ; un
  formulaire qui exige validation ; un refus ; une sortie vers un autre site après lecture d'un
  compte listé ; une page avec instructions piégées.
- Acceptation, une fois le provider configuré par l'utilisateur : « cherche des informations sur l'IA
  et fais un rapport » ; « analyse mes ventes Shopify » avec un compte déjà connecté.

## Laissé au réalisateur

Découpage en modules, protocole de messages, rendu Markdown, emplacement des skills dans le paquet
(vérifier la lecture depuis l'asar par un `utilityProcess`), prise en charge des cadres d'une autre
origine (les statistiques Shopify doivent être lisibles), interaction entre les clics par CDP et la
politique des popups (elle compte les gestes réels).
