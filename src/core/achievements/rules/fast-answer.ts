import type { Rule } from '../types.js';

export const fastAnswer: Rule = {
  name: 'fast_answer',
  label: 'Bonne réponse donnée en moins de N secondes',
  events: ['answer'],
  params: { max_seconds: { label: 'secondes', min: 1, max: 3600 } },
  check: ({ event, params }) =>
    event.type === 'answer' &&
    event.correctness === 1 &&
    event.durationMs <= (params['max_seconds'] as number) * 1000,
};
