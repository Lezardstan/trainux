import type { Rule } from '../types.js';

export const streak: Rule = {
  name: 'streak',
  label: 'Bonnes réponses consécutives dans une partie',
  events: ['answer'],
  params: { min: { label: 'longueur de la série', min: 2, max: 10_000 } },
  check: ({ event, params }) => event.type === 'answer' && event.streak >= (params['min'] as number),
  progress: ({ event, params }) => (event.type === 'answer' && event.streak > 0 ? { current: event.streak, target: params['min'] as number } : null),
};
