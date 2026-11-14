import type { Rule } from '../types.js';

export const unavailableCommands: Rule = {
  name: 'unavailable_commands',
  label: "Test live : commandes Linux demandées que le simulateur n'a pas",
  events: ['command'],
  params: { count: { label: 'demandes', min: 1, max: 100_000 } },
  check: ({ event, counter, params }) => event.type === 'command' && event.unavailable && counter('unavailable_total') >= (params['count'] as number),
};
