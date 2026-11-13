// Moteur de migrations : applique dans l'ordre les fichiers migrations/NNN_nom.sql.
// Chaque fichier est appliqué une seule fois, dans une transaction.
// L'empreinte (SHA-256) de chaque fichier appliqué est enregistrée : si un fichier
// est modifié après coup, le démarrage est bloqué.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { now, type Db } from './db.js';

export interface MigrationFile {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
  readonly checksum: string;
}

export class MigrationError extends Error {
  constructor(message: string) {
    super(`Migration : ${message}`);
    this.name = 'MigrationError';
  }
}

const FILE_PATTERN = /^([0-9]{3})_([a-z0-9_]+)\.sql$/;

/** Dossier migrations/ à la racine du projet (depuis dist/src/core/). */
export function defaultMigrationsDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../migrations');
}

export function readMigrations(dir: string): MigrationFile[] {
  const files = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
    .map((entry) => entry.name)
    .sort();

  const migrations: MigrationFile[] = [];
  for (const file of files) {
    const match = FILE_PATTERN.exec(file);
    if (!match) throw new MigrationError(`nom de fichier invalide : ${file}`);
    const version = Number(match[1]);
    const expected = migrations.length + 1;
    if (version !== expected) {
      throw new MigrationError(`numérotation non continue : ${file} (attendu ${expected})`);
    }
    const sql = fs.readFileSync(path.join(dir, file), 'utf8');
    migrations.push({
      version,
      name: match[2] as string,
      sql,
      checksum: createHash('sha256').update(sql).digest('hex'),
    });
  }
  return migrations;
}

interface AppliedRow {
  version: number;
  name: string;
  checksum: string;
}

/** Applique les migrations manquantes. Retourne les versions appliquées lors de cet appel. */
export function migrate(db: Db, migrations: readonly MigrationFile[]): number[] {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    INTEGER PRIMARY KEY,
      name       TEXT    NOT NULL,
      checksum   TEXT    NOT NULL,
      applied_at INTEGER NOT NULL
    ) STRICT
  `);

  const appliedNow: number[] = [];

  // Transaction "immediate" : prend le verrou d'écriture tout de suite, donc les deux
  // services peuvent démarrer en même temps sans appliquer deux fois la même migration.
  const run = db.transaction(() => {
    const applied = db
      .prepare('SELECT version, name, checksum FROM schema_migrations ORDER BY version')
      .all() as AppliedRow[];

    if (applied.length > migrations.length) {
      throw new MigrationError(
        `la base est en version ${applied.length}, le code en version ${migrations.length} : ` +
          'retour arrière refusé',
      );
    }
    applied.forEach((row, index) => {
      const file = migrations[index] as MigrationFile;
      if (row.version !== file.version || row.checksum !== file.checksum) {
        throw new MigrationError(
          `le fichier de la version ${row.version} (${row.name}) a changé depuis son application`,
        );
      }
    });

    const insert = db.prepare(
      'INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)',
    );
    for (const file of migrations.slice(applied.length)) {
      db.exec(file.sql);
      insert.run(file.version, file.name, file.checksum, now());
      appliedNow.push(file.version);
    }
  });
  run.immediate();

  return appliedNow;
}

export function schemaVersion(db: Db): number {
  const row = db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations').get() as {
    v: number;
  };
  return row.v;
}
