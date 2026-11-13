// Ouverture de la base SQLite avec des réglages sûrs.

import Database from 'better-sqlite3';

export type Db = Database.Database;

export function openDb(dbPath: string): Db {
  const db = new Database(dbPath);
  // WAL : lectures et écritures simultanées entre les deux services (web et admin).
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  // Les clés étrangères sont désactivées par défaut dans SQLite.
  db.pragma('foreign_keys = ON');
  // Attendre jusqu'à 5 s si l'autre service écrit, plutôt que d'échouer.
  db.pragma('busy_timeout = 5000');
  // Refuse les astuces de schéma dangereuses (vues ou triggers piégés dans un fichier restauré).
  db.pragma('trusted_schema = OFF');
  // Empêche de modifier le schéma interne par une requête.
  db.unsafeMode(false);
  return db;
}

/** Heure courante en secondes Unix. Toutes les dates en base ont ce format. */
export function now(): number {
  return Math.floor(Date.now() / 1000);
}
