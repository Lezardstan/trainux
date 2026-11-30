import type { Rule } from '../types.js';

export const pointsTotal: Rule = {
  name: 'points_total',
  label: 'Total de points atteint',
  events: ['answer', 'exercise'],
  params: { min: { label: 'points', min: 1, max: 100_000_000 } },
  check: ({ stats, params }) => stats.points >= (params['min'] as number),
  progress: ({ stats, params }) => ({ current: stats.points, target: params['min'] as number }),
};
