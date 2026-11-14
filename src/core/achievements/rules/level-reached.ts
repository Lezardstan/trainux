import type { Rule } from '../types.js';

export const levelReached: Rule = {
  name: 'level_reached',
  label: 'Niveau de joueur atteint',
  events: ['answer', 'exercise'],
  params: { level: { label: 'niveau', min: 2, max: 1000 } },
  check: ({ stats, params }) => stats.level >= (params['level'] as number),
};
