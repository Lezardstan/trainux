import type { Rule } from '../types.js';

export const commandLength: Rule = {
  name: 'command_length',
  label: "Test live : ligne de commande réussie d'au moins N caractères",
  events: ['command'],
  params: { min_chars: { label: 'caractères', min: 10, max: 4096 } },
  check: ({ event, params }) => event.type === 'command' && event.succeeded && event.commands.length > 0 && event.length >= (params['min_chars'] as number),
};
