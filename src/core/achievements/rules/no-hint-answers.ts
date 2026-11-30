import type { Rule } from '../types.js';

export const noHintAnswers: Rule = {
  name: 'no_hint_answers',
  label: 'Nombre total de bonnes réponses sans indice',
  events: ['answer'],
  params: { count: { label: 'bonnes réponses sans indice', min: 1, max: 1_000_000 } },
  check: ({ counter, params }) => counter('correct_no_hint') >= (params['count'] as number),
  progress: ({ counter, params }) => ({ current: counter('correct_no_hint'), target: params['count'] as number }),
};
