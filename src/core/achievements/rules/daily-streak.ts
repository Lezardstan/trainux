import type { Rule } from '../types.js';

export const dailyStreak: Rule = {
  name: 'daily_streak',
  label: 'Défi du jour : réussi plusieurs jours de suite',
  events: ['daily'],
  params: { days: { label: 'jours consécutifs', min: 1, max: 3650 } },
  check: ({ counter, params }) => counter('daily_streak') >= (params['days'] as number),
  progress: ({ counter, params }) => ({ current: counter('daily_streak'), target: params['days'] as number }),
};
