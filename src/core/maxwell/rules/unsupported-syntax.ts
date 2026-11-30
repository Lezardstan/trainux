import type { MaxwellRule } from '../types.js';

export const SYNTAX_KINDS = ['substitution', 'arithmetic', 'subshell', 'heredoc', 'background', 'braces', 'control', 'parameter', 'redirect'] as const;

/** Shell, priorité 6 : syntaxe non gérée ($(…), boucle…). */
export const unsupportedSyntax: MaxwellRule = {
  name: 'unsupported_syntax',
  label: 'Shell : syntaxe non gérée par le simulateur',
  mode: 'shell',
  tone: 'pedagogic',
  priority: 6,
  events: ['command'],
  params: { kinds: { type: 'set', label: 'syntaxes concernées', values: SYNTAX_KINDS } },
  vars: [],
  check: ({ event, params }) =>
    event.type === 'command' && event.syntax !== null && (params['kinds'] as readonly string[]).includes(event.syntax) ? {} : null,
};
