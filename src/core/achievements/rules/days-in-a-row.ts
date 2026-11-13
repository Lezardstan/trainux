import type { Rule } from '../types.js';

export const daysInARow: Rule = {
  name: 'days_in_a_row',
  label: 'Au moins une partie par jour, plusieurs jours de suite',
  events: ['game_end'],
  params: { days: { label: 'jours consécutifs', min: 2, max: 3650 } },
  check: ({ counter, params }) => counter('day_streak') >= (params['days'] as number),
};
