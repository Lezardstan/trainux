import type { MaxwellRule } from '../types.js';

/** Quizz, priorité 3 : mauvaise réponse cochée qui a sa propre explication (champ why). */
export const wrongWhy: MaxwellRule = {
  name: 'wrong_why',
  label: 'Quizz : explication propre à la mauvaise réponse cochée (champ why), ajoutée après le texte',
  mode: 'quiz',
  tone: 'pedagogic',
  priority: 3,
  events: ['answer'],
  params: {},
  vars: [],
  check: ({ event }) => (event.type === 'answer' && event.correctness < 1 && event.why !== null ? { append: event.why } : null),
};
