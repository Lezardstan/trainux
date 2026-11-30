# Trainux

Site d'entraînement Linux : quizz et terminal simulé. Node.js 22, Fastify, SQLite.

Documents de référence : cahier des charges et architecture (projet Claude « IT Training »).

## Commandes

```
npm ci             # installer les dépendances (versions figées)
npm test           # compiler puis lancer les tests avec la couverture
npm run audit      # vérifier les failles connues des dépendances
npm run migrate    # appliquer les migrations de la base
npm run start:web  # site public (127.0.0.1:3000)
npm run start:admin  # console admin (127.0.0.1:3001)
```

Configuration : variables d'environnement, décrites dans `packaging/trainux.env`.

Installation sur Rocky Linux 10 (paquet RPM, systemd, pare-feu) : voir `packaging/INSTALL.md`.

## Essai en local (sans paquet)

```
export TRAINUX_ENV=development
export TRAINUX_DB_PATH="$PWD/dev.db"
export TRAINUX_PUBLIC_ORIGIN=http://127.0.0.1:3000
export TRAINUX_ADMIN_ORIGINS=http://127.0.0.1:3001
export TRAINUX_ADMIN_ALLOWED_CIDRS=127.0.0.1/32
export TRAINUX_ADMIN_USER=root1
export TRAINUX_ADMIN_PASSWORD='Un-Mot-De-Passe-Provisoire-1!'
npm run build
npm run start:admin    # console : http://127.0.0.1:3001
npm run start:web      # site : http://127.0.0.1:3000 (autre terminal, mêmes variables)
```

Utiliser `127.0.0.1` dans le navigateur, pas `localhost`. Depuis un autre poste :
`ssh -L 3000:127.0.0.1:3000 -L 3001:127.0.0.1:3001 utilisateur@serveur`.

## État

- [x] Étape 1 : squelette, configuration, base, migrations
- [x] Étape 2 : sessions, connexion, CSRF, limitation de débit, en-têtes
- [x] Étape 3 : console admin (premier admin, comptes, mot de passe, journal)
- [x] Étape 4 : contenu (catégories, niveaux, questions, import/export)
- [x] Étape 5 : moteur de quizz, score, niveaux
- [x] Étape 6 : profil, classement, succès
- [x] Étape 7 : traductions FR/EN, mise en forme
- [x] Étape 8 : sauvegardes et restauration
- [x] Test live A : moteur du faux shell (analyse de la ligne, système de fichiers simulé)
- [x] Test live B : commandes du simulateur, expressions régulières bornées
- [x] Test live C : exercices (état de départ, conditions de réussite, import/export, console)
- [x] Test live D : page de jeu (terminal dans le navigateur)
- [x] Test live E : succès liés aux commandes
- [x] Étape 9 : paquet RPM, systemd, SELinux, firewalld (`packaging/`)
- [x] Étape 10 : questions du quizz (`data/questions/`, 7 lots, 700 questions)
- [x] Test live F : 37 exercices de plus (`data/exercices/`, 75 au total)
- [x] Refonte de la navigation (connexion, accueil, pages de jeu, console à menu latéral) ; « Test live » devient « Shell »
- [x] Version 0.2.0 : niveaux renommés et verrouillés par points, réglages façon terminal, succès en grille, profil en encarts avec photo
- [x] Version 0.3.0 : Maxwell, l'assistant : conseils à la place des indices, réactions écrites à l'avance (Shell, Quizz, bilan, succès en approche, présentation), champ `why` des QCM, préférences du joueur, page Maxwell de la console (migration 008)
- [x] Maxwell, contenu : explication `why` de chaque mauvaise réponse des 596 QCM de départ (`data/why/`, 1 781 textes FR/EN)

Format des fichiers de questions : voir `examples/import.yaml`. Format des fichiers de succès : voir `examples/succes.yaml`. Format des fichiers d'exercices : voir `data/exercices.yaml` (chargé une seule fois au premier démarrage de la console).

Textes de l'interface : `locales/fr.json` et `locales/en.json` (mêmes clés dans les deux ; un test le vérifie). Mise en forme : `public/base.css`, `public/site.css`, `public/admin.css`.

Habillage du site : le logo est `public/logo.png` (pour le changer, remplacer ce fichier par un PNG de 512 Kio au plus, puis relancer les services) ; le fond animé est `public/life.js`, ses règles de style sont dans `public/site.css`.

Maxwell (`src/core/maxwell/`) : aucune IA, aucun appel réseau. Les réactions sont des lignes de la table `maxwell_reactions` (règle + paramètres + texte FR/EN), réglables dans la console (page Maxwell) ; format d'import : voir `examples/maxwell.yaml`. Les explications `why` des questions de départ sont dans `data/why/` (un fichier par catégorie) : chaque fichier est appliqué une seule fois au démarrage de trainux-admin, sans écraser un `why` déjà rempli ni toucher une question modifiée. Les textes sont du texte brut, seuls les trous déclarés par la règle (`{cmd}`, `{suggestion}`…) sont remplacés. Le personnage est `public/maxwell.svg` (maquette, à remplacer par le dessin définitif, même nom). Ajouter une règle : créer un fichier dans `src/core/maxwell/rules/` (modèle : `typo.ts`), l'ajouter à `src/core/maxwell/registry.ts`, ajouter au moins un texte (migration ou import), et écrire son test. Une règle ne reçoit que l'événement et l'état public de la partie, jamais la solution ni les conditions.

Ajouter un type de règle de succès : créer un fichier dans `src/core/achievements/rules/` (modèle : `streak.ts`), l'ajouter à la liste de `src/core/achievements/registry.ts`, et écrire son test.

Simulateur de terminal (`src/shell/`) : aucune commande réelle n'est lancée. Ajouter une commande : écrire un objet `CommandDef` (modèle : `pwd` dans `commands/core.ts`), l'ajouter à la liste de sa famille puis vérifier qu'elle apparaît dans `commands/index.ts`, et écrire son test. Essai rapide après `npm run build` : `node -e "import('./dist/src/shell/commands/index.js').then(async ({COMMANDS}) => { const {Shell} = await import('./dist/src/shell/shell.js'); const {createBaseSystem} = await import('./dist/src/shell/vfs.js'); const s = new Shell(createBaseSystem(), COMMANDS); console.log(s.run(process.argv[1]).output); })" 'ls -l /etc | head -3'`.
