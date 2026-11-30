import type { MaxwellRule } from '../types.js';

/** Quizz, priorité 2 : réponse libre presque juste (casse, tiret, barre finale, espaces). */
export const almost: MaxwellRule = {
  name: 'almost',
  label: 'Quizz : réponse libre presque juste (casse, tiret oublié, barre finale, espaces)',
  mode: 'quiz',
  tone: 'pedagogic',
  priority: 2,
  events: ['answer'],
  params: { kinds: { type: 'set', label: 'écarts', values: ['case', 'dash', 'slash', 'spaces'] } },
  vars: [],
  check: ({ event, params }) =>
    event.type === 'answer' && event.correctness === 0 && event.nearMiss !== null && (params['kinds'] as readonly string[]).includes(event.nearMiss) ? {} : null,
};
