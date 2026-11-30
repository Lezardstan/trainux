import { ERROR_KINDS, type MaxwellRule } from '../types.js';

/** Shell, priorité 7 : la même erreur plusieurs fois de suite. */
export const sameError: MaxwellRule = {
  name: 'same_error',
  label: 'Shell : même erreur plusieurs fois de suite (droits, fichier absent, commande inconnue…)',
  mode: 'shell',
  tone: 'pedagogic',
  priority: 7,
  events: ['command'],
  params: {
    kind: { type: 'choice', label: 'erreur', values: ERROR_KINDS },
    count: { type: 'int', label: 'fois de suite', min: 2, max: 50, default: 3 },
  },
  vars: ['count', 'cmd'],
  check: ({ event, state, params }) => {
    const count = params['count'] as number;
    if (event.type !== 'command' || event.errorKind !== params['kind'] || state.sameErrorStreak < count) return null;
    // Toutes les « count » erreurs, pas à chaque ligne.
    return state.sameErrorStreak % count === 0 ? { vars: { count: state.sameErrorStreak, cmd: event.commandWord } } : null;
  },
};
