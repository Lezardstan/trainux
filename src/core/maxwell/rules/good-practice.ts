import { practiceOf, PRACTICE_KINDS } from '../facts.js';
import type { MaxwellRule } from '../types.js';

/** Shell, priorité 10 : après la réussite, une écriture plus simple de la ligne. */
export const goodPractice: MaxwellRule = {
  name: 'good_practice',
  label: 'Shell : après réussite, bonne pratique (cat f | grep x → grep x f)',
  mode: 'shell',
  tone: 'pedagogic',
  priority: 10,
  events: ['command'],
  params: { kinds: { type: 'set', label: 'cas', values: PRACTICE_KINDS } },
  vars: ['cmd', 'suggestion'],
  check: ({ event, state, params }) => {
    if (event.type !== 'command' || !state.solved) return null;
    const practice = practiceOf(event.line);
    if (practice === null || !(params['kinds'] as readonly string[]).includes(practice.kind)) return null;
    return { vars: { cmd: event.line, suggestion: practice.suggestion } };
  },
};
