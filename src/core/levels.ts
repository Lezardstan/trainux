// Niveaux ouverts à un joueur, et leur affichage sur la page de réglages (Quizz et Shell).
//
// Règle : un compte peut choisir un niveau dès qu'il a au moins `unlock_points` points.
// Un invité n'a pas de points : il a accès aux trois premiers niveaux (par rang), quels que
// soient leurs seuils. Le contrôle est fait par le serveur au lancement d'une partie ; la page
// ne fait que le montrer.

import type { Db } from './db.js';

/** Nombre de niveaux (les plus faciles) ouverts à un invité. */
export const GUEST_OPEN_LEVELS = 3;

interface LevelAccessRow {
  readonly id: number;
  readonly rank: number;
  readonly unlock_points: number;
}

function playerPoints(db: Db, userId: number): number {
  const row = db.prepare('SELECT points FROM user_stats WHERE user_id = ?').get(userId) as { points: number } | undefined;
  return row?.points ?? 0;
}

/** Identifiants des niveaux ouverts au joueur (`userId` null = invité). */
export function openLevelIds(db: Db, userId: number | null): Set<number> {
  const levels = db.prepare('SELECT id, rank, unlock_points FROM levels ORDER BY rank').all() as LevelAccessRow[];
  if (userId === null) return new Set(levels.slice(0, GUEST_OPEN_LEVELS).map((level) => level.id));
  const points = playerPoints(db, userId);
  return new Set(levels.filter((level) => points >= level.unlock_points).map((level) => level.id));
}

export function isLevelOpen(db: Db, levelId: number, userId: number | null): boolean {
  return openLevelIds(db, userId).has(levelId);
}

/** Couleur de texte lisible sur le fond donné (#RRGGBB) : noir foncé ou blanc. */
export function textColorOn(background: string): string {
  const hex = /^#([0-9A-Fa-f]{6})$/.exec(background)?.[1];
  if (hex === undefined) return '#FFFFFF';
  const channel = (index: number): number => {
    const value = parseInt(hex.slice(index, index + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  const luminance = 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4);
  // Contraste avec le blanc contre contraste avec un texte presque noir (#1A0000).
  const withWhite = 1.05 / (luminance + 0.05);
  const withDark = (luminance + 0.05) / (0.0006 + 0.05);
  return withWhite >= withDark ? '#FFFFFF' : '#1A0000';
}

export interface LevelChoice {
  readonly id: number;
  readonly name: string;
  readonly multiplier: number;
  readonly maxHints: number;
  readonly seconds: number;
  readonly locked: boolean;
  /** Points à atteindre (compte), ou null si le niveau est réservé aux comptes (invité). */
  readonly unlockPoints: number | null;
}

/** Niveaux de la page de réglages, dans l'ordre, avec leur état pour ce joueur. */
export function levelChoices(db: Db, userId: number | null, english: boolean): LevelChoice[] {
  const open = openLevelIds(db, userId);
  const rows = db
    .prepare('SELECT id, name_fr, name_en, multiplier, max_hints, seconds_per_question, unlock_points FROM levels ORDER BY rank')
    .all() as Array<{
    id: number;
    name_fr: string;
    name_en: string;
    multiplier: number;
    max_hints: number;
    seconds_per_question: number;
    unlock_points: number;
  }>;
  return rows.map((row) => ({
    id: row.id,
    name: english ? row.name_en : row.name_fr,
    multiplier: row.multiplier,
    maxHints: row.max_hints,
    seconds: row.seconds_per_question,
    locked: !open.has(row.id),
    unlockPoints: userId === null ? null : row.unlock_points,
  }));
}

/**
 * Feuille de style des niveaux : couleur de chaque bouton et affichage du détail du niveau
 * coché. Générée depuis la base ; les couleurs y sont contrôlées (#RRGGBB) et les
 * identifiants sont des entiers, rien d'autre n'y entre.
 */
export function levelsCss(db: Db): string {
  const rows = db.prepare('SELECT id, color FROM levels ORDER BY rank').all() as Array<{ id: number; color: string }>;
  const lines = ['/* Généré par Trainux depuis les niveaux de la console. */'];
  for (const row of rows) {
    const id = Math.trunc(row.id);
    const color = /^#[0-9A-Fa-f]{6}$/.test(row.color) ? row.color : '#8C0000';
    lines.push(`.level.level-${id} { background: ${color}; border-color: ${color}; color: ${textColorOn(color)}; }`);
    lines.push(`.setup-form:has(#level-${id}:checked) .level-details-${id} { display: block; }`);
  }
  return `${lines.join('\n')}\n`;
}
