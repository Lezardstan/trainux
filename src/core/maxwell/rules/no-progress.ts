import type { MaxwellRule } from '../types.js';

/** Shell, priorité 9 : pas de progrès depuis N lignes (seuil réglé par l'admin). Rappelle le bouton et son coût. */
export const noProgress: MaxwellRule = {
  name: 'no_progress',
  label: 'Shell : pas de progrès depuis N lignes (seuil dans les réglages)',
  mode: 'shell',
  tone: 'pedagogic',
  priority: 9,
  events: ['command'],
  params: {},
  vars: ['count'],
  check: ({ event, state }) =>
    event.type === 'command' &&
    state.adviceLeft > 0 &&
    state.linesWithoutProgress > 0 &&
    state.linesWithoutProgress % state.idleThreshold === 0
      ? { vars: { count: state.penaltyPercent } }
      : null,
};
