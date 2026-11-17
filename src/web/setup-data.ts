// Données communes des pages de réglages du Quizz et du Shell : niveaux (avec leur état pour
// ce joueur) et bornes du nombre de questions ou d'exercices.

import type { Db } from '../core/db.js';
import { levelChoices } from '../core/levels.js';

export interface CountRange {
  readonly min: number;
  readonly max: number;
  readonly value: number;
}

export function setupChoices(db: Db, userId: number | null, english: boolean, count: CountRange) {
  const format = new Intl.NumberFormat(english ? 'en' : 'fr', { maximumFractionDigits: 2 });
  const levels = levelChoices(db, userId, english).map((level) => ({
    ...level,
    multiplierText: format.format(level.multiplier),
  }));
  // Niveau coché d'office : le premier ouvert.
  const checkedLevel = levels.find((level) => !level.locked)?.id ?? null;
  return { levels, checkedLevel, count };
}
