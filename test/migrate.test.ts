import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { now, openDb, type Db } from '../src/core/db.js';
import {
  defaultMigrationsDir,
  migrate,
  MigrationError,
  readMigrations,
  schemaVersion,
  type MigrationFile,
} from '../src/core/migrate.js';

const real = readMigrations(defaultMigrationsDir());

function freshDb(): Db {
  const db = openDb(':memory:');
  migrate(db, real);
  return db;
}

function tempDir(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trainux-mig-'));
  for (const [name, sql] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), sql);
  return dir;
}

test('les migrations réelles s’appliquent sur une base vide', () => {
  const db = openDb(':memory:');
  const applied = migrate(db, real);
  assert.deepEqual(
    applied,
    real.map((m) => m.version),
  );
  assert.equal(schemaVersion(db), real.length);
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => (row as { name: string }).name);
  for (const table of [
    'achievements',
    'audit_log',
    'categories',
    'choices',
    'free_answers',
    'game_answers',
    'games',
    'hints',
    'levels',
    'questions',
    'sessions',
    'settings',
    'user_achievements',
    'user_counters',
    'user_stats',
    'users',
  ]) {
    assert.ok(tables.includes(table), `table ${table} absente`);
  }
});

test('relancer les migrations ne change rien', () => {
  const db = freshDb();
  assert.deepEqual(migrate(db, real), []);
  assert.equal(schemaVersion(db), real.length);
});

test('données de départ : 5 niveaux et 8 catégories', () => {
  const db = freshDb();
  const count = (table: string): number =>
    (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  assert.equal(count('levels'), 5);
  assert.equal(count('categories'), 8);
});

test('une migration modifiée après application bloque le démarrage', () => {
  const db = freshDb();
  const first = real[0] as MigrationFile;
  const tampered = [{ ...first, checksum: 'x'.repeat(64) }, ...real.slice(1)];
  assert.throws(() => migrate(db, tampered), MigrationError);
});

test('retour arrière refusé (base plus récente que le code)', () => {
  const db = freshDb();
  assert.throws(() => migrate(db, real.slice(0, 1)), /retour arrière refusé/);
});

test('une migration en erreur est annulée entièrement', () => {
  const db = openDb(':memory:');
  const dir = tempDir({
    '001_ok.sql': 'CREATE TABLE a (x INTEGER) STRICT;',
    '002_bad.sql': 'CREATE TABLE b (x INTEGER) STRICT; INSERT INTO absente VALUES (1);',
  });
  assert.throws(() => migrate(db, readMigrations(dir)));
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('a', 'b')")
    .all();
  assert.equal(tables.length, 0);
  assert.equal(schemaVersion(db), 0);
});

test('noms de fichiers et numérotation contrôlés', () => {
  assert.throws(() => readMigrations(tempDir({ 'init.sql': '' })), /nom de fichier invalide/);
  assert.throws(() => readMigrations(tempDir({ '002_x.sql': '' })), /numérotation non continue/);
  assert.throws(
    () => readMigrations(tempDir({ '001_a.sql': '', '003_b.sql': '' })),
    /numérotation non continue/,
  );
});

test('deux connexions sur le même fichier : une seule application', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trainux-db-'));
  const file = path.join(dir, 'trainux.db');
  const first = openDb(file);
  const second = openDb(file);
  assert.equal(migrate(first, real).length, real.length);
  assert.deepEqual(migrate(second, real), []);
  assert.equal(first.pragma('journal_mode', { simple: true }), 'wal');
  first.close();
  second.close();
});

// --- Contraintes du schéma ---

function addUser(db: Db, username: string, role = 'user'): number {
  const info = db
    .prepare('INSERT INTO users (username, password_hash, role, created_at) VALUES (?, ?, ?, ?)')
    .run(username, 'hash', role, now());
  return Number(info.lastInsertRowid);
}

test('utilisateur : pseudo unique sans tenir compte de la casse', () => {
  const db = freshDb();
  addUser(db, 'Alice');
  assert.throws(() => addUser(db, 'alice'), /UNIQUE/);
});

test('utilisateur : rôle et longueur du pseudo contrôlés', () => {
  const db = freshDb();
  assert.throws(() => addUser(db, 'bob', 'root'), /CHECK/);
  assert.throws(() => addUser(db, 'ab'), /CHECK/);
  assert.throws(() => addUser(db, 'x'.repeat(33)), /CHECK/);
});

test('tables STRICT : un texte dans une colonne entière est refusé', () => {
  const db = freshDb();
  assert.throws(() =>
    db
      .prepare('INSERT INTO users (username, password_hash, role, created_at) VALUES (?, ?, ?, ?)')
      .run('carol', 'hash', 'user', 'pas-un-nombre'),
  );
});

test('clés étrangères actives : supprimer un compte supprime ses sessions et ses stats', () => {
  const db = freshDb();
  const id = addUser(db, 'dave');
  db.prepare(
    'INSERT INTO sessions (id_hash, scope, user_id, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run('a'.repeat(64), 'web', id, now(), now(), now() + 60);
  db.prepare('INSERT INTO user_stats (user_id) VALUES (?)').run(id);
  db.prepare('DELETE FROM users WHERE id = ?').run(id);
  const count = (table: string): number =>
    (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  assert.equal(count('sessions'), 0);
  assert.equal(count('user_stats'), 0);
});

test('session : compte inexistant refusé, JSON invalide refusé', () => {
  const db = freshDb();
  const insert = db.prepare(
    'INSERT INTO sessions (id_hash, scope, user_id, data, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  assert.throws(() => insert.run('b'.repeat(64), 'web', 999, '{}', 1, 1, 2), /FOREIGN KEY/);
  assert.throws(() => insert.run('c'.repeat(64), 'web', null, '{oops', 1, 1, 2), /CHECK/);
  assert.throws(() => insert.run('court', 'web', null, '{}', 1, 1, 2), /CHECK/);
  // Session invité : user_id vide.
  insert.run('d'.repeat(64), 'web', null, '{}', 1, 1, 2);
});

test('question : une catégorie utilisée ne peut pas être supprimée', () => {
  const db = freshDb();
  db.prepare(
    `INSERT INTO questions (category_id, level_id, type, text_fr, text_en, created_at, updated_at)
     VALUES (1, 1, 'qcm', 'q', 'q', 1, 1)`,
  ).run();
  assert.throws(() => db.prepare('DELETE FROM categories WHERE id = 1').run(), /FOREIGN KEY/);
  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO questions (category_id, level_id, type, text_fr, text_en, created_at, updated_at)
           VALUES (1, 1, 'autre', 'q', 'q', 1, 1)`,
        )
        .run(),
    /CHECK/,
  );
});
