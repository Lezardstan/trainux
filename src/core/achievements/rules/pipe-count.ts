import type { Rule } from '../types.js';

export const pipeCount: Rule = {
  name: 'pipe_count',
  label: 'Shell : ligne de commande réussie avec au moins N tubes (|)',
  events: ['command'],
  params: { min_pipes: { label: 'tubes', min: 1, max: 63 } },
  check: ({ event, params }) => event.type === 'command' && event.succeeded && event.pipes >= (params['min_pipes'] as number),
  // Dernière ligne réussie : combien de tubes il lui manquait.
  progress: ({ event, params }) =>
    event.type === 'command' && event.succeeded && event.pipes > 0 ? { current: event.pipes, target: params['min_pipes'] as number } : null,
};
