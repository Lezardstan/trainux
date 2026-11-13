// Connexion par pseudo et mot de passe, avec blocage après plusieurs échecs.

import { audit } from './audit.js';
import { now, type Db } from './db.js';
import { hashPassword, verifyPassword } from './password.js';
import type { Scope } from './sessions.js';

export const MAX_FAILED_LOGINS = 5;
export const LOCK_SECONDS = 15 * 60;
export const USERNAME_PATTERN = '^[A-Za-z0-9_.-]{3,32}$';

export interface AuthUser {
  readonly id: number;
  readonly username: string;
  readonly role: 'admin' | 'user';
  readonly locale: 'fr' | 'en';
  readonly mustChangePassword: boolean;
}

interface UserRow {
  id: number;
  username: string;
  password_hash: string;
  role: 'admin' | 'user';
  locale: 'fr' | 'en';
  must_change_password: number;
  disabled: number;
  failed_logins: number;
  locked_until: number | null;
}

function toAuthUser(row: UserRow): AuthUser {
  return {
    id: row.id,
    username: row.username,
    role: row.role,
    locale: row.locale,
    mustChangePassword: row.must_change_password === 1,
  };
}

/** Le site public n'accepte que les comptes « user », la console que les comptes « admin ». */
function roleFor(scope: Scope): 'admin' | 'user' {
  return scope === 'admin' ? 'admin' : 'user';
}

// Hachage factice : vérifié quand le compte n'existe pas, pour que la réponse prenne
// le même temps que pour un compte réel (on ne peut pas deviner quels pseudos existent).
let dummyHash: Promise<string> | undefined;
function getDummyHash(): Promise<string> {
  dummyHash ??= hashPassword('trainux-dummy-password-never-valid');
  return dummyHash;
}

export interface LoginInput {
  readonly username: string;
  readonly password: string;
  readonly scope: Scope;
  readonly ip: string;
}

/** Retourne l'utilisateur si la connexion réussit, sinon null (sans préciser la raison). */
export async function login(db: Db, input: LoginInput): Promise<AuthUser | null> {
  const { username, password, scope, ip } = input;
  const row = db.prepare('SELECT * FROM users WHERE username = ?').get(username) as
    | UserRow
    | undefined;

  const fail = (reason: string, actorId: number | null = null): null => {
    audit(db, { scope, action: 'login_failed', actorId, actorName: username, ip, detail: reason });
    return null;
  };

  if (row === undefined || row.role !== roleFor(scope) || row.disabled === 1) {
    await verifyPassword(await getDummyHash(), password);
    if (row === undefined) return fail('compte inconnu');
    return fail(row.disabled === 1 ? 'compte désactivé' : 'rôle refusé sur ce service', row.id);
  }

  if (row.locked_until !== null && row.locked_until > now()) {
    await verifyPassword(await getDummyHash(), password);
    return fail('compte bloqué', row.id);
  }

  if (!(await verifyPassword(row.password_hash, password))) {
    // Incrément fait par la base : pas de perte si deux tentatives arrivent en même temps.
    const updated = db
      .prepare('UPDATE users SET failed_logins = failed_logins + 1 WHERE id = ? RETURNING failed_logins')
      .get(row.id) as { failed_logins: number };
    if (updated.failed_logins >= MAX_FAILED_LOGINS) {
      db.prepare('UPDATE users SET failed_logins = 0, locked_until = ? WHERE id = ?').run(
        now() + LOCK_SECONDS,
        row.id,
      );
      audit(db, { scope, action: 'account_locked', actorId: row.id, actorName: row.username, ip });
    }
    return fail('mot de passe incorrect', row.id);
  }

  db.prepare(
    'UPDATE users SET failed_logins = 0, locked_until = NULL, last_login_at = ? WHERE id = ?',
  ).run(now(), row.id);
  audit(db, { scope, action: 'login_ok', actorId: row.id, actorName: row.username, ip });
  return toAuthUser(row);
}

/** Recharge le compte d'une session. Null si le compte est supprimé, désactivé ou d'un autre rôle. */
export function loadSessionUser(db: Db, scope: Scope, userId: number): AuthUser | null {
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as UserRow | undefined;
  if (row === undefined || row.disabled === 1 || row.role !== roleFor(scope)) return null;
  return toAuthUser(row);
}
