// Gestion des comptes : création, mot de passe, blocage, suppression, premier admin.

import { randomInt } from 'node:crypto';
import { audit } from './audit.js';
import { USERNAME_PATTERN } from './auth.js';
import { now, type Db } from './db.js';
import {
  checkPasswordPolicy,
  hashPassword,
  verifyPassword,
  type PasswordIssue,
} from './password.js';
import { destroyUserSessions } from './sessions.js';

export type Role = 'admin' | 'user';

export interface UserSummary {
  readonly id: number;
  readonly username: string;
  readonly role: Role;
  readonly disabled: boolean;
  readonly locked: boolean;
  readonly mustChangePassword: boolean;
  readonly createdAt: number;
  readonly lastLoginAt: number | null;
}

interface Row {
  id: number;
  username: string;
  password_hash: string;
  role: Role;
  disabled: number;
  locked_until: number | null;
  must_change_password: number;
  created_at: number;
  last_login_at: number | null;
}

const USERNAME = new RegExp(USERNAME_PATTERN);

function toSummary(row: Row): UserSummary {
  return {
    id: row.id,
    username: row.username,
    role: row.role,
    disabled: row.disabled === 1,
    locked: row.locked_until !== null && row.locked_until > now(),
    mustChangePassword: row.must_change_password === 1,
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at,
  };
}

export function listUsers(db: Db): UserSummary[] {
  const rows = db.prepare('SELECT * FROM users ORDER BY role, username').all() as Row[];
  return rows.map(toSummary);
}

export function getUser(db: Db, id: number): UserSummary | null {
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(id) as Row | undefined;
  return row === undefined ? null : toSummary(row);
}

// Caractères faciles à recopier : sans l/I/1 ni O/0.
const LOWER = 'abcdefghijkmnopqrstuvwxyz';
const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const DIGITS = '23456789';
const SPECIAL = '-_!@#%+=';

/** Mot de passe provisoire aléatoire, conforme aux règles admin (20 caractères, 4 familles). */
export function generatePassword(length = 20): string {
  const pick = (alphabet: string): string => alphabet[randomInt(alphabet.length)] as string;
  const all = LOWER + UPPER + DIGITS + SPECIAL;
  const chars = [pick(LOWER), pick(UPPER), pick(DIGITS), pick(SPECIAL)];
  while (chars.length < length) chars.push(pick(all));
  // Mélange (Fisher-Yates) avec le générateur aléatoire sûr du système.
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j] as string, chars[i] as string];
  }
  return chars.join('');
}

/** Qui fait l'action, pour le journal. */
export interface Actor {
  readonly id: number | null;
  readonly name: string;
  readonly ip: string | null;
}

export type CreateResult =
  | { readonly ok: true; readonly id: number; readonly password: string }
  | { readonly ok: false; readonly error: 'invalid_username' | 'exists' };

/** Crée un compte avec un mot de passe provisoire, à changer à la première connexion. */
export async function createUser(
  db: Db,
  actor: Actor,
  username: string,
  role: Role,
): Promise<CreateResult> {
  if (!USERNAME.test(username)) return { ok: false, error: 'invalid_username' };
  const password = generatePassword();
  const hash = await hashPassword(password);
  try {
    const info = db
      .prepare(
        `INSERT INTO users (username, password_hash, role, must_change_password, created_at)
         VALUES (?, ?, ?, 1, ?)`,
      )
      .run(username, hash, role, now());
    const id = Number(info.lastInsertRowid);
    audit(db, {
      scope: 'admin',
      action: 'user_created',
      actorId: actor.id,
      actorName: actor.name,
      ip: actor.ip,
      detail: `${username} (${role})`,
    });
    return { ok: true, id, password };
  } catch (err) {
    if ((err as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE') {
      return { ok: false, error: 'exists' };
    }
    throw err;
  }
}

export type AdminAction = 'reset_password' | 'disable' | 'enable' | 'unlock' | 'delete';

export type ActionResult =
  | { readonly ok: true; readonly password?: string }
  | { readonly ok: false; readonly error: 'not_found' | 'self' };

/**
 * Action d'un admin sur un compte. Un admin ne peut pas agir ainsi sur son propre compte :
 * il reste donc toujours au moins un admin actif.
 */
export async function adminAction(
  db: Db,
  actor: Actor,
  targetId: number,
  action: AdminAction,
): Promise<ActionResult> {
  const target = getUser(db, targetId);
  if (target === null) return { ok: false, error: 'not_found' };
  if (target.id === actor.id && action !== 'unlock') return { ok: false, error: 'self' };

  const log = (name: string): void =>
    audit(db, {
      scope: 'admin',
      action: name,
      actorId: actor.id,
      actorName: actor.name,
      ip: actor.ip,
      detail: target.username,
    });

  switch (action) {
    case 'reset_password': {
      const password = generatePassword();
      const hash = await hashPassword(password);
      db.prepare(
        `UPDATE users SET password_hash = ?, must_change_password = 1,
                          failed_logins = 0, locked_until = NULL WHERE id = ?`,
      ).run(hash, target.id);
      destroyUserSessions(db, target.id);
      log('password_reset');
      return { ok: true, password };
    }
    case 'disable':
      db.prepare('UPDATE users SET disabled = 1 WHERE id = ?').run(target.id);
      destroyUserSessions(db, target.id);
      log('user_disabled');
      return { ok: true };
    case 'enable':
      db.prepare('UPDATE users SET disabled = 0 WHERE id = ?').run(target.id);
      log('user_enabled');
      return { ok: true };
    case 'unlock':
      db.prepare('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = ?').run(
        target.id,
      );
      log('user_unlocked');
      return { ok: true };
    case 'delete':
      // Les sessions, parties et statistiques du compte partent avec lui (clés étrangères).
      db.prepare('DELETE FROM users WHERE id = ?').run(target.id);
      log('user_deleted');
      return { ok: true };
  }
}

export type ChangeResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: 'wrong_current' | 'same' | 'policy'; readonly issues?: PasswordIssue[] };

/** Changement de mot de passe par son propriétaire. Ferme toutes ses sessions. */
export async function changePassword(
  db: Db,
  scope: 'web' | 'admin',
  userId: number,
  ip: string,
  current: string,
  next: string,
): Promise<ChangeResult> {
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as Row | undefined;
  if (row === undefined || !(await verifyPassword(row.password_hash, current))) {
    audit(db, { scope, action: 'password_change_failed', actorId: userId, actorName: row?.username ?? null, ip });
    return { ok: false, error: 'wrong_current' };
  }
  if (next === current) return { ok: false, error: 'same' };
  const issues = checkPasswordPolicy(next, row.role);
  if (issues.length > 0) return { ok: false, error: 'policy', issues };

  db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?').run(
    await hashPassword(next),
    userId,
  );
  destroyUserSessions(db, userId);
  audit(db, { scope, action: 'password_changed', actorId: userId, actorName: row.username, ip });
  return { ok: true };
}

export type BootstrapResult = 'created' | 'exists' | 'missing' | 'invalid_username' | 'weak_password';

/**
 * Crée le premier compte admin à partir de TRAINUX_ADMIN_USER et TRAINUX_ADMIN_PASSWORD.
 * Ne fait rien si un compte admin existe déjà. Le mot de passe devra être changé à la
 * première connexion.
 */
export async function bootstrapAdmin(
  db: Db,
  source: NodeJS.ProcessEnv = process.env,
): Promise<BootstrapResult> {
  const existing = db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get() as {
    n: number;
  };
  if (existing.n > 0) return 'exists';

  const username = source['TRAINUX_ADMIN_USER'] ?? '';
  const password = source['TRAINUX_ADMIN_PASSWORD'] ?? '';
  if (username === '' || password === '') return 'missing';
  if (!USERNAME.test(username)) return 'invalid_username';
  if (checkPasswordPolicy(password, 'admin').length > 0) return 'weak_password';

  const hash = await hashPassword(password);
  // La vérification est refaite dans l'insertion : pas de doublon si deux démarrages se croisent.
  const info = db
    .prepare(
      `INSERT INTO users (username, password_hash, role, must_change_password, created_at)
       SELECT ?, ?, 'admin', 1, ?
       WHERE NOT EXISTS (SELECT 1 FROM users WHERE role = 'admin')`,
    )
    .run(username, hash, now());
  if (info.changes === 0) return 'exists';
  audit(db, { scope: 'system', action: 'admin_bootstrap', actorName: username });
  return 'created';
}
