// Console admin : sauvegardes (création, téléchargement, suppression, restauration).

import fs from 'node:fs';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { audit } from '../core/audit.js';
import {
  BACKUP_NAME_PATTERN,
  BackupError,
  backupPath,
  createBackup,
  deleteBackup,
  listBackups,
  restoreBackup,
} from '../core/backup.js';
import type { Db } from '../core/db.js';
import { defaultMigrationsDir, readMigrations } from '../core/migrate.js';
import { getSettings } from '../core/settings.js';
import type { Views } from '../core/views.js';

/** Mot à retaper pour confirmer une restauration. */
export const RESTORE_WORD = 'RESTAURER';

const nameParams = {
  type: 'object',
  required: ['name'],
  properties: { name: { type: 'string', pattern: BACKUP_NAME_PATTERN } },
} as const;

const KIND_LABEL = { auto: 'automatique', manuel: 'manuelle', 'avant-restauration': 'avant restauration' } as const;

function formatDate(seconds: number): string {
  return `${new Date(seconds * 1000).toISOString().slice(0, 19).replace('T', ' ')} UTC`;
}

function formatSize(bytes: number): string {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} Kio` : `${(bytes / 1024 / 1024).toFixed(1)} Mio`;
}

export function registerBackupRoutes(app: FastifyInstance, db: Db, views: Views, dir: string | null): void {
  const migrations = readMigrations(defaultMigrationsDir());
  const log = (request: FastifyRequest, action: string, detail: string): void =>
    audit(db, {
      scope: 'admin',
      action,
      actorId: request.user?.id ?? null,
      actorName: request.user?.username ?? null,
      ip: request.ip,
      detail,
    });

  const page = (request: FastifyRequest, error: string | null, message: string | null = null) => ({
    title: 'Sauvegardes',
    csrf: request.session?.data.csrf ?? '',
    error,
    message,
    enabled: dir !== null,
    dir,
    keep: getSettings(db).backup_keep,
    word: RESTORE_WORD,
    backups: (dir === null ? [] : listBackups(dir)).map((file) => ({
      name: file.name,
      kind: KIND_LABEL[file.kind],
      date: formatDate(file.at),
      size: formatSize(file.bytes),
    })),
  });

  app.get('/backups', (request, reply) => views.send(reply, 'admin/backups', page(request, null)));

  app.post('/backups', (request, reply) => {
    if (dir === null) return views.send(reply.code(400), 'admin/backups', page(request, 'Sauvegardes désactivées.'));
    const name = createBackup(db, dir, 'manuel');
    log(request, 'backup_created', name);
    return views.send(reply, 'admin/backups', page(request, null, `Sauvegarde créée : ${name}`));
  });

  app.get<{ Params: { name: string } }>('/backups/:name', { schema: { params: nameParams } }, (request, reply) => {
    const file = dir === null ? null : backupPath(dir, request.params.name);
    if (file === null) return reply.code(404).send({ error: 'Page introuvable' });
    log(request, 'backup_downloaded', request.params.name);
    return reply
      .header('Content-Disposition', `attachment; filename="${request.params.name}"`)
      .type('application/octet-stream')
      .send(fs.createReadStream(file));
  });

  app.post<{ Params: { name: string } }>('/backups/:name', { schema: { params: nameParams } }, (request, reply) => {
    const name = request.params.name;
    if (dir === null || backupPath(dir, name) === null) return reply.code(404).send({ error: 'Page introuvable' });
    const body = (request.body ?? {}) as Record<string, unknown>;

    if (body['action'] === 'delete') {
      deleteBackup(dir, name);
      log(request, 'backup_deleted', name);
      return reply.redirect('/backups', 303);
    }
    if (body['action'] !== 'restore') return reply.code(400).send({ error: 'Requête invalide' });
    if (body['confirm'] !== RESTORE_WORD) {
      const error = `Restauration annulée : il faut retaper ${RESTORE_WORD} pour confirmer.`;
      return views.send(reply.code(400), 'admin/backups', page(request, error));
    }
    try {
      const report = restoreBackup(db, dir, name, migrations);
      // Écrit dans la base restaurée : la restauration elle-même reste tracée.
      log(request, 'backup_restored', `${name} (état d'avant : ${report.safety})`);
      return views.send(reply, 'admin/restored', {
        title: 'Restauration terminée',
        name,
        safety: report.safety,
        info: report.info,
      });
    } catch (err) {
      if (!(err instanceof BackupError)) throw err;
      log(request, 'backup_restore_refused', `${name} : ${err.message}`);
      return views.send(reply.code(400), 'admin/backups', page(request, err.message));
    }
  });
}
