import type { MaxwellRule } from '../types.js';

/** Quizz, priorité 4 : série atteinte, ou série perdue après N bonnes réponses. */
export const quizStreak: MaxwellRule = {
  name: 'quiz_streak',
  label: 'Quizz : série de N bonnes réponses, ou série perdue après N',
  mode: 'quiz',
  tone: 'pedagogic',
  priority: 4,
  events: ['answer'],
  params: {
    kind: { type: 'choice', label: 'cas', values: ['reached', 'lost'] },
    count: { type: 'int', label: 'longueur de la série', min: 2, max: 1000 },
  },
  vars: ['count'],
  check: ({ event, params }) => {
    if (event.type !== 'answer') return null;
    const count = params['count'] as number;
    if (params['kind'] === 'reached') return event.streak === count ? { vars: { count } } : null;
    return event.streak === 0 && event.streakBefore >= count ? { vars: { count: event.streakBefore } } : null;
  },
};
