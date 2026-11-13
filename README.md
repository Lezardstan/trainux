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

## État

- [x] Étape 1 : squelette, configuration, base, migrations
- [x] Étape 2 : sessions, connexion, CSRF, limitation de débit, en-têtes
- [ ] Étape 3 : console admin (comptes, premier admin, journal)
- [ ] Étapes 4 à 10 : voir le document d'architecture

Tant que l'étape 3 n'est pas faite, aucun compte ne peut être créé par l'interface.
