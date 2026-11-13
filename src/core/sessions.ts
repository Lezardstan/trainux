// Sessions stockées côté serveur.
// Le navigateur reçoit un jeton aléatoire de 256 bits. La base ne garde que son empreinte
// SHA-256 : une fuite de la base ne permet pas de reprendre une session.

import { createHash, randomBytes } from 'node:crypto';
import { now, type Db } from './db.js';

export type Scope = 'web' | 'admin';
export type SessionKind = 'anonymous' | 'guest' | 'user' | 'admin';

export interface SessionData {
  /** Jeton CSRF propre à la session. */
  csrf: string;
  /** Vrai pour une session invité. */
  guest?: boolean;
  [key: string]: unknown;
}

export interface Session {
  readonly idHash: string;
  readonly scope: Scope;
  readonly userId: number | null;
  readonly kind: SessionKind;
  data: SessionData;
  readonly createdAt: number;
  lastSeenAt: number;
  readonly expiresAt: number;
}

interface Lifetime {
  /** Durée de vie maximale, en secondes. */
  readonly absolute: number;
  /** Durée d'inactivité tolérée, en secondes. */
  readonly idle: number;
}

const HOUR = 3600;
const DAY = 24 * HOUR;

export const LIFETIMES: Readonly<Record<SessionKind, Lifetime>> = {
  anonymous: { absolute: HOUR, idle: HOUR }, // visiteur sur la page de connexion
  guest: { absolute: DAY, idle: 2 * HOUR },
  user: { absolute: 30 * DAY, idle: 7 * DAY },
  admin: { absolute: 8 * HOUR, idle: HOUR / 2 },
};

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/; // 32 octets en base64url

function newToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function kindOf(scope: Scope, userId: number | null, data: SessionData): SessionKind {
  if (userId !== null) return scope === 'admin' ? 'admin' : 'user';
  return data.guest === true ? 'guest' : 'anonymous';
}

export interface CreatedSession {
  /** Jeton à placer dans le cookie. N'est jamais stocké. */
  readonly token: string;
  readonly session: Session;
}

export function createSession(
  db: Db,
  scope: Scope,
  kind: SessionKind,
  userId: number | null,
): CreatedSession {
  if ((kind === 'user' || kind === 'admin') !== (userId !== null)) {
    throw new Error('Session : type et utilisateur incohérents');
  }
  // Console admin : sessions anonymes (page de connexion) ou admin. Site public : tout sauf admin.
  const allowed = scope === 'admin' ? kind === 'anonymous' || kind === 'admin' : kind !== 'admin';
  if (!allowed) throw new Error('Session : type et service incohérents');
  const token = newToken();
  const data: SessionData = { csrf: newToken() };
  if (kind === 'guest') data.guest = true;
  const createdAt = now();
  const session: Session = {
    idHash: hashToken(token),
    scope,
    userId,
    kind,
    data,
    createdAt,
    lastSeenAt: createdAt,
    expiresAt: createdAt + LIFETIMES[kind].absolute,
  };
  db.prepare(
    `INSERT INTO sessions (id_hash, scope, user_id, data, created_at, last_seen_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    session.idHash,
    scope,
    userId,
    JSON.stringify(data),
    createdAt,
    createdAt,
    session.expiresAt,
  );
  return { token, session };
}

interface SessionRow {
  id_hash: string;
  scope: Scope;
  user_id: number | null;
  data: string;
  created_at: number;
  last_seen_at: number;
  expires_at: number;
}

/**
 * Retrouve une session valide à partir du jeton du cookie.
 * Retourne null si le jeton est mal formé, inconnu, d'un autre service, expiré ou inactif.
 */
export function findSession(db: Db, scope: Scope, token: string, at: number = now()): Session | null {
  if (!TOKEN_PATTERN.test(token)) return null;
  const idHash = hashToken(token);
  const row = db
    .prepare('SELECT * FROM sessions WHERE id_hash = ? AND scope = ?')
    .get(idHash, scope) as SessionRow | undefined;
  if (row === undefined) return null;

  let data: SessionData;
  try {
    data = JSON.parse(row.data) as SessionData;
  } catch {
    destroySession(db, idHash);
    return null;
  }
  const kind = kindOf(row.scope, row.user_id, data);
  if (
    typeof data.csrf !== 'string' ||
    row.expires_at <= at ||
    row.last_seen_at + LIFETIMES[kind].idle <= at
  ) {
    destroySession(db, idHash);
    return null;
  }

  const session: Session = {
    idHash,
    scope: row.scope,
    userId: row.user_id,
    kind,
    data,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    expiresAt: row.expires_at,
  };
  // Une écriture par minute au plus, pour ménager le disque.
  if (at - row.last_seen_at >= 60) {
    db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id_hash = ?').run(at, idHash);
    session.lastSeenAt = at;
  }
  return session;
}

/**
 * Relit les données de la session en base. À appeler au début d'un traitement qui les
 * modifie : deux requêtes simultanées ne peuvent alors pas partir du même état périmé
 * (par exemple pour compter deux fois la même bonne réponse).
 */
export function reloadSessionData(db: Db, session: Session): boolean {
  const row = db.prepare('SELECT data FROM sessions WHERE id_hash = ?').get(session.idHash) as
    | { data: string }
    | undefined;
  if (row === undefined) return false;
  try {
    session.data = JSON.parse(row.data) as SessionData;
    return typeof session.data.csrf === 'string';
  } catch {
    return false;
  }
}

export function saveSessionData(db: Db, session: Session): void {
  db.prepare('UPDATE sessions SET data = ? WHERE id_hash = ?').run(
    JSON.stringify(session.data),
    session.idHash,
  );
}

export function destroySession(db: Db, idHash: string): void {
  db.prepare('DELETE FROM sessions WHERE id_hash = ?').run(idHash);
}

/** Ferme toutes les sessions d'un compte (changement de mot de passe, désactivation). */
export function destroyUserSessions(db: Db, userId: number): number {
  return db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId).changes;
}

/** Supprime les sessions expirées. À appeler régulièrement. */
export function purgeExpiredSessions(db: Db, at: number = now()): number {
  return db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(at).changes;
}
