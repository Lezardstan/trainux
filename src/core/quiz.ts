// Moteur du quizz : tirage des questions, correction, score, niveaux.
//
// L'état d'une partie en cours est gardé côté serveur, dans la session. Le navigateur ne
// reçoit jamais les bonnes réponses avant d'avoir répondu, et ne peut pas modifier le score.
// Pour un compte, chaque réponse est aussi écrite en base (historique, points, niveau).
// Pour un invité, rien n'est écrit en base.

import { isLevelOpen } from './levels.js';
import { randomInt } from 'node:crypto';
import { processEvent } from './achievements/engine.js';
import { now, type Db } from './db.js';
import type { Settings } from './settings.js';
import { quizAdviceStatus, takeQuizAdvice } from './maxwell/advice.js';
import { memoryOf, newMaxwellState, resetForNext, type MaxwellState } from './maxwell/types.js';

export type Locale = 'fr' | 'en';

export interface QuizOptions {
  readonly levelId: number;
  readonly categoryIds: readonly number[];
  readonly count: number;
  readonly timed: boolean;
  readonly random: boolean;
}

export interface AnswerRecord {
  questionId: number;
  correctness: number; // 0 à 1
  points: number;
  hintsUsed: number;
  timedOut: boolean;
  selected: number[]; // identifiants des réponses cochées (QCM)
  text: string; // réponse saisie (libre)
  unlocked?: string[]; // succès débloqués par cette réponse
}

export interface GameState {
  gameId: number | null; // ligne de la table games (compte) ou null (invité)
  userId?: number | null; // compte du joueur, ou null pour un invité
  unlocked?: string[]; // succès débloqués pendant la partie
  levelName: string;
  levelNameEn?: string;
  multiplier: number;
  maxHints: number;
  seconds: number;
  timed: boolean;
  questionIds: number[];
  index: number;
  phase: 'question' | 'feedback' | 'done';
  shownAt: number | null; // millisecondes ; null tant que la question n'a pas été affichée
  hintsUsed: number;
  choiceOrder: number[];
  score: number;
  streak: number;
  bestStreak: number;
  answers: AnswerRecord[];
  levelBefore: number | null;
  levelAfter: number | null;
  /** Maxwell : conseils donnés, réponses retirées, réactions déjà dites (voir core/maxwell). */
  maxwell?: MaxwellState;
}

// ---------------------------------------------------------------------------
// Score et niveaux (fonctions pures)
// ---------------------------------------------------------------------------

/** Total de points à atteindre pour passer au niveau n (n ≥ 2) : 100 × (n − 1)^1,5. */
export function pointsForLevel(level: number): number {
  return level <= 1 ? 0 : Math.ceil(100 * Math.pow(level - 1, 1.5));
}

export function levelForPoints(points: number): number {
  let level = 1;
  while (level < 1000 && points >= pointsForLevel(level + 1)) level += 1;
  return level;
}

export interface PointsInput {
  readonly correctness: number;
  readonly multiplier: number;
  /** Bonnes réponses consécutives avant celle-ci. */
  readonly streak: number;
  readonly hintsUsed: number;
}

/** Points d'une réponse : base × multiplicateur × justesse × (1 + bonus de série) × (1 − malus d'indices). */
export function computePoints(input: PointsInput, settings: Settings): number {
  if (input.correctness <= 0) return 0;
  const bonus = Math.min(input.streak * settings.score_streak_step_percent, settings.score_streak_cap_percent);
  const penalty = Math.min(input.hintsUsed * settings.score_hint_penalty_percent, 100);
  const points =
    settings.score_base_points * input.multiplier * input.correctness * (1 + bonus / 100) * (1 - penalty / 100);
  return Math.max(0, Math.round(points));
}

/**
 * Justesse d'un QCM, entre 0 et 1 : (bonnes cochées − mauvaises cochées) / nombre de bonnes.
 * Cocher une mauvaise réponse coûte donc autant que d'en oublier une bonne.
 */
export function gradeChoices(selected: readonly number[], correct: readonly number[]): number {
  if (correct.length === 0) return 0;
  const chosen = new Set(selected);
  const good = correct.filter((id) => chosen.has(id)).length;
  const bad = chosen.size - good;
  return Math.max(0, (good - bad) / correct.length);
}

/** Réponse libre : correspondance exacte, espaces de début et de fin ignorés, casse respectée. */
export function gradeText(given: string, expected: string): number {
  return given.trim() === expected.trim() ? 1 : 0;
}

function shuffle<T>(items: T[]): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [items[i], items[j]] = [items[j] as T, items[i] as T];
  }
  return items;
}

// ---------------------------------------------------------------------------
// Questions
// ---------------------------------------------------------------------------

export interface PlayableChoice {
  readonly id: number;
  readonly text: string;
  readonly correct: boolean;
  /** Explication propre à cette réponse si elle est fausse (champ why), ou chaîne vide. */
  readonly why: string;
}

export interface PlayableQuestion {
  readonly id: number;
  readonly type: 'qcm' | 'free';
  readonly categoryId: number;
  readonly category: string;
  readonly text: string;
  readonly explanation: string;
  readonly choices: PlayableChoice[];
  /** Vrai si plusieurs réponses sont justes (cases à cocher au lieu de boutons radio). */
  readonly multiple: boolean;
  readonly answer: string | null;
  readonly hints: string[];
}

/** Charge une question active, dans la langue demandée. Null si elle n'existe plus. */
export function loadQuestion(db: Db, id: number, locale: Locale): PlayableQuestion | null {
  const column = locale === 'en' ? 'en' : 'fr';
  const row = db
    .prepare(
      `SELECT q.id, q.type, q.category_id AS categoryId, q.text_${column} AS text,
              q.explanation_${column} AS explanation, c.name_${column} AS category
       FROM questions q JOIN categories c ON c.id = q.category_id
       WHERE q.id = ? AND q.enabled = 1`,
    )
    .get(id) as
    | { id: number; type: 'qcm' | 'free'; categoryId: number; text: string; explanation: string; category: string }
    | undefined;
  if (row === undefined) return null;
  const choices = db
    .prepare(`SELECT id, text_${column} AS text, is_correct, why_${column} AS why FROM choices WHERE question_id = ? ORDER BY position`)
    .all(id) as Array<{ id: number; text: string; is_correct: number; why: string }>;
  const answer = db.prepare('SELECT answer FROM free_answers WHERE question_id = ?').get(id) as
    | { answer: string }
    | undefined;
  const hints = db
    .prepare(`SELECT text_${column} AS text FROM hints WHERE question_id = ? ORDER BY position`)
    .all(id) as Array<{ text: string }>;
  return {
    ...row,
    choices: choices.map((choice) => ({ id: choice.id, text: choice.text, correct: choice.is_correct === 1, why: choice.why })),
    multiple: choices.filter((choice) => choice.is_correct === 1).length > 1,
    answer: answer?.answer ?? null,
    hints: hints.map((hint) => hint.text),
  };
}

// ---------------------------------------------------------------------------
// Déroulement d'une partie
// ---------------------------------------------------------------------------

export type StartResult =
  | { readonly ok: true; readonly state: GameState }
  | { readonly ok: false; readonly error: string; readonly vars?: Record<string, number> };

export function startGame(db: Db, settings: Settings, options: QuizOptions, userId: number | null): StartResult {
  const level = db
    .prepare('SELECT name_fr, name_en, multiplier, max_hints, seconds_per_question FROM levels WHERE id = ?')
    .get(options.levelId) as
    | { name_fr: string; name_en: string; multiplier: number; max_hints: number; seconds_per_question: number }
    | undefined;
  // Les erreurs sont des clés de traduction (locales/*.json).
  if (level === undefined) return { ok: false, error: 'quiz.error.level' };
  // Niveau verrouillé (points insuffisants, ou réservé aux comptes) : refusé quoi qu'envoie la page.
  if (!isLevelOpen(db, options.levelId, userId)) return { ok: false, error: 'quiz.error.locked' };
  if (options.categoryIds.length === 0) return { ok: false, error: 'quiz.error.category' };
  if (
    !Number.isInteger(options.count) ||
    options.count < settings.quiz_questions_min ||
    options.count > settings.quiz_questions_max
  ) {
    return {
      ok: false,
      error: 'quiz.error.count',
      vars: { min: settings.quiz_questions_min, max: settings.quiz_questions_max },
    };
  }
  // Le chrono suit la règle fixée par l'admin, quel que soit le choix envoyé.
  const timed = settings.quiz_timer_mode === 2 ? true : settings.quiz_timer_mode === 0 ? false : options.timed;

  const placeholders = options.categoryIds.map(() => '?').join(', ');
  const ids = (
    db
      .prepare(
        `SELECT id FROM questions WHERE enabled = 1 AND level_id = ? AND category_id IN (${placeholders})
         ORDER BY id`,
      )
      .all(options.levelId, ...options.categoryIds) as Array<{ id: number }>
  ).map((row) => row.id);
  if (ids.length === 0) return { ok: false, error: 'quiz.error.empty' };

  // Avec moins de questions que demandé, la partie est simplement plus courte.
  // Sans ordre aléatoire, on prend les premières dans l'ordre de création.
  const questionIds = (options.random ? shuffle(ids) : ids).slice(0, options.count);

  let gameId: number | null = null;
  let levelBefore: number | null = null;
  if (userId !== null) {
    const info = db
      .prepare("INSERT INTO games (user_id, mode, settings, started_at) VALUES (?, 'quiz', ?, ?)")
      .run(userId, JSON.stringify({ ...options, timed, questions: questionIds.length }), now());
    gameId = Number(info.lastInsertRowid);
    db.prepare('INSERT INTO user_stats (user_id) VALUES (?) ON CONFLICT (user_id) DO NOTHING').run(userId);
    levelBefore = (db.prepare('SELECT level FROM user_stats WHERE user_id = ?').get(userId) as { level: number }).level;
  }

  return {
    ok: true,
    state: {
      gameId,
      userId,
      unlocked: [],
      levelName: level.name_fr,
      levelNameEn: level.name_en,
      multiplier: level.multiplier,
      maxHints: level.max_hints,
      seconds: level.seconds_per_question,
      timed,
      questionIds,
      index: 0,
      phase: 'question',
      shownAt: null,
      hintsUsed: 0,
      choiceOrder: [],
      score: 0,
      streak: 0,
      bestStreak: 0,
      answers: [],
      levelBefore,
      levelAfter: levelBefore,
      maxwell: newMaxwellState(),
    },
  };
}

function finish(db: Db, state: GameState, abandoned: boolean): void {
  state.phase = 'done';
  if (state.gameId !== null) {
    db.prepare('UPDATE games SET ended_at = ?, score = ? WHERE id = ? AND ended_at IS NULL').run(
      now(),
      state.score,
      state.gameId,
    );
  }
  if (state.userId !== null && state.userId !== undefined) {
    const unlocked = processEvent(db, state.userId, {
      type: 'game_end',
      answered: state.answers.length,
      total: state.questionIds.length,
      correct: state.answers.filter((record) => record.correctness === 1).length,
      score: state.score,
      abandoned,
    });
    state.unlocked = [...(state.unlocked ?? []), ...unlocked];
  }
}

/**
 * Question à afficher. Démarre le chrono au premier affichage et fixe l'ordre des réponses.
 * Une question supprimée ou désactivée en cours de partie est sautée.
 */
export function currentQuestion(db: Db, state: GameState, locale: Locale, nowMs: number): PlayableQuestion | null {
  while (state.phase === 'question') {
    const id = state.questionIds[state.index];
    const question = id === undefined ? null : loadQuestion(db, id, locale);
    if (question !== null) {
      if (state.shownAt === null) {
        state.shownAt = nowMs;
        state.choiceOrder = shuffle(question.choices.map((choice) => choice.id));
      }
      return question;
    }
    advance(db, state);
  }
  return null;
}

function advance(db: Db, state: GameState): void {
  state.index += 1;
  state.shownAt = null;
  state.hintsUsed = 0;
  state.choiceOrder = [];
  resetForNext(memoryOf(state), 'quiz');
  if (state.index >= state.questionIds.length) finish(db, state, false);
  else state.phase = 'question';
}

/** Secondes restantes pour la question en cours, ou null sans chrono. */
export function remainingSeconds(state: GameState, nowMs: number): number | null {
  if (!state.timed || state.shownAt === null) return null;
  return Math.max(0, Math.ceil(state.seconds - (nowMs - state.shownAt) / 1000));
}

/**
 * Conseils de Maxwell que le joueur peut encore demander pour cette question
 * (0 s'il n'en a plus le droit, ou si Maxwell n'a plus rien à dire).
 */
export function hintsLeft(state: GameState, question: PlayableQuestion): number {
  const status = quizAdviceStatus(state.maxHints, state.hintsUsed, question, memoryOf(state));
  return status.more ? status.left : 0;
}

/**
 * Demande un conseil à Maxwell. `seen` : nombre de conseils affichés par la page au moment
 * de la demande ; une demande répétée ou périmée ne compte pas. Compté comme un indice
 * (malus et hints_used inchangés). Vrai si un conseil a été donné.
 */
export function useHint(state: GameState, question: PlayableQuestion, seen: number = state.hintsUsed): boolean {
  if (state.phase !== 'question' || state.questionIds[state.index] !== question.id) return false;
  if (takeQuizAdvice(state.maxHints, state.hintsUsed, seen, question, memoryOf(state)) === null) return false;
  state.hintsUsed += 1;
  return true;
}

// Marge laissée au réseau et à l'envoi automatique du formulaire en fin de chrono.
const GRACE_MS = 2000;

export interface AnswerInput {
  readonly questionId: number;
  readonly selected: readonly number[];
  readonly text: string;
}

/**
 * Corrige la réponse à la question en cours. Retourne null si la réponse ne correspond pas
 * à la question attendue (double envoi, onglet périmé) : rien n'est alors compté.
 */
export function submitAnswer(
  db: Db,
  state: GameState,
  settings: Settings,
  input: AnswerInput,
  userId: number | null,
  nowMs: number,
): AnswerRecord | null {
  if (state.phase !== 'question' || state.shownAt === null) return null;
  if (state.questionIds[state.index] !== input.questionId) return null;
  const question = loadQuestion(db, input.questionId, 'fr');
  if (question === null) return null;

  const elapsed = nowMs - state.shownAt;
  const timedOut = state.timed && elapsed > state.seconds * 1000 + GRACE_MS;
  // Seules les réponses réellement proposées comptent.
  const offered = new Set(question.choices.map((choice) => choice.id));
  const selected = [...new Set(input.selected)].filter((id) => offered.has(id));
  // Question à réponse unique : en cocher plusieurs (formulaire modifié) vaut zéro.
  const cheated = question.type === 'qcm' && !question.multiple && selected.length > 1;

  let correctness = 0;
  if (!timedOut && !cheated) {
    correctness =
      question.type === 'qcm'
        ? gradeChoices(selected, question.choices.filter((choice) => choice.correct).map((choice) => choice.id))
        : gradeText(input.text, question.answer ?? '');
  }
  const points = computePoints(
    { correctness, multiplier: state.multiplier, streak: state.streak, hintsUsed: state.hintsUsed },
    settings,
  );
  const record: AnswerRecord = {
    questionId: question.id,
    correctness,
    points,
    hintsUsed: state.hintsUsed,
    timedOut,
    selected,
    text: question.type === 'free' ? input.text.slice(0, 200) : '',
  };

  state.streak = correctness === 1 ? state.streak + 1 : 0;
  state.bestStreak = Math.max(state.bestStreak, state.streak);
  state.score += points;
  state.answers.push(record);
  state.phase = 'feedback';

  if (userId !== null && state.gameId !== null) {
    const gameId = state.gameId;
    db.transaction(() => {
      db.prepare(
        `INSERT INTO game_answers (game_id, question_id, given, correctness, points, hints_used, duration_ms, answered_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        gameId,
        question.id,
        question.type === 'qcm' ? JSON.stringify(selected) : record.text,
        correctness,
        points,
        record.hintsUsed,
        Math.max(0, Math.round(elapsed)),
        now(),
      );
      db.prepare('UPDATE games SET score = ? WHERE id = ?').run(state.score, gameId);
      const stats = db
        .prepare(
          `UPDATE user_stats SET points = points + ?, current_streak = ?, best_streak = MAX(best_streak, ?)
           WHERE user_id = ? RETURNING points`,
        )
        .get(points, state.streak, state.bestStreak, userId) as { points: number };
      state.levelAfter = levelForPoints(stats.points);
      db.prepare('UPDATE user_stats SET level = ? WHERE user_id = ?').run(state.levelAfter, userId);
    }).immediate();
    record.unlocked = processEvent(db, userId, {
      type: 'answer',
      correctness,
      hintsUsed: record.hintsUsed,
      durationMs: Math.max(0, Math.round(elapsed)),
      streak: state.streak,
      categoryId: question.categoryId,
    });
    state.unlocked = [...(state.unlocked ?? []), ...record.unlocked];
  }
  return record;
}

/** Passe à la question suivante après la correction. */
export function nextQuestion(db: Db, state: GameState): void {
  if (state.phase === 'feedback') advance(db, state);
}

/** Arrête la partie. Les réponses déjà données restent acquises. */
export function abandonGame(db: Db, state: GameState): void {
  if (state.phase !== 'done') finish(db, state, true);
}

/** Vérifie qu'un objet lu dans la session a bien la forme d'une partie. */
export function isGameState(value: unknown): value is GameState {
  if (typeof value !== 'object' || value === null) return false;
  const state = value as Partial<GameState>;
  return (
    Array.isArray(state.questionIds) &&
    Array.isArray(state.answers) &&
    typeof state.index === 'number' &&
    typeof state.score === 'number' &&
    (state.phase === 'question' || state.phase === 'feedback' || state.phase === 'done')
  );
}
