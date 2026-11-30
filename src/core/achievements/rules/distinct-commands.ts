import type { Rule } from '../types.js';

export const distinctCommands: Rule = {
  name: 'distinct_commands',
  label: 'Shell : nombre de commandes différentes utilisées',
  events: ['command'],
  params: { count: { label: 'commandes', min: 1, max: 500 } },
  check: ({ counter, params }) => counter('commands_distinct') >= (params['count'] as number),
  progress: ({ counter, params }) => ({ current: counter('commands_distinct'), target: params['count'] as number }),
};
