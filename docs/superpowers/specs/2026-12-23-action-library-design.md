# Librairie d'actions et de tests : enregistrer et rejouer

Date : 2026-12-23. Première des quatre briques : **1. enregistrer et rejouer** (ce document),
2. réparation automatique, 3. serveur MCP, 4. API et exécution en pipeline.

## Intention
Une tâche faite une fois avec l'IA devient un fichier rejouable **sans IA** : on dépense de moins en
moins de tokens et l'automatisation devient fiable. Deux sortes d'entrées, un seul moteur :
- **action** : va chercher ou fait quelque chose, et rend les données lues ;
- **test** : répond `réussi` ou `échoué`.

## Objectifs
- Proposer « Save as action » / « Save as test » à la fin d'une tâche de l'agent.
- Rejouer depuis Chipper sans aucun fournisseur configuré.
- L'agent de Ask peut lancer une entrée comme une brique au lieu de refaire la navigation.
- Un fichier de librairie se copie sur une autre machine avec Chipper et y tourne.

## Hors périmètre
Réparation automatique, MCP, API, runner sans interface, version Linux, partage public,
enregistrement des clics faits à la main par l'utilisateur.

## Contraintes
- Aucun mot de passe, numéro de carte, clé, cookie ni donnée lue sur une page dans un fichier de librairie.
- Un fichier ne porte **aucune autorisation** : copier un fichier ne donne le droit de rien envoyer ni acheter.
- La barrière de validation actuelle s'applique au rejeu (`src/shared/agent-policy.ts`), autorisations
  « Always » de la machine comprises, et la règle des comptes listés aussi.
- Au moindre doute le rejeu échoue ; il ne devine jamais un élément.
- Rien de propre à macOS dans le format, la recherche d'éléments et le moteur.

## Approches envisagées
- **A. Étapes JSON qui décrivent les éléments** (retenue) : rejouées par le pilotage de Chipper, avec les
  mêmes sessions et validations. Demande d'écrire la recherche d'éléments et le moteur.
- **B. Scripts Playwright** : tournent sans Chipper, mais perdent sessions et validations.
- **C. Sélecteurs techniques bruts** : rapide, casse au moindre changement de page.

## Le fichier
`library/<identifiant>.json` dans le dossier du profil, un fichier par entrée, écriture atomique,
taille plafonnée, version de format. Un fichier illisible ou d'une version inconnue est listé comme tel,
jamais réécrit.

    { "version": 1, "name": "Rapport des ventes", "kind": "action", "description": "...",
      "params": [{ "name": "periode", "default": "30 jours" }],
      "steps": [
        { "do": "open", "url": "https://admin.shopify.com/..." },
        { "do": "click", "target": { "role": "button", "name": "Date range", "within": ["Analytics"] } },
        { "do": "select", "target": { "role": "combobox", "name": "Period" }, "value": "{periode}" },
        { "do": "read", "target": { "role": "heading", "name": "Sales over time" }, "as": "ventes" } ] }

Étapes : `open`, `click`, `type`, `select`, `press`, `read`, `expect` (un texte est affiché).
Une cible est décrite par son rôle, son nom accessible, les noms des zones qui la contiennent
(titre, formulaire, dialogue) et l'origine de son cadre. Jamais par un `ref` de l'agent.
`{paramètre}` est admis dans `value`, `text`, `url` (encodé) et `expect`.

## Enregistrer
- Seules les actions de l'agent qui ont **réussi** sont retenues, dans l'ordre. `snapshot`, `scroll`,
  `wait` et `screenshot` ne le sont pas. `read_text` devient `read`.
- L'agent peut ajouter des vérifications `expect` pendant la tâche. Elles sont facultatives.
- Une tâche contenant une action au résultat incertain ne peut pas être enregistrée.
- Si l'agent a demandé à l'utilisateur d'agir (connexion, captcha), l'entrée le note et le rejeu
  s'arrête avec « connexion requise » si la page ne permet pas de continuer.
- **Nettoyage par l'IA** avant enregistrement : retirer les détours, nommer les valeurs qui doivent
  devenir des paramètres. Il ne peut que **supprimer** des étapes ou remplacer une valeur par un
  paramètre, jamais ajouter ni modifier une action ; le programme le vérifie. S'il échoue, on propose
  l'enregistrement brut.
- L'utilisateur voit la liste des étapes et les paramètres, puis confirme. Rien n'est enregistré sans lui.

## Rejouer
- Le processus principal exécute les étapes dans un onglet à part, sans le processus de l'agent.
- Chaque cible doit correspondre à **exactement un** élément, attendu jusqu'à 15 s ; zéro ou plusieurs
  font échouer l'étape.
- Résultat : `réussi`, `échoué` (numéro d'étape, raison), `refusé` (l'utilisateur a dit non) ou
  `connexion requise`. **Un test réussit quand toutes ses étapes passent.**
- Une action rend aussi les textes lus, affichés dans le panneau, avec un bouton « Analyze with AI ».
- Le dernier résultat de chaque entrée est gardé, sur la machine seulement.

## Interface
- `chipper://library` : liste (actions, tests), dernier statut, lancer avec ses paramètres, voir les
  étapes, supprimer.
- Panneau : boutons d'enregistrement en fin de tâche ; étapes et demandes de validation pendant un rejeu.
- Une seule exécution à la fois, agent ou rejeu ; **Stop** vaut pour les deux.
- Textes en anglais, comme le reste de l'application.

## L'agent et la librairie
Deux outils : lister les entrées (nom, description, paramètres) et en lancer une. Les validations
s'appliquent comme pour ses propres actions, et les textes lus comptent comme des pages lues.

## Skill `e2e-testing`
Consignes pour enregistrer un test : un seul objectif, passer par des éléments nommés, finir sur l'écran
qui prouve la réussite et l'ajouter en `expect`, ne pas faire d'achat réel sans que la demande le dise.

## Réussite de cette brique
Sur un site de test local : enregistrer un test depuis Ask, le rejouer deux fois sans fournisseur,
il réussit ; on renomme un bouton, il échoue à la bonne étape. Copié dans un autre profil, il tourne.

## Précisions (mes choix, après relecture technique)
Elles complètent ou remplacent les sections ci-dessus.

- **Lire.** `read` vise une zone nommée, avec un nouvel outil de l'agent ; sans cible, il lit toute la page.
- **Éléments répétés.** Une cible peut préciser la ligne ou le bloc qui la contient :
  `"row": "{commande}"`. Ce texte est un paramètre, ou une valeur confirmée à l'enregistrement. La règle
  « exactement un élément » reste. L'unicité est vérifiée dès l'enregistrement : une étape qu'on ne sait
  pas désigner sans ambiguïté (y compris un contrôle sans nom) empêche d'enregistrer, et elle est nommée.
- **Données de page.** La contrainte vise les secrets et les textes lus. Un nom d'élément ou une adresse
  peut contenir un nom ou un numéro visible sur la page : l'écran d'enregistrement montre chaque étape et
  propose d'en faire un paramètre.
- **`within`** : dialogues, formulaires et régions nommés qui contiennent l'élément, et le titre qui le
  précède. La même fonction sert à enregistrer et à retrouver.
- **Trace.** Les étapes sont capturées à part au moment de l'action, pas reconstruites depuis la conversation.
- **Étapes ajoutées** : `back`, `scroll` (le nettoyage peut le retirer). `press` porte la cible de
  l'élément actif. Un `open` de l'adresse de départ est ajouté en tête. Si l'utilisateur a agi dans
  l'onglet sans qu'on le lui demande, la tâche ne s'enregistre pas.
- **`sensitive`** est gardé sur l'étape : il ne fait que durcir la validation.
- **Connexion requise** : une cible manque et la page montre un champ de mot de passe.
- **`expect`** : nouvel outil ; texte visible contenant la phrase, attendu jusqu'à 15 s.
- Une adresse à paramètres vers un site non encore visité demande une validation à chaque rejeu ; l'écran
  d'enregistrement le dit.
- **Entrée lancée par l'agent** : elle compte pour une action, utilise les origines visitées et marquées
  de la conversation, et une telle tâche ne s'enregistre pas dans cette version.
- Résultat incertain au rejeu : `échoué`, « l'action a peut-être eu lieu », sans nouvel essai.

## Laissé à l'implémentation
Noms de modules, forme exacte des messages, mise en page de `chipper://library`, bornes précises.
- **Adresse fixe** (décision du 2026-12-23) : au rejeu, une adresse sans paramètre n'est pas traitée comme composée ; les autres règles s'appliquent.
