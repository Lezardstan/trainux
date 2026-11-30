import type { Rule } from '../types.js';

export const gamesPlayed: Rule = {
  name: 'games_played',
  label: 'Nombre de parties jouées',
  events: ['game_end'],
  params: { count: { label: 'parties', min: 1, max: 1_000_000 } },
  check: ({ counter, params }) => counter('games_played') >= (params['count'] as number),
  progress: ({ counter, params }) => ({ current: counter('games_played'), target: params['count'] as number }),
};
