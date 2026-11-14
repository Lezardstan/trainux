// Sauvegardes de la base et restauration.
//
// Une sauvegarde est une copie cohérente de la base (fichier SQLite), sans les sessions.
// Elle contient les comptes et les empreintes de mots de passe : le dossier et les fichiers
// ne sont lisibles que par le service.
//
// La restauration ne remplace pas le fichier de la base (les deux services l'ont ouvert) :
// elle recopie le contenu de la sauvegarde dans la base en service, en une seule transaction.
// Avant cela, le fichier est contrôlé de près, car il peut venir de l'extérieur.

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { now, type Db } from './db.js';
import { migrate, type MigrationFile } from './migrate.js';

export type BackupKind = 'auto' | 'manuel' | 'avant-restauration';

export interface BackupFile {
  readonly name: string;
  readonly kind: BackupKind;
  /** Date de la sauvegarde, en secondes Unix (lue dans le nom du fichier). */
  readonly at: number;
  readonly bytes: number;
}

export class BackupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BackupError';
  }
}

export const BACKUP_NAME_PATTERN = '^trainux-[0-9]{8}-[0-9]{6}-(auto|manuel|avant-restauration)\\.db$';
const NAME = /^trainux-([0-9]{4})([0-9]{2})([0-9]{2})-([0-9]{2})([0-9]{2})([0-9]{2})-(auto|manuel|avant-restauration)\.db$/;
const MAX_FILES = 500;
const DAY = 86_400;

function stamp(seconds: number): string {
  // 2026-11-13T15:04:05.000Z -> 20261113-150405
  return new Date(seconds * 1000).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
}

function parseName(name: string): { kind: BackupKind; at: number } | null {
  const match = NAME.exec(name);
  if (!match) return null;
  const [, year, month, day, hour, minute, second, kind] = match;
  const at = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second)) / 1000;
  return Number.isFinite(at) ? { kind: kind as BackupKind, at } : null;
}

/** Crée le dossier s'il manque, lisible par le service seulement. */
export function ensureBackupDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/** Sauvegardes présentes, de la plus récente à la plus ancienne. */
export function listBackups(dir: string): BackupFile[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: BackupFile[] = [];
  for (const entry of entries) {
    // Fichiers ordinaires au nom attendu seulement : ni lien symbolique, ni sous-dossier.
    const parsed = entry.isFile() ? parseName(entry.name) : null;
    if (parsed === null) continue;
    files.push({ name: entry.name, ...parsed, bytes: fs.statSync(path.join(dir, entry.name)).size });
  }
  return files.sort((a, b) => b.at - a.at || b.name.localeCompare(a.name)).slice(0, MAX_FILES);
}

/**
 * Chemin d'une sauvegarde à partir de son nom. Le nom doit figurer dans la liste du dossier :
 * un nom fourni par le navigateur ne sert jamais directement à ouvrir un fichier.
 */
export function backupPath(dir: string, name: string): string | null {
  const found = listBackups(dir).find((file) => file.name === name);
  return found === undefined ? null : path.join(dir, found.name);
}

/** Crée une sauvegarde. Retourne son nom. */
export function createBackup(db: Db, dir: string, kind: BackupKind, at: number = now()): string {
  ensureBackupDir(dir);
  // Deux sauvegardes dans la même seconde : la seconde est datée une seconde plus tard.
  let moment = at;
  let name = `trainux-${stamp(moment)}-${kind}.db`;
  while (fs.existsSync(path.join(dir, name))) {
    moment += 1;
    name = `trainux-${stamp(moment)}-${kind}.db`;
  }
  const file = path.join(dir, name);
  try {
    // Copie cohérente, même si le site est en train d'écrire.
    db.prepare('VACUUM INTO ?').run(file);
    fs.chmodSync(file, 0o600);
    const copy = new Database(file);
    try {
      // Les sessions ne sont pas sauvegardées : restaurer ne doit pas rouvrir d'anciennes sessions.
      copy.pragma('journal_mode = DELETE');
      copy.exec('DELETE FROM sessions');
      const check = copy.pragma('integrity_check', { simple: true });
      if (check !== 'ok') throw new BackupError('La sauvegarde créée est corrompue.');
    } finally {
      copy.close();
    }
  } catch (err) {
    fs.rmSync(file, { force: true });
    throw err;
  }
  return name;
}

/** Supprime les sauvegardes automatiques les plus anciennes au-delà de « keep ». */
export function pruneBackups(dir: string, keep: number): string[] {
  const removed: string[] = [];
  const automatic = listBackups(dir).filter((file) => file.kind === 'auto');
  for (const file of automatic.slice(Math.max(1, keep))) {
    fs.rmSync(path.join(dir, file.name), { force: true });
    removed.push(file.name);
  }
  return removed;
}

/** Crée la sauvegarde automatique du jour si la dernière a plus de 24 h. Retourne son nom, ou null. */
export function autoBackupIfDue(db: Db, dir: string, keep: number, at: number = now()): string | null {
  const latest = listBackups(dir).find((file) => file.kind === 'auto');
  if (latest !== undefined && at - latest.at < DAY) return null;
  const name = createBackup(db, dir, 'auto', at);
  pruneBackups(dir, keep);
  return name;
}

export function deleteBackup(dir: string, name: string): boolean {
  const file = backupPath(dir, name);
  if (file === null) return false;
  fs.rmSync(file, { force: true });
  return true;
}

// ---------------------------------------------------------------------------
// Contrôle d'un fichier avant restauration
// ---------------------------------------------------------------------------

export interface BackupInfo {
  readonly version: number;
  readonly users: number;
  readonly admins: number;
  readonly questions: number;
}

const SQLITE_HEADER = Buffer.from('SQLite format 3\u0000');

/**
 * Vérifie qu'un fichier est bien une sauvegarde Trainux utilisable. Lève BackupError sinon.
 * Le fichier est ouvert en lecture seule.
 */
export function inspectBackup(file: string, migrations: readonly MigrationFile[]): BackupInfo {
  const header = Buffer.alloc(SQLITE_HEADER.length);
  const descriptor = fs.openSync(file, 'r');
  try {
    fs.readSync(descriptor, header, 0, header.length, 0);
  } finally {
    fs.closeSync(descriptor);
  }
  if (!header.equals(SQLITE_HEADER)) throw new BackupError('Ce fichier n’est pas une base SQLite.');

  let copy: Db;
  try {
    copy = new Database(file, { readonly: true, fileMustExist: true });
  } catch {
    throw new BackupError('Ce fichier est illisible.');
  }
  try {
    copy.pragma('trusted_schema = OFF');
    if (copy.pragma('integrity_check', { simple: true }) !== 'ok') {
      throw new BackupError('Le fichier est corrompu.');
    }
    // Une base Trainux ne contient ni déclencheur ni vue : en trouver un signale un fichier trafiqué.
    const extras = copy
      .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type IN ('trigger', 'view')")
      .get() as { n: number };
    if (extras.n > 0) throw new BackupError('Le fichier contient des déclencheurs ou des vues : refusé.');

    const applied = copy
      .prepare('SELECT version, checksum FROM schema_migrations ORDER BY version')
      .all() as Array<{ version: number; checksum: string }>;
    if (applied.length === 0) throw new BackupError('Ce n’est pas une sauvegarde Trainux.');
    if (applied.length > migrations.length) {
      throw new BackupError('Cette sauvegarde vient d’une version plus récente de Trainux.');
    }
    applied.forEach((row, index) => {
      const expected = migrations[index] as MigrationFile;
      if (row.version !== expected.version || row.checksum !== expected.checksum) {
        throw new BackupError('Cette sauvegarde ne correspond pas à cette version de Trainux.');
      }
    });

    const count = (sql: string): number => (copy.prepare(sql).get() as { n: number }).n;
    const info: BackupInfo = {
      version: applied.length,
      users: count('SELECT COUNT(*) AS n FROM users'),
      admins: count("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND disabled = 0"),
      questions: count('SELECT COUNT(*) AS n FROM questions'),
    };
    // Sans compte admin actif, plus personne ne pourrait ouvrir la console après la restauration.
    if (info.admins === 0) throw new BackupError('Cette sauvegarde ne contient aucun compte admin actif.');
    return info;
  } catch (err) {
    if (err instanceof BackupError) throw err;
    throw new BackupError('Ce n’est pas une sauvegarde Trainux.');
  } finally {
    copy.close();
  }
}

// ---------------------------------------------------------------------------
// Restauration
// ---------------------------------------------------------------------------

export interface RestoreReport {
  readonly info: BackupInfo;
  /** Sauvegarde de sécurité de l'état d'avant, créée juste avant de restaurer. */
  readonly safety: string;
}

/**
 * Remplace le contenu de la base par celui d'une sauvegarde.
 * Tout ou rien : en cas d'erreur, la base reste dans son état d'avant.
 * Toutes les sessions sont fermées (tout le monde doit se reconnecter).
 */
export function restoreBackup(
  db: Db,
  dir: string,
  name: string,
  migrations: readonly MigrationFile[],
): RestoreReport {
  const source = backupPath(dir, name);
  if (source === null) throw new BackupError('Sauvegarde introuvable.');
  const info = inspectBackup(source, migrations);
  const safety = createBackup(db, dir, 'avant-restauration');

  // On travaille sur une copie : la sauvegarde d'origine n'est jamais modifiée.
  // Si elle est d'une version plus ancienne, la copie est mise au niveau du schéma actuel.
  const temporary = path.join(dir, `.restauration-${randomBytes(8).toString('hex')}.db`);
  fs.copyFileSync(source, temporary, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(temporary, 0o600);
  let attached = false;
  try {
    const copy = new Database(temporary);
    try {
      copy.pragma('journal_mode = DELETE');
      copy.pragma('trusted_schema = OFF');
      migrate(copy, migrations);
    } finally {
      copy.close();
    }

    const tables = (
      db
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'table'
           AND name NOT LIKE 'sqlite_%' AND name != 'schema_migrations' ORDER BY name`,
        )
        .all() as Array<{ name: string }>
    ).map((row) => row.name);

    db.prepare('ATTACH DATABASE ? AS restauration').run(temporary);
    attached = true;
    // La structure de chaque table doit être exactement celle de la base en service :
    // un fichier dont le schéma a été modifié à la main est refusé.
    const definition = (schema: string, table: string): string | undefined =>
      (
        db.prepare(`SELECT sql FROM ${schema}.sqlite_master WHERE type = 'table' AND name = ?`).get(table) as
          | { sql: string }
          | undefined
      )?.sql;
    for (const table of tables) {
      if (definition('main', table) !== definition('restauration', table)) {
        throw new BackupError('La structure de cette sauvegarde ne correspond pas à celle de Trainux.');
      }
    }
    // Les tables sont recopiées dans un ordre quelconque : les liens entre tables ne sont
    // vérifiés qu'à la fin, avant de valider.
    db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        for (const table of tables) {
          const columns = (db.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as Array<{ name: string }>)
            .map((column) => `"${column.name}"`)
            .join(', ');
          db.exec(`DELETE FROM main."${table}"`);
          if (table !== 'sessions') {
            db.exec(`INSERT INTO main."${table}" (${columns}) SELECT ${columns} FROM restauration."${table}"`);
          }
        }
        const broken = db.prepare('PRAGMA main.foreign_key_check').all();
        if (broken.length > 0) throw new BackupError('La sauvegarde contient des données incohérentes.');
      }).immediate();
    } finally {
      db.pragma('foreign_keys = ON');
    }
  } catch (err) {
    if (err instanceof BackupError) throw err;
    throw new BackupError('La restauration a échoué ; la base est restée dans son état d’avant.');
  } finally {
    if (attached) db.prepare('DETACH DATABASE restauration').run();
    fs.rmSync(temporary, { force: true });
  }
  return { info, safety };
}
