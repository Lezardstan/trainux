// Liste des règles de succès disponibles.
//
// Pour ajouter un type de règle : créer un fichier dans rules/ (voir rules/streak.ts pour un
// exemple court), puis l'ajouter à la liste ci-dessous. La liste est écrite à la main, et
// non lue dans le dossier : aucun fichier déposé sur le serveur n'est chargé comme du code.

import { allCategories } from './rules/all-categories.js';
import { correctAnswers } from './rules/correct-answers.js';
import { daysInARow } from './rules/days-in-a-row.js';
import { fastAnswer } from './rules/fast-answer.js';
import { gamesPlayed } from './rules/games-played.js';
import { levelReached } from './rules/level-reached.js';
import { noHintAnswers } from './rules/no-hint-answers.js';
import { perfectGame } from './rules/perfect-game.js';
import { pointsTotal } from './rules/points-total.js';
import { streak } from './rules/streak.js';
import type { Rule } from './types.js';

const ALL: readonly Rule[] = [
  pointsTotal,
  levelReached,
  streak,
  perfectGame,
  correctAnswers,
  noHintAnswers,
  allCategories,
  fastAnswer,
  daysInARow,
  gamesPlayed,
];

export const RULES: ReadonlyMap<string, Rule> = new Map(ALL.map((rule) => [rule.name, rule]));
