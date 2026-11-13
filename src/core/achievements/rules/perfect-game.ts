import type { Rule } from '../types.js';

export const perfectGame: Rule = {
  name: 'perfect_game',
  label: 'Partie terminée sans aucune erreur',
  events: ['game_end'],
  params: { min_questions: { label: 'nombre minimal de questions', min: 1, max: 200 } },
  check: ({ event, params }) =>
    event.type === 'game_end' &&
    !event.abandoned &&
    event.answered === event.total &&
    event.correct === event.total &&
    event.total >= (params['min_questions'] as number),
};
