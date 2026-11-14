import type { Rule } from '../types.js';

export const exercisesSolved: Rule = {
  name: 'exercises_solved',
  label: "Test live : nombre d'exercices réussis",
  events: ['exercise'],
  params: { count: { label: 'exercices', min: 1, max: 1_000_000 } },
  check: ({ counter, params }) => counter('exercises_solved') >= (params['count'] as number),
};
