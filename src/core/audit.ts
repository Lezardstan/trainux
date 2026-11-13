// Journal des connexions et des actions sensibles. Ne contient jamais de mot de passe.

import { now, type Db } from './db.js';

export interface AuditEntry {
  readonly scope: 'web' | 'admin' | 'system';
  readonly action: string;
  readonly actorId?: number | null;
  readonly actorName?: string | null;
  readonly ip?: string | null;
  readonly detail?: string;
}

/** Retire les caractères de contrôle (pas de fausse ligne dans le journal) et borne la taille. */
function clean(value: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max);
}

export function audit(db: Db, entry: AuditEntry): void {
  db.prepare(
    `INSERT INTO audit_log (at, scope, actor_id, actor_name, ip, action, detail)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    now(),
    entry.scope,
    entry.actorId ?? null,
    entry.actorName == null ? null : clean(entry.actorName, 64),
    entry.ip == null ? null : clean(entry.ip, 64),
    clean(entry.action, 64),
    clean(entry.detail ?? '', 500),
  );
}
