import type { MaxwellRule } from '../types.js';

/** Partout : bilan de fin de partie (catégorie la plus faible, ou sans faute). */
export const gameSummary: MaxwellRule = {
  name: 'game_summary',
  label: 'Fin de partie : catégorie la plus faible et conseil de révision, ou sans faute',
  mode: 'any',
  tone: 'pedagogic',
  priority: 1,
  events: ['game_end'],
  params: {
    kind: { type: 'choice', label: 'cas', values: ['weak', 'perfect'] },
    max_percent: { type: 'int', label: 'réussite maximale pour parler de faiblesse (%)', min: 0, max: 99, default: 70 },
  },
  vars: ['category', 'count'],
  check: ({ event, params }) => {
    if (event.type !== 'game_end' || event.answered === 0) return null;
    if (params['kind'] === 'perfect') return event.perfect ? {} : null;
    if (event.weakest === null || event.perfect || event.weakest.percent > (params['max_percent'] as number)) return null;
    return { vars: { category: event.weakest.category, count: event.weakest.percent } };
  },
};
