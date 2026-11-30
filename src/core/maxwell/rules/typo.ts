import type { MaxwellRule } from '../types.js';

/** Shell, priorité 3 : faute de frappe sur le nom d'une commande. */
export const typo: MaxwellRule = {
  name: 'typo',
  label: 'Shell : faute de frappe (gerp → grep, cd.. → cd .., ls-l → ls -l)',
  mode: 'shell',
  tone: 'pedagogic',
  priority: 3,
  events: ['command'],
  params: {},
  vars: ['cmd', 'suggestion'],
  check: ({ event }) => (event.type === 'command' && event.typo !== null ? { vars: { cmd: event.typo.word, suggestion: event.typo.suggestion } } : null),
};
