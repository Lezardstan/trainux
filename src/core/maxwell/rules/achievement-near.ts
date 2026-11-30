import type { MaxwellRule } from '../types.js';

/** Partout, comptes seulement : un succès est tout proche. */
export const achievementNear: MaxwellRule = {
  name: 'achievement_near',
  label: 'Comptes : succès en approche (« Plus que 1 pour débloquer… »)',
  mode: 'any',
  tone: 'pedagogic',
  priority: 20,
  events: ['answer', 'command', 'exercise'],
  params: { max_remaining: { type: 'int', label: 'reste au plus', min: 1, max: 100, default: 1 } },
  vars: ['achievement', 'count'],
  check: ({ state, params }) => {
    const near = state.nearAchievements.find((item) => item.remaining <= (params['max_remaining'] as number));
    return near === undefined ? null : { vars: { achievement: near.name, count: near.remaining } };
  },
};
