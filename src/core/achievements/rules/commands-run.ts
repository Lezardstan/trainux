import type { Rule } from '../types.js';

export const commandsRun: Rule = {
  name: 'commands_run',
  label: 'Test live : nombre de lignes de commande tapées',
  events: ['command'],
  params: { count: { label: 'lignes', min: 1, max: 1_000_000 } },
  check: ({ counter, params }) => counter('commands_total') >= (params['count'] as number),
};
