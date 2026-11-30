// Maxwell dans les parties : réaction après une réponse du Quizz, bilan de fin de partie,
// préférences du joueur. (Les réactions du Shell sont calculées dans live.ts, ligne par ligne.)

import { nearAchievements } from '../achievements/engine.js';
import type { Db } from '../db.js';
import type { LiveState } from '../live.js';
import type { AnswerRecord, GameState, PlayableQuestion } from '../quiz.js';
import type { Settings } from '../settings.js';
import { adviceQuota } from './advice.js';
import { publicState, react } from './engine.js';
import { nearMiss } from './facts.js';
import { memoryOf, type AnswerEvent, type Bubble, type Locale, type Mode } from './types.js';

/** Maxwell est-il actif dans ce mode (réglage de l'admin) ? */
export function maxwellOn(settings: Settings, mode: Mode): boolean {
  return (mode === 'quiz' ? settings.maxwell_quiz : settings.maxwell_shell) === 1;
}

/**
 * Réaction après une réponse validée (jamais avant). `question` est chargée dans la langue
 * du joueur ; `given` est la réponse libre telle que saisie.
 */
export function reactToAnswer(
  db: Db,
  settings: Settings,
  state: GameState,
  record: AnswerRecord,
  question: PlayableQuestion,
  given: string,
  locale: Locale,
): Bubble | null {
  const memory = memoryOf(state);
  memory.last = null;
  if (memory.muted) return null;
  const streakBefore = previousStreak(state);
  // La réponse attendue et la justesse de chaque choix restent ici : la règle ne reçoit que les faits.
  const chosenWrong = question.choices.filter((choice) => !choice.correct && record.selected.includes(choice.id) && choice.why !== '');
  const event: AnswerEvent = {
    type: 'answer',
    questionType: question.type,
    correctness: record.correctness,
    timedOut: record.timedOut,
    given: question.type === 'free' ? given.slice(0, 1000) : '',
    nearMiss: question.type === 'free' && !record.timedOut && record.correctness === 0 ? nearMiss(given, question.answer ?? '') : null,
    why: question.type === 'qcm' && !record.timedOut ? (chosenWrong[0]?.why ?? null) : null,
    streakBefore,
    streak: state.streak,
  };
  const quota = adviceQuota(state.maxHints);
  const reaction = react(db, {
    mode: 'quiz',
    event,
    state: publicState({
      mode: 'quiz',
      adviceLeft: quota,
      penaltyPercent: settings.score_hint_penalty_percent,
      nearAchievements:
        state.userId === null || state.userId === undefined
          ? []
          : nearAchievements(
              db,
              state.userId,
              { type: 'answer', correctness: record.correctness, hintsUsed: record.hintsUsed, durationMs: 0, streak: state.streak, categoryId: question.categoryId },
              locale,
              100,
            ),
    }),
    memory,
    locale,
    repeatMax: settings.maxwell_repeat_max,
    humourOnly: quota === 0,
  });
  if (reaction === null) return null;
  memory.last = { kind: reaction.kind, tone: reaction.tone, text: reaction.text };
  return memory.last;
}

/** Série de bonnes réponses juste avant la dernière réponse. */
function previousStreak(state: GameState): number {
  let streak = 0;
  for (const answer of state.answers.slice(0, -1)) streak = answer.correctness === 1 ? streak + 1 : 0;
  return streak;
}

// ---------------------------------------------------------------------------
// Bilan de fin de partie
// ---------------------------------------------------------------------------

interface Tally {
  name: string;
  score: number;
  count: number;
}

function weakest(tallies: Map<number, Tally>): { category: string; percent: number } | null {
  let worst: { category: string; percent: number } | null = null;
  for (const tally of tallies.values()) {
    const percent = Math.round((tally.score / tally.count) * 100);
    if (worst === null || percent < worst.percent) worst = { category: tally.name, percent };
  }
  return worst;
}

/**
 * Bilan de la partie terminée, calculé une seule fois et gardé dans la partie.
 * `reactions` : faux si Maxwell est coupé (admin, préférence, « Faire taire »).
 */
export function gameSummary(db: Db, settings: Settings, mode: Mode, state: GameState | LiveState, locale: Locale, reactions: boolean): Bubble | null {
  const memory = memoryOf(state);
  if (memory.summary !== undefined) return memory.summary;
  memory.summary = null;
  if (!reactions || memory.muted) return null;
  const column = locale === 'en' ? 'name_en' : 'name_fr';
  const tallies = new Map<number, Tally>();
  const add = (row: { id: number; name: string } | undefined, score: number): void => {
    if (row === undefined) return;
    const tally = tallies.get(row.id) ?? { name: row.name, score: 0, count: 0 };
    tally.score += score;
    tally.count += 1;
    tallies.set(row.id, tally);
  };
  let answered: number;
  let perfect: boolean;
  if (mode === 'quiz') {
    const quiz = state as GameState;
    const find = db.prepare(`SELECT c.id, c.${column} AS name FROM questions q JOIN categories c ON c.id = q.category_id WHERE q.id = ?`);
    for (const answer of quiz.answers) add(find.get(answer.questionId) as { id: number; name: string } | undefined, answer.correctness);
    answered = quiz.answers.length;
    perfect = answered > 0 && quiz.answers.every((answer) => answer.correctness === 1);
  } else {
    const live = state as LiveState;
    const find = db.prepare(`SELECT c.id, c.${column} AS name FROM exercises e JOIN categories c ON c.id = e.category_id WHERE e.id = ?`);
    for (const result of live.results) add(find.get(result.exerciseId) as { id: number; name: string } | undefined, result.success ? 1 : 0);
    answered = live.results.length;
    perfect = answered > 0 && live.results.every((result) => result.success);
  }
  const quota = adviceQuota(state.maxHints);
  const reaction = react(db, {
    mode,
    event: { type: 'game_end', mode, answered, weakest: weakest(tallies), perfect },
    state: publicState({ mode, adviceLeft: quota, penaltyPercent: settings.score_hint_penalty_percent }),
    memory,
    locale,
    repeatMax: settings.maxwell_repeat_max,
    humourOnly: quota === 0,
  });
  memory.summary = reaction === null ? null : { kind: 'summary', tone: reaction.tone, text: reaction.text };
  return memory.summary;
}

// ---------------------------------------------------------------------------
// Préférences d'un compte (un invité les garde dans sa session)
// ---------------------------------------------------------------------------

export interface MaxwellPrefs {
  readonly reactions: boolean;
  readonly introSeen: boolean;
}

export function accountPrefs(db: Db, userId: number): MaxwellPrefs {
  const row = db.prepare('SELECT maxwell_reactions, maxwell_intro_seen FROM users WHERE id = ?').get(userId) as
    | { maxwell_reactions: number; maxwell_intro_seen: number }
    | undefined;
  return { reactions: row?.maxwell_reactions !== 0, introSeen: row?.maxwell_intro_seen === 1 };
}

export function setAccountPref(db: Db, userId: number, pref: 'reactions' | 'introSeen', value: boolean): void {
  const column = pref === 'reactions' ? 'maxwell_reactions' : 'maxwell_intro_seen';
  db.prepare(`UPDATE users SET ${column} = ? WHERE id = ?`).run(value ? 1 : 0, userId);
}
