// Mots de passe : hachage argon2id et règles de composition.

import argon2 from 'argon2';

// Réglages minimaux recommandés par l'OWASP pour argon2id (19 Mio, 2 passes).
// Adaptés à une machine peu puissante : environ 30 à 100 ms par vérification.
const OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
} as const;

export const PASSWORD_MAX_LENGTH = 128;
export const USER_PASSWORD_MIN_LENGTH = 12;
export const ADMIN_PASSWORD_MIN_LENGTH = 16;

export async function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, OPTIONS);
}

/** Vrai si le mot de passe correspond. Ne lève jamais d'erreur. */
export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, password);
  } catch {
    return false;
  }
}

export type PasswordIssue =
  | 'too_short'
  | 'too_long'
  | 'needs_lowercase'
  | 'needs_uppercase'
  | 'needs_digit'
  | 'needs_special';

/** Retourne la liste des règles non respectées (vide = mot de passe accepté). */
export function checkPasswordPolicy(password: string, role: 'admin' | 'user'): PasswordIssue[] {
  const issues: PasswordIssue[] = [];
  const length = [...password].length;
  const min = role === 'admin' ? ADMIN_PASSWORD_MIN_LENGTH : USER_PASSWORD_MIN_LENGTH;
  if (length < min) issues.push('too_short');
  if (length > PASSWORD_MAX_LENGTH) issues.push('too_long');
  if (role === 'admin') {
    if (!/[a-z]/.test(password)) issues.push('needs_lowercase');
    if (!/[A-Z]/.test(password)) issues.push('needs_uppercase');
    if (!/[0-9]/.test(password)) issues.push('needs_digit');
    if (!/[^A-Za-z0-9]/.test(password)) issues.push('needs_special');
  }
  return issues;
}
