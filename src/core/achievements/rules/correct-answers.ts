import type { Rule } from '../types.js';

export const correctAnswers: Rule = {
  name: 'correct_answers',
  label: 'Nombre total de bonnes réponses',
  events: ['answer'],
  params: { count: { label: 'bonnes réponses', min: 1, max: 1_000_000 } },
  check: ({ counter, params }) => counter('correct_total') >= (params['count'] as number),
  progress: ({ counter, params }) => ({ current: counter('correct_total'), target: params['count'] as number }),
};
