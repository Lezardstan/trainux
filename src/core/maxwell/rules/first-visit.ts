import type { MaxwellRule } from '../types.js';

/** Présentation à la première visite (trois bulles). Jamais déclenchée par une action : lue par introBubbles(). */
export const firstVisit: MaxwellRule = {
  name: 'first_visit',
  label: 'Première visite : présentation (une bulle par étape)',
  mode: 'any',
  tone: 'pedagogic',
  priority: 1,
  events: [],
  params: { step: { type: 'int', label: 'étape', min: 1, max: 3 } },
  vars: [],
  check: () => null,
};
