import type { MaxwellRule } from '../types.js';

/** Shell, priorité 5 : option existante sous Linux mais non gérée par le simulateur. */
export const unsupportedOption: MaxwellRule = {
  name: 'unsupported_option',
  label: 'Shell : option non gérée par le simulateur',
  mode: 'shell',
  tone: 'pedagogic',
  priority: 5,
  events: ['command'],
  params: {},
  vars: ['cmd', 'option'],
  check: ({ event }) => (event.type === 'command' && event.option !== null ? { vars: { cmd: event.option.cmd, option: event.option.option } } : null),
};
