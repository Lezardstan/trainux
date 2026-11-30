import { isDangerousAnswer, isDunno } from '../facts.js';
import type { MaxwellRule } from '../types.js';

/** Quizz, priorité 1 : réponse hors cadre (« je sais pas », vide, geste dangereux, roman). */
export const quizOffTrack: MaxwellRule = {
  name: 'quiz_off_track',
  label: 'Quizz : réponse libre hors cadre (je sais pas, vide, commande dangereuse, texte très long)',
  mode: 'quiz',
  tone: 'humour',
  priority: 1,
  events: ['answer'],
  params: {
    kind: { type: 'choice', label: 'cas', values: ['dunno', 'empty', 'dangerous', 'long'] },
    length: { type: 'int', label: 'longueur « très long » (caractères)', min: 20, max: 1000, default: 150 },
  },
  vars: [],
  check: ({ event, params }) => {
    if (event.type !== 'answer' || event.questionType !== 'free' || event.correctness > 0 || event.timedOut) return null;
    const given = event.given.trim();
    const kind = params['kind'];
    const matched =
      kind === 'empty' ? given === '' : kind === 'dunno' ? isDunno(given) : kind === 'dangerous' ? isDangerousAnswer(given) : given.length > (params['length'] as number);
    return matched ? {} : null;
  },
};
