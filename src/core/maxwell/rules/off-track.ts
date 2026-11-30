import { isExit, isForkBomb, isNaturalLanguage, isShadowPeek } from '../facts.js';
import type { MaxwellRule } from '../types.js';

/** Shell, priorité 2 : le joueur sort du cadre. */
export const offTrack: MaxwellRule = {
  name: 'off_track',
  label: 'Shell : hors cadre (phrase, bombe fork, sudo inutile répété, exit en boucle, /etc/shadow)',
  mode: 'shell',
  tone: 'humour',
  priority: 2,
  events: ['command'],
  params: {
    kind: { type: 'choice', label: 'cas', values: ['natural', 'forkbomb', 'sudo', 'exit', 'shadow'] },
    count: { type: 'int', label: 'répétitions (sudo, exit)', min: 1, max: 50, default: 3 },
  },
  vars: ['cmd'],
  check: ({ event, state, params }) => {
    if (event.type !== 'command') return null;
    const count = params['count'] as number;
    const matched =
      params['kind'] === 'natural'
        ? isNaturalLanguage(event)
        : params['kind'] === 'forkbomb'
          ? isForkBomb(event.line)
          : params['kind'] === 'sudo'
            ? state.pointlessSudo >= count
            : params['kind'] === 'exit'
              ? isExit(event) && state.exits >= count
              : isShadowPeek(event);
    return matched ? { vars: { cmd: event.firstWord } } : null;
  },
};
