import { EQUIVALENTS } from '../facts.js';
import type { MaxwellRule } from '../types.js';

/** Shell, priorité 4 : commande Linux absente du simulateur, qui a un équivalent ici. */
export const unavailable: MaxwellRule = {
  name: 'unavailable',
  label: 'Shell : commande absente du simulateur, avec un équivalent (awk → cut ou sed)',
  mode: 'shell',
  tone: 'pedagogic',
  priority: 4,
  events: ['command'],
  params: {},
  vars: ['cmd', 'suggestion'],
  check: ({ event, locale }) => {
    if (event.type !== 'command' || event.unavailable === null) return null;
    const equivalent = EQUIVALENTS.get(event.unavailable);
    return equivalent === undefined ? null : { vars: { cmd: event.unavailable, suggestion: equivalent[locale] } };
  },
};
