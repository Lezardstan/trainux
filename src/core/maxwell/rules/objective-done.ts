import type { MaxwellRule } from '../types.js';

/** Shell, priorité 8 : un objectif vient d'être coché (sans que l'exercice soit fini). */
export const objectiveDone: MaxwellRule = {
  name: 'objective_done',
  label: 'Shell : objectif coché',
  mode: 'shell',
  tone: 'pedagogic',
  priority: 8,
  events: ['command'],
  params: {},
  vars: ['count'],
  check: ({ event, state }) =>
    event.type === 'command' && state.newlyChecked > 0 && !state.solved ? { vars: { count: state.checksTotal - state.checksDone } } : null,
};
