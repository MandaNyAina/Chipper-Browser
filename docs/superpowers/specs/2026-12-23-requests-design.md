# Automatiser par requêtes (XHR / fetch)

Date : 2026-12-23. Brique ajoutée juste après « enregistrer et rejouer » (2026-12-23-action-library),
avant la réparation automatique.

## Intention
Fiabiliser les automatisations : l'agent a deux moyens d'arriver au même résultat, **agir dans la page**
ou **envoyer les requêtes du site**. Il choisit le meilleur, ou suit la méthode demandée.

## Principe : un seul moteur
Tout repose sur Chipper et son navigateur : **un** moteur d'exécution, **une** librairie et un format,
**une** barrière de validation. Une requête n'est qu'une sorte d'étape de plus ; une même action peut
mêler des clics et des requêtes. Ce qui pilote le moteur : la demande de l'utilisateur, les skills, et les
connaissances (notes en mémoire et entrées de la librairie, décrivant ce qui marche sur un site). Les
briques suivantes (réparation, MCP, API, pipeline) s'ajoutent à ce même moteur, sans second chemin.

## Objectifs
- Observer les requêtes d'un site, comprendre leur logique (paramètres, en-têtes, jetons, enchaînements).
- Envoyer des requêtes avec la session de l'utilisateur, lire **et écrire**.
- Les enregistrer dans la librairie et les rejouer sans IA.
- Attendre les réponses en continu (chat, réponses diffusées).
- Un skill par type de tâche, modifiable séparément.

## Hors périmètre et anti-objectifs
Contourner un anti-robot ou un captcha ; un client HTTP hors du navigateur ; exporter des cookies ;
écrire un secret dans un fichier ou le donner au modèle ; requêtes dans un test E2E (un test reste dans
le navigateur).

## Approches envisagées
- **A. Depuis la page du site** (retenue) : la requête part du site lui-même, le navigateur joint la
  session, les jetons sont repris sur place. Demande d'ouvrir la page.
- **B. Depuis le cœur de Chipper** : sans page, mais souvent refusée (origine, jetons) et oblige à lire les cookies.
- **C. Client HTTP externe avec cookies exportés** : tourne sans navigateur, mais met les sessions dans des fichiers.

## Observer
Deux outils pour l'agent : la liste des requêtes vues dans son onglet (méthode, adresse, statut, type,
taille) et le détail d'une requête. Avant d'atteindre le modèle, cookies, `Authorization`, `Set-Cookie`,
jetons et formes de clés sont **remplacés par des références** (`{{cookie:x}}`, `{{header:y}}`). Les corps
sont plafonnés. Lire une réponse d'un compte listé marque la conversation comme pour une page.

## Envoyer
Un outil : méthode, adresse https publique, en-têtes, corps. Exécutée par `fetch` dans un contexte isolé
de la page, à l'origine du site. Les références sont remplies par le navigateur au moment de l'envoi :
cookie lisible, balise `meta`, stockage du site, ou champ d'une réponse précédente.
**Une référence n'est envoyée qu'à l'origine d'où elle vient.** Les redirections vers une autre origine sont refusées.

## Validation
- `POST`, `PUT`, `PATCH`, `DELETE` : toujours demandée. La carte montre méthode, adresse, corps entier et
  noms des en-têtes.
- « Always » vaut pour (site, méthode, chemin exact, et pour GraphQL : type, nom et empreinte du texte de
  l'opération). Une autre opération à la même adresse redemande. Le corps peut changer : la carte le dit.
- `GET` et `HEAD` : libres, avec les mêmes règles que l'ouverture d'une adresse (comptes listés, adresses
  locales refusées, adresse composée).
- Une écriture au résultat incertain n'est jamais répétée.

## Choisir la méthode
- L'utilisateur précise : on la suit ; si elle ne marche pas, l'agent le dit avant d'essayer l'autre.
- Rien de précisé, **lecture** : l'agent peut essayer les deux et garde la plus stable (les requêtes quand
  elles rendent des données structurées).
- **Écriture** : une seule méthode, jamais les deux. Il choisit avant d'envoyer.
- Si le site refuse les requêtes (signature, anti-robot), il passe par le navigateur.

## Librairie
Nouvelle étape, dans les actions seulement (refusée dans un test) :

    { "do": "request", "method": "GET", "url": "https://.../orders?from={debut}",
      "headers": { "x-csrf-token": "{{meta:csrf-token}}" }, "body": null,
      "extract": [{ "path": "data.orders", "as": "commandes" }] }

`{param}` et références comme ci-dessus ; aucune valeur secrète dans le fichier. Au rejeu : statut 2xx
attendu ; 401 ou 403 donnent « connexion requise » ; un champ attendu absent donne « échoué » ; une
lecture est retentée une fois, une écriture jamais.

## Réponses en continu
Détectées (`text/event-stream`, réponse longue en morceaux) : on attend la fin, ou un silence de 3 s,
avec un délai maximum (60 s par défaut, réglable par étape). Un chat en WebSocket se suit dans la page :
on attend que le texte ne change plus. Délai dépassé : `échoué`, avec ce qui a été reçu.

## Précisions (après relecture technique ; elles complètent ou remplacent ce qui précède)
Les trois premiers points ont été validés par l'utilisateur le 2026-12-23.

1. **Portée d'« Always ».** La règle fige tout (adresse et paramètres, en-têtes, forme et valeurs
   du corps) sauf les champs que l'utilisateur marque comme variables sur la carte. Pas d'« Always » pour ce
   qui peut être un paiement, un lot GraphQL, une opération connue par sa seule empreinte, ou une requête
   qu'on ne sait pas lire entièrement.
2. **Secrets : protection au mieux, pas garantie.** Rien n'est enregistré pendant que
   l'utilisateur a la main ; les corps contenant la valeur d'un champ mot de passe ou carte ne sont pas
   montrés ; toute valeur égale à un cookie, une entrée de stockage ou un en-tête d'authentification vu est
   masquée, y compris encodée ; les longues chaînes d'aspect aléatoire sont masquées. Le reste est un risque
   écrit dans le README.
3. **Destination d'une référence** (élargi le 2026-12-23 : l'utilisateur veut que cela marche sur tous les
   sites). Deux cas. Une valeur que la page a été vue envoyer part au même endroit (même origine, même
   en-tête ou champ). Une valeur **jamais vue envoyée** peut partir vers **son propre site** (même domaine
   enregistrable, sous-domaines compris), dans un en-tête ou un champ, **après validation** : la carte dit
   que la page n'a pas été vue l'envoyer là et nomme la destination. Dans les deux cas, jamais dans une
   adresse, jamais vers un autre site, et la valeur est masquée dans les réponses. Risque accepté : un
   modèle trompé peut placer un jeton au mauvais endroit du même site si l'on valide sans lire.

Mes choix pour le reste :
- **Références** structurées (`{"ref":"meta","name":"csrf-token"}`) et non `{{…}}`, déjà pris par
  l'échappement. `header` vient de la dernière requête correspondante de la page ; absente, échec clair.
- **Redirections et service worker** : chaque saut est contrôlé par l'interception `Fetch` du protocole de
  débogage. Le service worker ne reçoit pas les requêtes du monde isolé : rien à contourner. Une
  écriture qui échoue après envoi est incertaine.
- **Observation** : un enregistreur borné, en mémoire, dans le processus principal (les tampons réseau sont
  aujourd'hui à 0). Les workers ne sont pas couverts. La liste comme le détail marquent les comptes.
- **Flux** : suivis hors de la limite de 20 s par opération, arrêtables par Stop. Seuls un flux fermé ou un
  marqueur de fin déclaré valent succès ; un silence donne « partiel ».
- **Carte** : valeurs des en-têtes visibles ; les en-têtes qui changent la méthode sont refusés. Un `GET`
  n'est libre que si la page a été vue envoyer ce chemin avec ces noms de paramètres ; sinon il demande.
- **Barrière** : un nouveau type d'action `request`, identifié par l'empreinte de la requête exacte ; envoi
  seulement depuis le document approuvé.
- **Fichier** : version 2 pour les entrées à requêtes, la version 1 reste lue. Corps en arbre, paramètres
  seulement comme valeurs entières, chaque valeur relue à l'enregistrement.
- **Rejeu** : 401 ou redirection vers une connexion donnent « connexion requise » ; 403 ou un type de contenu
  inattendu donnent « échoué ».
- **Ordre** : un essai technique sur le site local, puis la lecture, puis l'écriture.

Décisions du 2026-12-23 (elles priment) :
- **Lectures** : un `GET` ou `HEAD` dont l'adresse évoque un achat n'est pas traité comme un achat.
- **« Always » sur les écritures** : une fois accordé, `POST`, `PUT`, `PATCH` et `DELETE` partent sans
  nouvelle demande, pour la même requête (champs variables déclarés mis à part). Après un résultat
  incertain ou un refus du site, elle redemande.

Décision du 2026-12-23, la plus récente (elle prime sur tout ce qui précède à propos d'« Always ») :
- **« Always » n'a aucune exclusion.** Il est proposé pour toute action à valider, paiement, suppression et
  lot GraphQL compris, et une fois accordé l'action part sans demander. L'utilisateur a accepté en
  connaissance de cause, « même pour un drop database ». Une règle couvre la même action (les mêmes
  champs fixes), pas les autres. Aucun envoi n'est répété automatiquement dans une même exécution.
- **HTTP/3** reste activé.

## Skills
- `skills/browser` : agir dans la page (existant).
- `skills/requests` (nouveau) : observer, comprendre, rejouer une requête ; références ; quand préférer
  chaque méthode ; règles d'écriture.
- `skills/e2e-testing` : navigateur uniquement.
- `skills/report` : inchangé.

## Réussite
Sur un site de test local avec session, jeton anti-CSRF et flux diffusé : l'agent lit une liste par
requête, crée un élément après validation, les deux actions se rejouent sans IA ; aucun secret dans le
fichier ni dans ce que voit le modèle ; une réponse diffusée est attendue en entier.

## Limites connues
Certains sites signent leurs requêtes ou bloquent les automates : les requêtes n'y marcheront pas, et le
navigateur reste la voie. Une requête enregistrée casse quand le site change son API.
