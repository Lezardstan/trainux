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

Configuration : variables d'environnement, voir `trainux.env.example`.

## Essai en local (sans nginx)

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
- [ ] Étape 8 : sauvegardes et restauration
- [ ] Étapes 9 et 10 : voir le document d'architecture

Format des fichiers de questions : voir `examples/import.yaml`. Format des fichiers de succès : voir `examples/succes.yaml`.

Textes de l'interface : `locales/fr.json` et `locales/en.json` (mêmes clés dans les deux ; un test le vérifie). Mise en forme : `public/base.css`, `public/site.css`, `public/admin.css`.

Ajouter un type de règle de succès : créer un fichier dans `src/core/achievements/rules/` (modèle : `streak.ts`), l'ajouter à la liste de `src/core/achievements/registry.ts`, et écrire son test.
