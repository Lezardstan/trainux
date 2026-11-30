// Maxwell : conseils (demandés par le joueur, payants, comptés comme des indices).
//
// Quizz : les indices écrits de la question, puis un conseil calculé (QCM : une mauvaise
// réponse retirée ; réponse libre : longueur, puis premier caractère).
// Shell : l'indice écrit suivant, puis un conseil calculé à partir de l'état de la partie.
// Jamais la solution, ni le détail d'une condition, ni la bonne réponse d'un QCM.
//
// Tout est décidé et décompté ici, côté serveur. Une demande porte le nombre de conseils déjà
// reçus : dix demandes identiques envoyées en même temps n'en donnent qu'un.

import { randomInt } from 'node:crypto';
import type { Translate } from '../i18n.js';
import type { AdviceItem, ErrorKind, MaxwellState } from './types.js';

/** Nombre maximal de conseils par question ou exercice. */
export const ADVICE_MAX = 3;

/** Conseils autorisés pour un niveau : min(3, indices max du niveau). */
export function adviceQuota(maxHints: number): number {
  return Math.max(0, Math.min(ADVICE_MAX, maxHints));
}

export interface AdviceStatus {
  /** Conseils autorisés par le niveau (0 : pas de bouton). */
  readonly quota: number;
  /** Conseils encore autorisés. */
  readonly left: number;
  /** Faux si Maxwell n'a plus rien à dire (bouton grisé). */
  readonly more: boolean;
}

// ---------------------------------------------------------------------------
// Quizz
// ---------------------------------------------------------------------------

export interface AdviceQuestion {
  readonly type: 'qcm' | 'free';
  readonly hints: readonly string[];
  readonly choices: ReadonlyArray<{ readonly id: number; readonly text: string; readonly correct: boolean }>;
  readonly answer: string | null;
}

/** Mauvaises réponses encore proposées (non retirées). */
function wrongLeft(question: AdviceQuestion, memory: MaxwellState): number[] {
  return question.choices.filter((choice) => !choice.correct && !memory.removed.includes(choice.id)).map((choice) => choice.id);
}

/** Prochain conseil possible, sans tirage (la réponse retirée est choisie au moment de la demande). */
function nextQuizKind(question: AdviceQuestion, memory: MaxwellState): AdviceItem['kind'] | null {
  const given = memory.advice;
  const hints = given.filter((item) => item.kind === 'hint').length;
  if (hints < question.hints.length) return 'hint';
  if (question.type === 'qcm') return wrongLeft(question, memory).length > 1 ? 'remove' : null; // toujours une mauvaise laissée
  if (question.answer === null || question.answer.trim() === '') return null;
  if (!given.some((item) => item.kind === 'length')) return 'length';
  if (!given.some((item) => item.kind === 'first')) return 'first';
  return null;
}

export function quizAdviceStatus(maxHints: number, used: number, question: AdviceQuestion, memory: MaxwellState): AdviceStatus {
  const quota = adviceQuota(maxHints);
  const left = Math.max(0, quota - used);
  return { quota, left, more: left > 0 && nextQuizKind(question, memory) !== null };
}

/**
 * Donne le conseil suivant. `seen` est le nombre de conseils que la page affichait : s'il ne
 * correspond plus (demande répétée ou périmée), rien n'est donné ni décompté.
 * Retourne null si rien n'est donné.
 */
export function takeQuizAdvice(maxHints: number, used: number, seen: number, question: AdviceQuestion, memory: MaxwellState): AdviceItem | null {
  if (seen !== used) return null;
  if (!quizAdviceStatus(maxHints, used, question, memory).more) return null;
  const kind = nextQuizKind(question, memory);
  let item: AdviceItem;
  if (kind === 'hint') item = { kind: 'hint', index: memory.advice.filter((entry) => entry.kind === 'hint').length };
  else if (kind === 'remove') {
    // Tirage côté serveur, gardé dans la partie : recharger la page ne change rien.
    const candidates = wrongLeft(question, memory);
    const choiceId = candidates[randomInt(candidates.length)] as number;
    memory.removed.push(choiceId);
    item = { kind: 'remove', choiceId };
  } else if (kind === 'length') item = { kind: 'length' };
  else if (kind === 'first') item = { kind: 'first' };
  else return null;
  memory.advice.push(item);
  return item;
}

/** Texte d'un conseil du Quizz. */
export function quizAdviceText(item: AdviceItem, question: AdviceQuestion, t: Translate): string {
  switch (item.kind) {
    case 'hint':
      return question.hints[item.index] ?? '';
    case 'remove':
      return t('maxwell.advice.remove', { choice: question.choices.find((choice) => choice.id === item.choiceId)?.text ?? '' });
    case 'length':
      return t('maxwell.advice.length', { count: [...(question.answer ?? '').trim()].length });
    case 'first':
      return t('maxwell.advice.first', { char: [...(question.answer ?? '').trim()][0] ?? '' });
    default:
      return '';
  }
}

// ---------------------------------------------------------------------------
// Shell
// ---------------------------------------------------------------------------

export interface AdviceExercise {
  readonly hints: ReadonlyArray<{ readonly fr: string; readonly en: string }>;
}

/** Phrase de contexte sur la dernière commande en échec (clés de traduction). */
const CONTEXT_KEYS: Readonly<Record<ErrorKind, string>> = {
  permission: 'maxwell.context.permission',
  not_found: 'maxwell.context.not_found',
  unknown_command: 'maxwell.context.unknown_command',
  option: 'maxwell.context.option',
  syntax: 'maxwell.context.syntax',
  other: 'maxwell.context.other',
};

/** Explication d'une erreur (clés de traduction). « other » n'en a pas. */
const EXPLAIN_KEYS: Readonly<Partial<Record<ErrorKind, string>>> = {
  permission: 'maxwell.explain.permission',
  not_found: 'maxwell.explain.not_found',
  unknown_command: 'maxwell.explain.unknown_command',
  option: 'maxwell.explain.option',
  syntax: 'maxwell.explain.syntax',
};
const EXPLAINED_KINDS = Object.keys(EXPLAIN_KEYS) as ErrorKind[];

function nextShellItem(exercise: AdviceExercise, checks: readonly boolean[], memory: MaxwellState): AdviceItem | null {
  const context = memory.lastError;
  const hints = memory.advice.filter((item) => item.kind === 'hint').length;
  if (hints < exercise.hints.length) return { kind: 'hint', index: hints, context };
  const first = checks.findIndex((ok) => !ok);
  if (first === -1) return null;
  const explain = context !== null && EXPLAINED_KINDS.includes(context) && !memory.explained.includes(context) ? context : null;
  const item: AdviceItem = { kind: 'state', context, remaining: checks.filter((ok) => !ok).length, first, explain };
  // Rien de neuf depuis le dernier conseil calculé (même contexte, mêmes objectifs) : Maxwell n'a plus d'idée.
  const previous = [...memory.advice].reverse().find((entry) => entry.kind === 'state');
  if (previous !== undefined && previous.context === item.context && previous.remaining === item.remaining && previous.first === item.first) return null;
  return item;
}

export function shellAdviceStatus(maxHints: number, used: number, exercise: AdviceExercise, checks: readonly boolean[], memory: MaxwellState): AdviceStatus {
  const quota = adviceQuota(maxHints);
  const left = Math.max(0, quota - used);
  return { quota, left, more: left > 0 && nextShellItem(exercise, checks, memory) !== null };
}

/** Donne le conseil suivant du Shell (même contrôle de `seen` que le Quizz). */
export function takeShellAdvice(
  maxHints: number,
  used: number,
  seen: number,
  exercise: AdviceExercise,
  checks: readonly boolean[],
  memory: MaxwellState,
): AdviceItem | null {
  if (seen !== used) return null;
  if (adviceQuota(maxHints) - used <= 0) return null;
  const item = nextShellItem(exercise, checks, memory);
  if (item === null) return null;
  if (item.kind === 'state' && item.explain !== null) memory.explained.push(item.explain);
  memory.advice.push(item);
  return item;
}

/** Texte d'un conseil du Shell. `labels` : libellés des objectifs, tels que le joueur les voit déjà. */
export function shellAdviceText(item: AdviceItem, exercise: AdviceExercise, labels: readonly string[], locale: 'fr' | 'en', t: Translate): string {
  const parts: string[] = [];
  const context = item.kind === 'hint' || item.kind === 'state' ? (item.context ?? null) : null;
  if (context !== null) parts.push(t(CONTEXT_KEYS[context]));
  if (item.kind === 'hint') {
    const hint = exercise.hints[item.index];
    if (hint !== undefined) parts.push(locale === 'en' ? hint.en : hint.fr);
  } else if (item.kind === 'state') {
    parts.push(t('maxwell.advice.state', { count: item.remaining, label: labels[item.first] ?? '' }));
    if (item.explain !== null && EXPLAIN_KEYS[item.explain] !== undefined) parts.push(t(EXPLAIN_KEYS[item.explain] as string));
  }
  return parts.join(' ');
}
