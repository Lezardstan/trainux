# Trainux

> [!WARNING]
> **Projet entièrement vibecodé.** Tout le code, les tests, les textes et le contenu pédagogique
> de Trainux ont été écrits par une IA (Claude, d'Anthropic) à partir de cahiers des charges
> rédigés par l'auteur. Aucune ligne n'a été écrite à la main. Le projet est testé
> automatiquement (plus de 430 tests), mais il n'a pas fait l'objet d'un audit humain :
> relisez-le avant de l'exposer sur Internet.

Trainux est un site d'entraînement à l'administration Linux, en français et en anglais.
On y apprend en jouant, avec trois modes :

- **Quizz** : 800 questions (QCM et réponses libres) réparties en 8 catégories (dont les expressions régulières) et 5 niveaux,
  avec chrono facultatif, séries et bonus.
- **Shell** : 85 exercices à réaliser dans un terminal Linux simulé dans le navigateur
  (fichiers, droits, comptes, services, réseau…). Aucune commande n'est exécutée sur une vraie
  machine : le serveur simule le système de fichiers et environ 70 commandes.
- **Défi du jour** (`/daily-script`) : un script bash à écrire chaque jour, le même pour tous
  les joueurs d'un palier. Éditeur à gauche, terminal de test à droite ; seul le script, rejoué
  sur un système neuf, valide le défi. Les invités ont un défi intermédiaire, les joueurs montent
  d'un palier à chaque réussite. Succès de série à 5, 10, 30, 100 et 365 jours.

Autour des modes :

- **Maxwell**, un petit daemon assistant : il donne des conseils à la demande (ils coûtent des
  points) et réagit à ce que fait le joueur (faute de frappe, commande absente, geste dangereux,
  bilan de fin de partie…). Uniquement des règles et des textes écrits à l'avance : aucune IA,
  aucun appel réseau.
- **Comptes** avec points, niveaux, classement, succès et photo de profil ; **mode invité**
  sans inscription (rien n'est enregistré).
- **Console d'administration** séparée : comptes, questions, exercices, défis du jour (programmation), niveaux, succès,
  réactions de Maxwell, import et export YAML/JSON, paramètres, sauvegardes, journal.

## Technique

- Node.js 22, TypeScript, [Fastify](https://fastify.dev), SQLite (better-sqlite3), gabarits Eta.
- Deux services : `trainux-web` (site public) et `trainux-admin` (console, réseau local seulement).
- Pages rendues par le serveur, utilisables sans JavaScript ; politique CSP stricte (aucun script
  ni style en ligne).
- Sécurité : sessions côté serveur, jetons CSRF, mots de passe argon2id, limitation de débit,
  verrouillage après échecs de connexion, simulateur sans exécution réelle et bornes sur tous
  les calculs.
- Déploiement visé : Rocky Linux 10, paquet RPM, systemd, SELinux, firewalld, derrière un
  reverse proxy HTTPS.

## Démarrage rapide (développement)

Prérequis : Node.js 22 ou plus récent, npm. Si `npm ci` doit compiler un module natif :
un compilateur C++, `make` et Python 3.

```
git clone git@github.com:Lezardstan/trainux.git
cd trainux
npm ci                 # dépendances, versions exactes de package-lock.json
npm run build          # compilation TypeScript vers dist/

export TRAINUX_ENV=development
export TRAINUX_DB_PATH="$PWD/dev.db"
export TRAINUX_BIND_HOST=127.0.0.1    # facultatif : n'écouter que sur cette machine
export TRAINUX_ADMIN_USER=root1
export TRAINUX_ADMIN_PASSWORD='Un-Mot-De-Passe-Provisoire-1!'

npm run start:admin    # console : http://127.0.0.1:3001 (crée la base, charge le contenu)
npm run start:web      # site :    http://127.0.0.1:3000 (autre terminal, mêmes variables)
```

Au premier démarrage, la console applique les migrations, crée le compte admin déclaré dans
les variables (mot de passe à changer à la première connexion) et charge les questions, les
exercices et les explications de départ.

Depuis un autre poste : `ssh -L 3000:127.0.0.1:3000 -L 3001:127.0.0.1:3001 utilisateur@serveur`.

## Compiler

### Le code

```
npm ci
npm run build          # TypeScript (src/, test/) vers dist/
```

Le résultat est dans `dist/` ; il se lance avec `npm run start:web` et `npm run start:admin`
(ou `node dist/src/web/main.js`, `node dist/src/admin/main.js`).

### Le paquet RPM (binaire d'installation)

Le livrable de Trainux est un paquet RPM pour Rocky Linux 10. Il contient le code compilé,
les dépendances de production, le contenu, les unités systemd (durcies) et l'outil
`trainux-setup` ; les étiquettes SELinux par défaut sont posées à l'installation. Il se construit **sur la machine cible** (ou une machine identique), car le
module SQLite est compilé pour sa version de Node :

```
sudo dnf install nodejs npm rpm-build openssl
git clone git@github.com:Lezardstan/trainux.git
cd trainux
packaging/build-rpm.sh                 # avec les tests
packaging/build-rpm.sh --skip-tests    # plus rapide
```

Le script travaille dans une copie temporaire (le clone n'est pas modifié) : il installe les
dépendances (`npm ci`), compile, lance les tests et `npm audit`, retire les outils de
développement, puis dépose le paquet dans `rpm/`, sous le nom
`trainux-<version>-<date de construction>.<arch>.rpm`. La version vient de `package.json`.

Si un module doit être compilé : `sudo dnf install gcc-c++ make python3`, puis relancer.

## Installer en production

```
sudo dnf install ./rpm/trainux-*.rpm      # crée aussi le certificat de la console
sudo trainux-setup init                   # pare-feu et filtrage : réseaux locaux détectés
```

**Seul le premier compte admin doit être renseigné** (dans `/etc/trainux/trainux.env`). Aucun
nom de domaine ni aucune adresse IP n'est à déclarer : les services écoutent sur toutes les
adresses, la console n'accepte que les réseaux privés, le site se sait en https grâce à
l'en-tête `X-Forwarded-Proto` du reverse proxy et accepte les formulaires venant de l'adresse
par laquelle la page a été ouverte. Les réglages réseau ne servent qu'à resserrer, par exemple
`trainux-setup init --proxy <ip-du-reverse-proxy>`.

Points à connaître :

- **Le reverse proxy doit transmettre les en-têtes `Host` et `X-Forwarded-Proto`** (en plus de
  `X-Forwarded-For`). Sans `Host`, les formulaires sont refusés ; sans `X-Forwarded-Proto`, les
  cookies ne sont pas marqués `Secure`. Exemple nginx dans le guide d'installation.
- **La console est aussi accessible depuis la machine elle-même**, ce qui permet de l'ouvrir
  par un tunnel SSH (`ssh -L 3001:127.0.0.1:3001 …`) sans ouvrir le port 3001.
- **Mise à jour d'une installation antérieure à la 0.3.1** : les anciens réglages d'adresses
  restent acceptés, rien n'est à changer. Le passage aux valeurs automatiques est décrit dans
  le guide (« Vie courante »).

La suite (premier compte admin, démarrage, reverse proxy, vérifications, mises à jour,
sauvegardes) est décrite pas à pas dans [`packaging/INSTALL.md`](packaging/INSTALL.md). Toute la
configuration passe par des variables d'environnement, documentées dans
[`packaging/trainux.env`](packaging/trainux.env).

## Commandes utiles

```
npm test             # compile puis lance tous les tests, avec la couverture
npm run audit        # failles connues des dépendances
npm run migrate      # applique les migrations de la base (TRAINUX_DB_PATH)
npm run start:web    # site public
npm run start:admin  # console admin
```

## Organisation du dépôt

```
src/core/            moteur : configuration, base, sessions, quizz, Shell, succès, Maxwell
src/core/maxwell/    l'assistant : règles, conseils, réactions
src/shell/           simulateur de terminal : analyse des lignes, système de fichiers, commandes
src/web/  src/admin/ routes du site et de la console
views/               gabarits HTML (Eta)
public/              CSS, scripts du navigateur, images (logo, Maxwell)
locales/             textes de l'interface (fr.json, en.json : mêmes clés)
migrations/          schéma SQLite, appliqué dans l'ordre (001 à 010)
data/                contenu de départ : questions, exercices, défis (data/defis), explications « why »
examples/            exemples de fichiers d'import (questions, succès, réactions de Maxwell)
packaging/           paquet RPM, unités systemd, trainux-setup, guide d'installation
test/                tests (node:test)
```

## Contenu et personnalisation

- **Questions** : console (Quizz > Questions) ou import YAML/JSON, format dans
  [`examples/import.yaml`](examples/import.yaml). Chaque réponse de QCM peut avoir une
  explication `why`, que Maxwell donne quand elle est cochée à tort.
- **Exercices du Shell** : console ou import, format dans `data/exercices.yaml`.
- **Défis du jour** : console (Défi du jour) ou import, format dans `data/defis/lot1.yaml`.
  Un fichier ajouté dans `data/defis/` est chargé une fois au démarrage de la console.
- **Succès** : format dans [`examples/succes.yaml`](examples/succes.yaml).
- **Réactions de Maxwell** : page Maxwell de la console, format dans
  [`examples/maxwell.yaml`](examples/maxwell.yaml).
- Le contenu de départ (`data/`) est chargé une seule fois ; ensuite, la console fait foi.
- **Habillage** : logo `public/logo.png` (PNG de 512 Kio au plus), personnage
  `public/maxwell.svg`, fond animé `public/life.js`, styles `public/*.css`. Relancer les
  services après un changement.

## Étendre le code

- **Commande du simulateur** : écrire un objet `CommandDef` (modèle : `pwd` dans
  `src/shell/commands/core.ts`), l'ajouter à la liste de sa famille, vérifier qu'elle apparaît
  dans `commands/index.ts`, écrire son test. Essai rapide après `npm run build` :
  ```
  node -e "import('./dist/src/shell/commands/index.js').then(async ({COMMANDS}) => { const {Shell} = await import('./dist/src/shell/shell.js'); const {createBaseSystem} = await import('./dist/src/shell/vfs.js'); const s = new Shell(createBaseSystem(), COMMANDS); console.log(s.run(process.argv[1]).output); })" 'ls -l /etc | head -3'
  ```
- **Règle de succès** : un fichier dans `src/core/achievements/rules/` (modèle : `streak.ts`),
  ajouté à `src/core/achievements/registry.ts`, avec son test.
- **Règle de Maxwell** : un fichier dans `src/core/maxwell/rules/` (modèle : `typo.ts`), ajouté
  à `src/core/maxwell/registry.ts`, avec au moins un texte (migration ou import) et son test.
  Une règle ne reçoit que l'événement et l'état public de la partie, jamais la solution.
- Les listes de règles et de commandes sont écrites à la main : aucun code n'est chargé
  dynamiquement depuis la base ou un fichier.

## Versions

- **0.5.0** : Défi du jour (`/daily-script`) : script bash quotidien par palier (heure de Paris),
  éditeur et terminal de test côte à côte, validation sur un système neuf, paliers qui montent
  à chaque réussite, 5 succès de série, console de programmation et d'import. Le simulateur
  exécute désormais de vrais scripts bash (variables, tableaux, fonctions, `if`/`for`/`while`/`case`,
  `$(( ))`, `[[ ]]`, `printf`, `read`, here-docs…). 5 défis d'exemple.
- **0.4.0** : catégorie « Expressions régulières » (100 questions, 255 explications de Maxwell,
  10 exercices Shell avec un pense-bête affiché à côté du terminal), logo au centre du bandeau,
  en-tête façon terminal des réglages du Quizz et du Shell, écran « Partie en cours », section `/opt`
  du profil pour les réglages du jeu (réactions de Maxwell).
- **0.3.1** : installation sans adresse IP ni nom de domaine à déclarer (seul le premier compte
  admin reste à renseigner), `trainux-setup init` sans argument, certificat de la console créé
  à l'installation.
- **0.3.0** : Maxwell, l'assistant (conseils à la place des indices, réactions, bilan, succès
  en approche, présentation), champ `why` des QCM et 1 781 explications de départ, page Maxwell
  de la console.
- **0.2.0** : niveaux renommés et débloqués par points, réglages façon terminal, succès en
  grille, profil en encarts avec photo.
- **Avant** : moteur et console, quizz (700 questions), terminal simulé et 75 exercices,
  succès, traductions FR/EN, sauvegardes, paquet RPM, refonte de la navigation.
