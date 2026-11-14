// Étape 8 : sauvegardes et restauration.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { buildAdminApp } from '../src/admin/app.js';
import {
  autoBackupIfDue,
  BackupError,
  backupPath,
  createBackup,
  deleteBackup,
  inspectBackup,
  listBackups,
  pruneBackups,
  restoreBackup,
} from '../src/core/backup.js';
import { importDocuments } from '../src/core/content.js';
import { loadConfig } from '../src/core/config.js';
import { now, openDb, type Db } from '../src/core/db.js';
import { defaultMigrationsDir, migrate, readMigrations, schemaVersion } from '../src/core/migrate.js';
import { createSession } from '../src/core/sessions.js';
import { getSettings } from '../src/core/settings.js';
import { addUser, ADMIN_PASSWORD, Client, count, extractCsrf, LAN_IP, testConfig } from './helpers.js';

const migrations = readMigrations(defaultMigrationsDir());
const T0 = Date.UTC(2026, 10, 13, 3, 0, 0) / 1000;
const DAY = 86_400;

/** Base sur disque (une sauvegarde a besoin d'un vrai fichier), avec un admin et un joueur. */
async function world() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trainux-backup-'));
  const file = path.join(root, 'trainux.db');
  const dir = path.join(root, 'backups');
  const db = openDb(file);
  migrate(db, migrations);
  const admin = await addUser(db, 'root1', 'admin');
  const alice = await addUser(db, 'alice');
  db.prepare('INSERT INTO user_stats (user_id, points, level) VALUES (?, 120, 2)').run(alice);
  importDocuments(db, [{ category: { slug: 'fichiers' }, questions: [{ level: 'bac', type: 'free', text: 'q1', answer: 'r1' }] }], {
    source: 'import',
    dryRun: false,
  });
  return { root, file, dir, db, admin, alice };
}

const question = (text: string) => ({ category: { slug: 'fichiers' }, questions: [{ level: 'bac', type: 'free', text, answer: 'x' }] });

// --- Création et liste ---

test('sauvegarde : fichier cohérent, sans les sessions, lisible par le service seulement', async () => {
  const { db, dir, alice } = await world();
  createSession(db, 'web', 'user', alice);
  const name = createBackup(db, dir, 'manuel', T0);
  assert.equal(name, 'trainux-20261113-030000-manuel.db');
  const file = path.join(dir, name);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);

  const copy = new Database(file, { readonly: true });
  assert.equal(copy.pragma('integrity_check', { simple: true }), 'ok');
  assert.equal(count(copy, 'users'), 2);
  assert.equal(count(copy, 'questions'), 1);
  assert.equal(count(copy, 'user_stats', 'points = 120'), 1);
  assert.equal(count(copy, 'sessions'), 0, 'les sessions ne sont pas sauvegardées');
  copy.close();
  assert.equal(count(db, 'sessions'), 1, 'la base en service n’est pas touchée');
  assert.deepEqual(fs.readdirSync(dir), [name], 'aucun fichier annexe laissé derrière');
});

test('sauvegarde : deux dans la même seconde ne s’écrasent pas', async () => {
  const { db, dir } = await world();
  const names = [createBackup(db, dir, 'manuel', T0), createBackup(db, dir, 'manuel', T0), createBackup(db, dir, 'auto', T0)];
  assert.deepEqual(names, ['trainux-20261113-030000-manuel.db', 'trainux-20261113-030001-manuel.db', 'trainux-20261113-030000-auto.db']);
});

test('liste : seulement les vraies sauvegardes, de la plus récente à la plus ancienne', async () => {
  const { db, dir, root } = await world();
  createBackup(db, dir, 'auto', T0);
  createBackup(db, dir, 'manuel', T0 + 3600);
  createBackup(db, dir, 'avant-restauration', T0 + 60);
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'x');
  fs.writeFileSync(path.join(dir, 'trainux-20261113-030000-autre.db'), 'x');
  fs.writeFileSync(path.join(dir, 'trainux-2026-auto.db'), 'x');
  fs.mkdirSync(path.join(dir, 'trainux-20261113-040000-auto.db'));
  const outside = path.join(root, 'secret.db');
  fs.writeFileSync(outside, 'secret');
  fs.symlinkSync(outside, path.join(dir, 'trainux-20261113-050000-auto.db'));

  assert.deepEqual(
    listBackups(dir).map((file) => [file.kind, file.at - T0]),
    [['manuel', 3600], ['avant-restauration', 60], ['auto', 0]],
  );
  assert.equal(backupPath(dir, 'trainux-20261113-050000-auto.db'), null, 'lien symbolique ignoré');
  for (const name of ['../trainux.db', '..', 'notes.txt', '', 'trainux-20261113-030000-auto.db/../../trainux.db', '/etc/passwd']) {
    assert.equal(backupPath(dir, name), null, name);
    assert.equal(deleteBackup(dir, name), false, name);
  }
  assert.deepEqual(listBackups(path.join(dir, 'absent')), []);
});

test('sauvegarde quotidienne : une par 24 h, les plus anciennes sont retirées', async () => {
  const { db, dir } = await world();
  assert.equal(autoBackupIfDue(db, dir, 3, T0), 'trainux-20261113-030000-auto.db');
  assert.equal(autoBackupIfDue(db, dir, 3, T0 + 3600), null);
  assert.equal(autoBackupIfDue(db, dir, 3, T0 + DAY - 1), null);
  createBackup(db, dir, 'manuel', T0 + 100);
  for (let day = 1; day <= 5; day++) assert.notEqual(autoBackupIfDue(db, dir, 3, T0 + day * DAY), null, `jour ${day}`);

  const files = listBackups(dir);
  assert.equal(files.filter((file) => file.kind === 'auto').length, 3, 'trois automatiques conservées');
  assert.deepEqual(files.filter((file) => file.kind === 'auto').map((file) => (file.at - T0) / DAY), [5, 4, 3]);
  assert.equal(files.filter((file) => file.kind === 'manuel').length, 1, 'la manuelle n’est jamais retirée');
  assert.deepEqual(pruneBackups(dir, 0).length, 2, 'on garde toujours au moins une sauvegarde automatique');
  assert.equal(getSettings(db).backup_keep, 14);
});

// --- Contrôle d'un fichier ---

test('contrôle : une vraie sauvegarde est acceptée', async () => {
  const { db, dir } = await world();
  const file = path.join(dir, createBackup(db, dir, 'manuel', T0));
  assert.deepEqual(inspectBackup(file, migrations), { version: migrations.length, users: 2, admins: 1, questions: 1 });
});

test('contrôle : fichiers refusés', async () => {
  const { db, dir, root } = await world();
  const good = path.join(dir, createBackup(db, dir, 'manuel', T0));
  const make = (name: string, edit: (copy: Db) => void): string => {
    const file = path.join(root, name);
    fs.copyFileSync(good, file);
    const copy = new Database(file);
    edit(copy);
    copy.close();
    return file;
  };
  const text = path.join(root, 'texte.db');
  fs.writeFileSync(text, 'ceci n’est pas une base');
  const truncated = path.join(root, 'tronque.db');
  fs.writeFileSync(truncated, fs.readFileSync(good).subarray(0, 5000));
  const other = path.join(root, 'autre.db');
  const foreign = new Database(other);
  foreign.exec('CREATE TABLE users (id INTEGER); CREATE TABLE notes (x TEXT)');
  foreign.close();

  const cases: Array<[string, string, RegExp]> = [
    ['fichier texte', text, /pas une base SQLite/],
    ['fichier tronqué', truncated, /corrompu|illisible|pas une sauvegarde/],
    ['base d’une autre application', other, /pas une sauvegarde Trainux/],
    ['migration modifiée', make('m.db', (c) => c.exec("UPDATE schema_migrations SET checksum = 'x' WHERE version = 1")), /ne correspond pas/],
    ['version plus récente', make('v.db', (c) => c.exec("INSERT INTO schema_migrations VALUES (99, 'futur', 'x', 0)")), /plus récente/],
    ['déclencheur caché', make('t.db', (c) => c.exec("CREATE TRIGGER piege AFTER INSERT ON audit_log BEGIN UPDATE users SET role = 'admin'; END")), /déclencheurs ou des vues/],
    ['vue cachée', make('w.db', (c) => c.exec('CREATE VIEW espion AS SELECT * FROM users')), /déclencheurs ou des vues/],
    ['aucun admin', make('a.db', (c) => c.exec("DELETE FROM users WHERE role = 'admin'")), /aucun compte admin actif/],
    ['admin désactivé', make('d.db', (c) => c.exec("UPDATE users SET disabled = 1 WHERE role = 'admin'")), /aucun compte admin actif/],
  ];
  for (const [label, file, expected] of cases) {
    assert.throws(() => inspectBackup(file, migrations), (err: unknown) => err instanceof BackupError && expected.test(err.message), label);
  }
});

// --- Restauration ---

test('restauration : la base revient à l’état de la sauvegarde', async () => {
  const { db, dir, file, alice } = await world();
  const name = createBackup(db, dir, 'manuel', T0);

  // Après la sauvegarde : un compte supprimé, un autre créé, des points, une question, un réglage.
  db.prepare('DELETE FROM users WHERE id = ?').run(alice);
  const bob = await addUser(db, 'bob');
  db.prepare('INSERT INTO user_stats (user_id, points) VALUES (?, 999)').run(bob);
  importDocuments(db, [question('q2')], { source: 'import', dryRun: false });
  db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('score_base_points', '50', 0)").run();
  createSession(db, 'web', 'user', bob);
  const other = openDb(file); // la connexion du site public

  const report = restoreBackup(db, dir, name, migrations);
  assert.deepEqual(report.info, { version: migrations.length, users: 2, admins: 1, questions: 1 });
  for (const connection of [db, other]) {
    assert.equal(count(connection, 'users', "username = 'alice'"), 1, 'le compte supprimé est revenu');
    assert.equal(count(connection, 'users', "username = 'bob'"), 0);
    assert.equal(count(connection, 'user_stats', 'points = 120'), 1);
    assert.equal(count(connection, 'user_stats', 'points = 999'), 0);
    assert.equal(count(connection, 'questions'), 1);
    assert.equal(count(connection, 'settings'), 0);
    assert.equal(count(connection, 'sessions'), 0, 'toutes les sessions sont fermées');
  }
  assert.equal(db.pragma('foreign_keys', { simple: true }), 1, 'les clés étrangères sont de nouveau actives');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
  assert.equal(schemaVersion(db), migrations.length);

  // L'état d'avant est gardé, et permet de revenir en arrière.
  assert.match(report.safety, /-avant-restauration\.db$/);
  restoreBackup(db, dir, report.safety, migrations);
  assert.equal(count(db, 'users', "username = 'bob'"), 1);
  assert.equal(count(db, 'questions'), 2);
  assert.ok(!fs.readdirSync(dir).some((entry) => entry.startsWith('.restauration')), 'fichier de travail supprimé');
  other.close();
});

test('restauration : une sauvegarde d’une version plus ancienne est mise à niveau', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trainux-old-'));
  const dir = path.join(root, 'backups');
  const old = openDb(path.join(root, 'old.db'));
  migrate(old, migrations.slice(0, 2)); // avant les succès
  await addUser(old, 'root1', 'admin');
  await addUser(old, 'ancien');
  const name = createBackup(old, dir, 'manuel', T0);
  assert.equal(inspectBackup(path.join(dir, name), migrations).version, 2);

  const db = openDb(path.join(root, 'trainux.db'));
  migrate(db, migrations);
  await addUser(db, 'root2', 'admin');
  db.prepare("DELETE FROM achievements WHERE slug = 'premier-pas'").run();
  restoreBackup(db, dir, name, migrations);
  assert.equal(count(db, 'users', "username = 'ancien'"), 1);
  assert.equal(count(db, 'users', "username = 'root2'"), 0);
  assert.equal(count(db, 'achievements'), 31, 'les succès de départ viennent de la mise à niveau');
  assert.equal(schemaVersion(db), migrations.length);
});

test('restauration refusée : la base reste intacte', async () => {
  const { db, dir, root } = await world();
  const good = createBackup(db, dir, 'manuel', T0);
  const before = count(db, 'users');
  const plant = (name: string, edit: (copy: Db) => void): string => {
    fs.copyFileSync(path.join(dir, good), path.join(dir, name));
    const copy = new Database(path.join(dir, name));
    edit(copy);
    copy.close();
    return name;
  };
  const cases: Array<[string, string, RegExp]> = [
    ['déclencheur', plant('trainux-20260101-000000-manuel.db', (c) => c.exec("CREATE TRIGGER t AFTER DELETE ON users BEGIN SELECT 1; END")), /déclencheurs/],
    ['aucun admin', plant('trainux-20260101-000001-manuel.db', (c) => c.exec("DELETE FROM users WHERE role = 'admin'")), /aucun compte admin/],
    [
      'structure modifiée',
      plant('trainux-20260101-000002-manuel.db', (c) => c.exec('ALTER TABLE users ADD COLUMN porte_derobee TEXT')),
      /structure/,
    ],
    [
      'données incohérentes',
      plant('trainux-20260101-000003-manuel.db', (c) => {
        c.pragma('foreign_keys = OFF');
        c.exec('INSERT INTO user_stats (user_id, points) VALUES (4242, 1)');
      }),
      /incohérentes/,
    ],
  ];
  fs.writeFileSync(path.join(dir, 'trainux-20260101-000004-manuel.db'), 'pas une base');
  cases.push(['fichier quelconque', 'trainux-20260101-000004-manuel.db', /pas une base SQLite/]);
  cases.push(['nom inconnu', 'trainux-20260101-999999-manuel.db', /introuvable/]);
  cases.push(['chemin', path.join(root, 'trainux.db'), /introuvable/]);

  for (const [label, name, expected] of cases) {
    assert.throws(() => restoreBackup(db, dir, name, migrations), (err: unknown) => err instanceof BackupError && expected.test(err.message), label);
    assert.equal(count(db, 'users'), before, label);
    assert.equal(count(db, 'user_stats', 'user_id = 4242'), 0, label);
    assert.equal(db.pragma('foreign_keys', { simple: true }), 1, label);
    assert.deepEqual(db.prepare('PRAGMA database_list').all().length, 1, `${label} : rien ne reste attaché`);
  }
  assert.equal(count(db, 'sqlite_master', "type = 'trigger'"), 0);
  assert.ok(!(db.prepare('SELECT * FROM users LIMIT 1').get() as Record<string, unknown>)['porte_derobee']);
});

// --- Configuration ---

test('configuration : dossier des sauvegardes', () => {
  const base = { TRAINUX_DB_PATH: '/var/lib/trainux/trainux.db' };
  assert.equal(loadConfig(base).backupDir, '/var/lib/trainux/backups');
  assert.equal(loadConfig({ ...base, TRAINUX_BACKUP_DIR: '/srv/sauvegardes' }).backupDir, '/srv/sauvegardes');
  assert.throws(() => loadConfig({ ...base, TRAINUX_BACKUP_DIR: 'relatif' }), /chemin absolu/);
  assert.equal(testConfig().backupDir, null, 'base en mémoire : pas de sauvegarde');
});

// --- Console ---

async function console_() {
  const w = await world();
  const app = buildAdminApp({ ...testConfig(), backupDir: w.dir }, w.db);
  const client = new Client(app, { 'x-forwarded-for': LAN_IP });
  await client.login('root1', ADMIN_PASSWORD);
  return { ...w, app, client, csrf: extractCsrf((await client.get('/')).body) };
}

test('console : créer, lister, télécharger, supprimer une sauvegarde', async () => {
  const { app, client, csrf, db, dir } = await console_();
  assert.match((await client.get('/backups')).body, /Aucune sauvegarde pour l'instant|Aucune sauvegarde pour l&#39;instant/);
  const created = await client.post('/backups', { _csrf: csrf });
  assert.equal(created.statusCode, 200);
  const name = /Sauvegarde créée : (trainux-[0-9]{8}-[0-9]{6}-manuel\.db)/.exec(created.body)?.[1] as string;
  assert.ok(name);
  assert.match(created.body, new RegExp(`<a href="/backups/${name}">`));

  const download = await client.get(`/backups/${name}`);
  assert.equal(download.statusCode, 200);
  assert.equal(download.headers['content-disposition'], `attachment; filename="${name}"`);
  assert.equal(download.headers['content-type'], 'application/octet-stream');
  assert.equal(download.headers['cache-control'], 'no-store');
  assert.ok(download.rawPayload.subarray(0, 15).equals(Buffer.from('SQLite format 3')));
  assert.equal(download.rawPayload.length, fs.statSync(path.join(dir, name)).size);

  assert.equal((await client.post(`/backups/${name}`, { _csrf: csrf, action: 'delete' })).statusCode, 303);
  assert.deepEqual(listBackups(dir), []);
  assert.equal((await client.get(`/backups/${name}`)).statusCode, 404);
  assert.equal(count(db, 'audit_log', "action IN ('backup_created', 'backup_downloaded', 'backup_deleted') AND actor_name = 'root1'"), 3);
  await app.close();
});

test('console : noms de fichiers trafiqués refusés', async () => {
  const { app, client, csrf, db, dir, root } = await console_();
  createBackup(db, dir, 'manuel', T0);
  fs.writeFileSync(path.join(root, 'secret.txt'), 'secret');
  const names = [
    '..%2Ftrainux.db',
    '%2e%2e%2f%2e%2e%2fetc%2fpasswd',
    'trainux.db',
    'secret.txt',
    'trainux-20261113-030000-manuel.db%2F..%2F..%2Fsecret.txt',
    'trainux-20261113-030000-manuel.db%00.txt',
    'trainux-20261113-030000-root.db',
    'TRAINUX-20261113-030000-MANUEL.DB',
  ];
  for (const name of names) {
    const get = await client.get(`/backups/${name}`);
    assert.ok([400, 404].includes(get.statusCode), `${name} : ${get.statusCode}`);
    assert.ok(!get.body.includes('secret') && !get.body.includes('SQLite format'));
    const post = await client.post(`/backups/${name}`, { _csrf: csrf, action: 'delete' });
    assert.ok([400, 404].includes(post.statusCode), name);
  }
  assert.equal((await client.get('/backups/trainux-20200101-000000-manuel.db')).statusCode, 404, 'nom bien formé mais absent');
  assert.equal(listBackups(dir).length, 1);
  assert.ok(fs.existsSync(path.join(root, 'secret.txt')) && fs.existsSync(path.join(root, 'trainux.db')));
  await app.close();
});

test('console : restauration confirmée par un mot, puis reconnexion obligatoire', async () => {
  const { app, client, csrf, db, dir } = await console_();
  const name = createBackup(db, dir, 'manuel', T0);
  await addUser(db, 'bob');
  const url = `/backups/${name}`;

  for (const form of [{ action: 'restore' }, { action: 'restore', confirm: 'restaurer' }, { action: 'restore', confirm: 'OUI' }]) {
    const res = await client.post(url, { _csrf: csrf, ...form });
    assert.equal(res.statusCode, 400, JSON.stringify(form));
    assert.match(res.body, /il faut retaper RESTAURER/);
  }
  assert.equal((await client.post(url, { _csrf: csrf, action: 'autre' })).statusCode, 400);
  assert.equal((await client.post(url, { action: 'restore', confirm: 'RESTAURER' })).statusCode, 403, 'sans jeton');
  assert.equal(count(db, 'users', "username = 'bob'"), 1, 'rien n’a encore changé');

  const done = await client.post(url, { _csrf: csrf, action: 'restore', confirm: 'RESTAURER' });
  assert.equal(done.statusCode, 200);
  assert.match(done.body, /Restauration terminée/);
  assert.match(done.body, /Comptes : 2 \(dont 1 admin actif/);
  assert.equal(count(db, 'users', "username = 'bob'"), 0);
  assert.equal(count(db, 'audit_log', "action = 'backup_restored' AND actor_name = 'root1'"), 1);
  assert.equal(listBackups(dir).filter((file) => file.kind === 'avant-restauration').length, 1);

  assert.equal((await client.get('/backups')).headers.location, '/login', 'la session a été fermée');
  await client.login('root1', ADMIN_PASSWORD);
  assert.equal((await client.get('/backups')).statusCode, 200);
  await app.close();
});

test('console : un fichier piégé déposé dans le dossier est refusé à la restauration', async () => {
  const { app, client, csrf, db, dir } = await console_();
  const good = createBackup(db, dir, 'manuel', T0);
  const evil = 'trainux-20260101-000000-manuel.db';
  fs.copyFileSync(path.join(dir, good), path.join(dir, evil));
  const copy = new Database(path.join(dir, evil));
  copy.exec("CREATE TRIGGER porte AFTER INSERT ON audit_log BEGIN UPDATE users SET role = 'admin'; END");
  copy.close();

  const res = await client.post(`/backups/${evil}`, { _csrf: csrf, action: 'restore', confirm: 'RESTAURER' });
  assert.equal(res.statusCode, 400);
  assert.match(res.body, /déclencheurs ou des vues/);
  assert.equal(count(db, 'sqlite_master', "type = 'trigger'"), 0);
  assert.equal(count(db, 'audit_log', "action = 'backup_restore_refused'"), 1);
  assert.equal((await client.get('/backups')).statusCode, 200, 'la session reste ouverte après un refus');
  await app.close();
});

test('console : sauvegardes réservées à l’admin', async () => {
  const { app, db, dir } = await console_();
  const name = createBackup(db, dir, 'manuel', T0);
  const visitor = new Client(app, { 'x-forwarded-for': LAN_IP });
  const token = await visitor.csrf();
  for (const url of ['/backups', `/backups/${name}`]) {
    assert.equal((await visitor.get(url)).headers.location, '/login', url);
    assert.equal((await visitor.post(url, { _csrf: token, action: 'restore', confirm: 'RESTAURER' })).statusCode, 403, url);
  }
  const outside = new Client(app, { 'x-forwarded-for': '203.0.113.9' });
  assert.equal((await outside.get(`/backups/${name}`)).statusCode, 403);
  assert.equal(listBackups(dir).length, 1);
  await app.close();
});

test('console : sans dossier de sauvegarde, la page l’indique', async () => {
  const w = await world();
  const app = buildAdminApp(testConfig(), w.db);
  const client = new Client(app, { 'x-forwarded-for': LAN_IP });
  await client.login('root1', ADMIN_PASSWORD);
  const page = await client.get('/backups');
  assert.match(page.body, /Les sauvegardes sont désactivées/);
  assert.equal((await client.post('/backups', { _csrf: extractCsrf(page.body) })).statusCode, 400);
  assert.equal((await client.get('/backups/trainux-20261113-030000-manuel.db')).statusCode, 404);
  assert.ok(now() > 0);
  await app.close();
});
