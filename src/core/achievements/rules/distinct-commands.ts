import type { Rule } from '../types.js';

export const distinctCommands: Rule = {
  name: 'distinct_commands',
  label: 'Test live : nombre de commandes différentes utilisées',
  events: ['command'],
  params: { count: { label: 'commandes', min: 1, max: 500 } },
  check: ({ counter, params }) => counter('commands_distinct') >= (params['count'] as number),
};
