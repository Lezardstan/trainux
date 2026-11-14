import type { Rule } from '../types.js';

export const pipeCount: Rule = {
  name: 'pipe_count',
  label: 'Test live : ligne de commande réussie avec au moins N tubes (|)',
  events: ['command'],
  params: { min_pipes: { label: 'tubes', min: 1, max: 63 } },
  check: ({ event, params }) => event.type === 'command' && event.succeeded && event.pipes >= (params['min_pipes'] as number),
};
