// Liste des règles de Maxwell.
//
// Pour ajouter une règle : créer un fichier dans rules/ (modèle court : rules/typo.ts), puis
// l'ajouter à la liste ci-dessous. La liste est écrite à la main : aucun fichier n'est chargé
// dynamiquement, aucun code ne vient de la base.

import { achievementNear } from './rules/achievement-near.js';
import { almost } from './rules/almost.js';
import { danger } from './rules/danger.js';
import { firstVisit } from './rules/first-visit.js';
import { gameSummary } from './rules/game-summary.js';
import { goodPractice } from './rules/good-practice.js';
import { noProgress } from './rules/no-progress.js';
import { objectiveDone } from './rules/objective-done.js';
import { offTrack } from './rules/off-track.js';
import { quizOffTrack } from './rules/quiz-off-track.js';
import { quizStreak } from './rules/quiz-streak.js';
import { sameError } from './rules/same-error.js';
import { typo } from './rules/typo.js';
import { unavailable } from './rules/unavailable.js';
import { unsupportedOption } from './rules/unsupported-option.js';
import { unsupportedSyntax } from './rules/unsupported-syntax.js';
import { wrongWhy } from './rules/wrong-why.js';
import type { MaxwellRule } from './types.js';

const ALL: readonly MaxwellRule[] = [
  // Shell, par priorité
  danger,
  offTrack,
  typo,
  unavailable,
  unsupportedOption,
  unsupportedSyntax,
  sameError,
  objectiveDone,
  noProgress,
  goodPractice,
  // Quizz, par priorité
  quizOffTrack,
  almost,
  wrongWhy,
  quizStreak,
  // Partout
  gameSummary,
  achievementNear,
  firstVisit,
];

export const MAXWELL_RULES: ReadonlyMap<string, MaxwellRule> = new Map(ALL.map((rule) => [rule.name, rule]));
