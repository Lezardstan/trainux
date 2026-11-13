// Commande : applique les migrations puis affiche la version du schéma.

import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { defaultMigrationsDir, migrate, readMigrations, schemaVersion } from './migrate.js';

try {
  const config = loadConfig();
  const db = openDb(config.dbPath);
  const applied = migrate(db, readMigrations(defaultMigrationsDir()));
  console.log(
    applied.length === 0
      ? `Base à jour (version ${schemaVersion(db)}).`
      : `Migrations appliquées : ${applied.join(', ')}. Version ${schemaVersion(db)}.`,
  );
  db.close();
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
}
