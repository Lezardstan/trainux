// Moteur du Test live : une partie = une suite d'exercices à réussir dans le terminal simulé.
//
// Comme pour le quizz, l'état de la partie est gardé côté serveur, dans la session (quelques
// nombres). Le terminal lui-même est en mémoire du service (live-terminals.ts). Le navigateur
// n'envoie que des lignes de commande ; il ne reçoit jamais la solution ni le détail des
// conditions, seulement leur libellé et si elles sont remplies.

import { isLevelOpen } from './levels.js';
import { randomBytes, randomInt } from 'node:crypto';
import { evaluate, type Check } from '../shell/exercise.js';
import type { ShellLocale } from '../shell/shell.js';
import { nearAchievements, processEvent } from './achievements/engine.js';
import type { GameEvent } from './achievements/types.js';
import { adviceQuota, shellAdviceStatus, takeShellAdvice, type AdviceStatus } from './maxwell/advice.js';
import { publicState, react } from './maxwell/engine.js';
import { commandEvent, isDangerous, isExit, isPointlessSudo } from './maxwell/facts.js';
import { memoryOf, newMaxwellState, resetForNext, type Bubble, type MaxwellState } from './maxwell/types.js';
import { now, type Db } from './db.js';
import { getExercise, type StoredExercise } from './exercises.js';
import { appendTranscript, type Terminal, type TerminalLimits, type TerminalStore } from './live-terminals.js';
import { computePoints, levelForPoints } from './quiz.js';
import type { Settings } from './settings.js';

export interface LiveOptions {
  readonly levelId: number;
  readonly categoryIds: readonly number[];
  readonly count: number;
  readonly random: boolean;
}

export interface LiveResult {
  exerciseId: number;
  success: boolean;
  points: number;
  hintsUsed: number;
  commands: number;
  durationMs: number;
  /** Succès débloqués pendant cet exercice. */
  unlocked?: string[];
}

export interface LiveState {
  mode: 'live';
  /** Identifiant aléatoire de la partie : sert à nommer ses terminaux. */
  nonce: string;
  gameId: number | null;
  userId: number | null;
  levelName: string;
  levelNameEn: string;
  multiplier: number;
  maxHints: number;
  exerciseIds: number[];
  index: number;
  phase: 'exercise' | 'feedback' | 'done';
  /** Début de l'exercice en cours (millisecondes), null tant qu'il n'a pas été affiché. */
  startedAt: number | null;
  hintsUsed: number;
  /** Lignes de commande tapées pour l'exercice en cours. */
  commands: number;
  score: number;
  streak: number;
  bestStreak: number;
  results: LiveResult[];
  levelBefore: number | null;
  levelAfter: number | null;
  unlocked: string[];
  /** Succès débloqués depuis le début de l'exercice en cours. */
  pending?: string[];
  /** Maxwell : conseils donnés, compteurs de l'exercice, réactions déjà dites (voir core/maxwell). */
  maxwell?: MaxwellState;
}

export type LiveStartResult =
  | { readonly ok: true; readonly state: LiveState }
  | { readonly ok: false; readonly error: string; readonly vars?: Record<string, number> };

function shuffle<T>(items: T[]): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [items[i], items[j]] = [items[j] as T, items[i] as T];
  }
  return items;
}

/** Nombre d'exercices actifs par niveau et catégorie (pour la page de réglages). */
export function availableExercises(db: Db, levelId: number, categoryIds: readonly number[]): number[] {
  if (categoryIds.length === 0) return [];
  const placeholders = categoryIds.map(() => '?').join(', ');
  return (
    db
      .prepare(`SELECT id FROM exercises WHERE enabled = 1 AND level_id = ? AND category_id IN (${placeholders}) ORDER BY id`)
      .all(levelId, ...categoryIds) as Array<{ id: number }>
  ).map((row) => row.id);
}

export function startLive(db: Db, settings: Settings, options: LiveOptions, userId: number | null): LiveStartResult {
  const level = db.prepare('SELECT name_fr, name_en, multiplier, max_hints FROM levels WHERE id = ?').get(options.levelId) as
    | { name_fr: string; name_en: string; multiplier: number; max_hints: number }
    | undefined;
  // Les erreurs sont des clés de traduction (locales/*.json).
  if (level === undefined) return { ok: false, error: 'quiz.error.level' };
  // Niveau verrouillé (points insuffisants, ou réservé aux comptes) : refusé quoi qu'envoie la page.
  if (!isLevelOpen(db, options.levelId, userId)) return { ok: false, error: 'quiz.error.locked' };
  if (options.categoryIds.length === 0) return { ok: false, error: 'quiz.error.category' };
  if (!Number.isInteger(options.count) || options.count < settings.live_exercises_min || options.count > settings.live_exercises_max) {
    return { ok: false, error: 'live.error.count', vars: { min: settings.live_exercises_min, max: settings.live_exercises_max } };
  }
  const ids = availableExercises(db, options.levelId, options.categoryIds);
  if (ids.length === 0) return { ok: false, error: 'live.error.empty' };
  const exerciseIds = (options.random ? shuffle(ids) : ids).slice(0, options.count);

  let gameId: number | null = null;
  let levelBefore: number | null = null;
  if (userId !== null) {
    const info = db
      .prepare("INSERT INTO games (user_id, mode, settings, started_at) VALUES (?, 'live', ?, ?)")
      .run(userId, JSON.stringify({ ...options, exercises: exerciseIds.length }), now());
    gameId = Number(info.lastInsertRowid);
    db.prepare('INSERT INTO user_stats (user_id) VALUES (?) ON CONFLICT (user_id) DO NOTHING').run(userId);
    levelBefore = (db.prepare('SELECT level FROM user_stats WHERE user_id = ?').get(userId) as { level: number }).level;
  }
  return {
    ok: true,
    state: {
      mode: 'live',
      nonce: randomBytes(8).toString('hex'),
      gameId,
      userId,
      levelName: level.name_fr,
      levelNameEn: level.name_en,
      multiplier: level.multiplier,
      maxHints: level.max_hints,
      exerciseIds,
      index: 0,
      phase: 'exercise',
      startedAt: null,
      hintsUsed: 0,
      commands: 0,
      score: 0,
      streak: 0,
      bestStreak: 0,
      results: [],
      levelBefore,
      levelAfter: levelBefore,
      unlocked: [],
      maxwell: newMaxwellState(),
    },
  };
}

function finish(db: Db, state: LiveState, abandoned: boolean): void {
  state.phase = 'done';
  if (state.gameId !== null) {
    db.prepare('UPDATE games SET ended_at = ?, score = ? WHERE id = ? AND ended_at IS NULL').run(now(), state.score, state.gameId);
  }
  if (state.userId !== null) {
    const unlocked = processEvent(db, state.userId, {
      type: 'game_end',
      answered: state.results.length,
      total: state.exerciseIds.length,
      correct: state.results.filter((result) => result.success).length,
      score: state.score,
      abandoned,
    });
    state.unlocked = [...state.unlocked, ...unlocked];
  }
}

function advance(db: Db, state: LiveState): void {
  state.index += 1;
  state.startedAt = null;
  state.hintsUsed = 0;
  state.commands = 0;
  state.pending = [];
  resetForNext(memoryOf(state), 'shell');
  if (state.index >= state.exerciseIds.length) finish(db, state, false);
  else state.phase = 'exercise';
}

/**
 * Exercice à jouer. Un exercice supprimé ou désactivé en cours de partie est sauté.
 * Démarre la mesure du temps au premier affichage.
 */
export function currentExercise(db: Db, state: LiveState, nowMs: number): StoredExercise | null {
  while (state.phase === 'exercise') {
    const id = state.exerciseIds[state.index];
    const exercise = id === undefined ? null : getExercise(db, id);
    if (exercise !== null && exercise.enabled) {
      state.startedAt ??= nowMs;
      return exercise;
    }
    advance(db, state);
  }
  return null;
}

/** Exercice dont on affiche le résultat (phase feedback), ou null s'il a disparu. */
export function finishedExercise(db: Db, state: LiveState): StoredExercise | null {
  const result = state.results.at(-1);
  return result === undefined ? null : getExercise(db, result.exerciseId);
}

/** Clé du terminal de l'exercice en cours. Préfixe : la session ; puis la partie et l'exercice. */
export function terminalKey(sessionHash: string, state: LiveState): string {
  return `${sessionHash}:${state.nonce}:${state.index}`;
}

export interface TerminalAccess {
  readonly terminal: Terminal;
  /** Vrai si le terminal vient d'être (re)créé à l'état de départ. */
  readonly fresh: boolean;
}

/**
 * Terminal de l'exercice en cours : celui qui existe, ou un nouveau à l'état de départ.
 * Null si l'état de départ ne tient pas dans les limites actuelles (paramètres réduits par l'admin).
 */
export function openTerminal(
  store: TerminalStore,
  key: string,
  exercise: StoredExercise,
  locale: ShellLocale,
  limits: TerminalLimits,
  nowMs: number,
): TerminalAccess | null {
  const existing = store.get(key, limits, nowMs);
  if (existing !== null) return { terminal: existing, fresh: false };
  try {
    return { terminal: store.open(key, exercise.setup, locale, limits, nowMs), fresh: true };
  } catch {
    return null;
  }
}

/** Saute un exercice impossible à ouvrir, sans le compter. */
export function dropExercise(db: Db, state: LiveState): void {
  if (state.phase === 'exercise') advance(db, state);
}

/** État du bouton « Demander à Maxwell » : conseils autorisés, restants, et s'il a encore quelque chose à dire. */
export function adviceStatus(state: LiveState, exercise: StoredExercise, checks: readonly boolean[]): AdviceStatus {
  return shellAdviceStatus(state.maxHints, state.hintsUsed, exercise, checks, memoryOf(state));
}

/** Conseils encore disponibles (0 si le joueur n'y a plus droit ou si Maxwell n'a plus rien à dire). */
export function hintsLeft(state: LiveState, exercise: StoredExercise, checks: readonly boolean[] = []): number {
  const status = adviceStatus(state, exercise, checks);
  return status.more ? status.left : 0;
}

/**
 * Demande un conseil à Maxwell pour l'exercice en cours. `checks` : objectifs remplis
 * actuellement ; `seen` : nombre de conseils affichés par la page (une demande répétée ou
 * périmée ne compte pas). Compté comme un indice. Vrai si un conseil a été donné.
 */
export function useHint(state: LiveState, exercise: StoredExercise, checks: readonly boolean[] = [], seen: number = state.hintsUsed): boolean {
  if (state.phase !== 'exercise' || state.exerciseIds[state.index] !== exercise.id) return false;
  if (takeShellAdvice(state.maxHints, state.hintsUsed, seen, exercise, checks, memoryOf(state)) === null) return false;
  state.hintsUsed += 1;
  return true;
}

/** Libellé d'une condition pour le joueur (null : libellé générique « condition n »). */
export function checkLabel(check: Check, locale: ShellLocale): string | null {
  return check.label?.[locale] ?? null;
}

/** Points d'un exercice réussi : même formule que le quizz, avec les points de base du Test live. */
export function exercisePoints(state: LiveState, settings: Settings): number {
  return computePoints(
    { correctness: 1, multiplier: state.multiplier, streak: state.streak, hintsUsed: state.hintsUsed },
    { ...settings, score_base_points: settings.live_base_points },
  );
}

/** Enregistre la fin d'un exercice (réussi ou passé). */
function record(db: Db, state: LiveState, exercise: StoredExercise, success: boolean, points: number, nowMs: number): LiveResult {
  const result: LiveResult = {
    exerciseId: exercise.id,
    success,
    points,
    hintsUsed: state.hintsUsed,
    commands: state.commands,
    durationMs: Math.max(0, nowMs - (state.startedAt ?? nowMs)),
  };
  state.streak = success ? state.streak + 1 : 0;
  state.bestStreak = Math.max(state.bestStreak, state.streak);
  state.score += points;
  state.results.push(result);
  state.phase = 'feedback';

  if (state.userId !== null && state.gameId !== null) {
    const { userId, gameId } = state;
    db.transaction(() => {
      db.prepare(
        `INSERT INTO exercise_attempts (game_id, exercise_id, success, commands, hints_used, points, duration_ms, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(gameId, exercise.id, success ? 1 : 0, result.commands, result.hintsUsed, points, result.durationMs, now());
      db.prepare('UPDATE games SET score = ? WHERE id = ?').run(state.score, gameId);
      // Les séries du profil restent celles du quizz : seuls les points et le niveau sont communs.
      const stats = db.prepare('UPDATE user_stats SET points = points + ? WHERE user_id = ? RETURNING points').get(points, userId) as {
        points: number;
      };
      state.levelAfter = levelForPoints(stats.points);
      db.prepare('UPDATE user_stats SET level = ? WHERE user_id = ?').run(state.levelAfter, userId);
    }).immediate();
    const unlocked = processEvent(db, userId, {
      type: 'exercise',
      success,
      hintsUsed: result.hintsUsed,
      commands: result.commands,
      durationMs: result.durationMs,
    });
    state.unlocked = [...state.unlocked, ...unlocked];
    result.unlocked = [...(state.pending ?? []), ...unlocked];
  }
  state.pending = [];
  return result;
}

export interface LineOutcome {
  /** Texte à afficher : invite, ligne tapée, puis ce que la commande a affiché. */
  readonly echo: string;
  readonly prompt: string;
  readonly clear: boolean;
  readonly exit: boolean;
  /** Pour chaque condition : remplie ou non. */
  readonly checks: boolean[];
  readonly solved: boolean;
  readonly points: number;
  /** Identifiants des succès débloqués par cette ligne. */
  readonly unlocked: string[];
  /** Réaction de Maxwell à cette ligne, ou null. */
  readonly maxwell: Bubble | null;
  /** État du bouton de conseil après cette ligne. */
  readonly advice: AdviceStatus;
}

export interface LineOptions {
  /** Langue du joueur, pour le texte de la réaction. */
  readonly locale: ShellLocale;
  /** Faux si les réactions sont coupées (admin, préférence du joueur). */
  readonly reactions: boolean;
}

export const MAX_LINE_LENGTH = 4096;

/** Règles dont la réaction explique l'erreur de la ligne (le conseil ne la répète pas). */
const EXPLAINING_RULES = new Set(['same_error', 'typo', 'unavailable', 'unsupported_option', 'unsupported_syntax', 'off_track']);

/** Exécute une ligne dans le terminal de l'exercice en cours, puis contrôle les conditions. */
export function runLine(
  db: Db,
  settings: Settings,
  state: LiveState,
  exercise: StoredExercise,
  terminal: Terminal,
  line: string,
  nowMs: number,
  options: LineOptions = { locale: 'fr', reactions: true },
): LineOutcome {
  const shell = terminal.shell;
  // Une seule ligne : un retour à la ligne collé dans le champ coupe la saisie.
  const typed = line.split(/\r?\n/)[0]?.slice(0, MAX_LINE_LENGTH) ?? '';
  const before = shell.prompt();
  const checksBefore = evaluate(shell, exercise.checks, null);
  const result = shell.run(typed);
  if (typed.trim() !== '') state.commands += 1;
  state.startedAt ??= nowMs;

  const echo = `${before}${typed}\n${result.output}`;
  if (result.clear) terminal.transcript = '';
  else appendTranscript(terminal, echo);

  // Succès liés aux commandes : pour un compte seulement, et pour une ligne non vide.
  const unlocked: string[] = [];
  const facts = commandEvent(typed, result, new Set(shell.commands.keys()));
  const gameEvent: GameEvent = {
    type: 'command',
    length: typed.trim().length,
    pipes: result.pipes,
    succeeded: result.status === 0 && result.unsupported.length === 0,
    commands: result.commands,
    dangerous: result.unsupported.some(isDangerous),
    unavailable: result.unsupported.some((tag) => tag.startsWith('command:') && !isDangerous(tag)),
    errorKind: facts.errorKind,
    firstWord: facts.firstWord,
  };
  if (state.userId !== null && typed.trim() !== '') {
    unlocked.push(...processEvent(db, state.userId, gameEvent));
    state.unlocked = [...state.unlocked, ...unlocked];
    state.pending = [...(state.pending ?? []), ...unlocked];
  }

  const checks = evaluate(shell, exercise.checks, result);
  const solved = state.phase === 'exercise' && checks.every((passed) => passed);
  let points = 0;
  if (solved) {
    points = exercisePoints(state, settings);
    const before = state.unlocked.length;
    record(db, state, exercise, true, points, nowMs);
    // Succès débloqués par la réussite elle-même (premier exercice, total de points…).
    unlocked.push(...state.unlocked.slice(before));
  }

  // Maxwell : compteurs de l'exercice, puis au plus une réaction.
  const memory = memoryOf(state);
  let maxwell: Bubble | null = null;
  if (typed.trim() !== '') {
    const newlyChecked = checks.filter((ok, index) => ok && checksBefore[index] !== true).length;
    memory.idle = newlyChecked > 0 ? 0 : memory.idle + 1;
    memory.checksDone = checks.filter(Boolean).length;
    memory.errorStreak = facts.errorKind === null ? 0 : facts.errorKind === memory.lastError ? memory.errorStreak + 1 : 1;
    memory.lastError = facts.errorKind;
    memory.pointlessSudo = isPointlessSudo(facts) ? memory.pointlessSudo + 1 : 0;
    if (isExit(facts)) memory.exits += 1;
    if (options.reactions && !memory.muted) {
      const quota = adviceQuota(state.maxHints);
      const reaction = react(db, {
        mode: 'shell',
        event: facts,
        state: publicState({
          mode: 'shell',
          adviceLeft: Math.max(0, quota - state.hintsUsed),
          penaltyPercent: settings.score_hint_penalty_percent,
          checksDone: memory.checksDone,
          checksTotal: checks.length,
          newlyChecked,
          solved,
          linesWithoutProgress: memory.idle,
          idleThreshold: settings.maxwell_idle_lines,
          sameErrorStreak: memory.errorStreak,
          pointlessSudo: memory.pointlessSudo,
          exits: memory.exits,
          nearAchievements: state.userId === null ? [] : nearAchievements(db, state.userId, gameEvent, options.locale, 100),
        }),
        memory,
        locale: options.locale,
        repeatMax: settings.maxwell_repeat_max,
        humourOnly: quota === 0,
      });
      if (reaction !== null) {
        maxwell = { kind: reaction.kind, tone: reaction.tone, text: reaction.text };
        memory.last = maxwell;
        if (facts.errorKind !== null && EXPLAINING_RULES.has(reaction.rule) && !memory.explained.includes(facts.errorKind)) memory.explained.push(facts.errorKind);
      }
    }
  }
  const advice = solved
    ? { quota: adviceQuota(state.maxHints), left: 0, more: false }
    : shellAdviceStatus(state.maxHints, state.hintsUsed, exercise, checks, memory);
  return { echo: result.clear ? '' : echo, prompt: shell.prompt(), clear: result.clear, exit: result.exit, checks, solved, points, unlocked, maxwell, advice };
}

/** Conditions remplies dans l'état actuel du terminal (sans nouvelle commande). */
export function currentChecks(exercise: StoredExercise, terminal: Terminal): boolean[] {
  return evaluate(terminal.shell, exercise.checks, null);
}

/** Abandonne l'exercice en cours : zéro point, la série s'arrête. */
export function skipExercise(db: Db, state: LiveState, exercise: StoredExercise, nowMs: number): void {
  if (state.phase === 'exercise') record(db, state, exercise, false, 0, nowMs);
}

/** Passe à l'exercice suivant après le résultat. */
export function nextExercise(db: Db, state: LiveState): void {
  if (state.phase === 'feedback') advance(db, state);
}

/** Arrête la partie. Les exercices déjà terminés restent acquis. */
export function abandonLive(db: Db, state: LiveState): void {
  if (state.phase !== 'done') finish(db, state, true);
}

/** Vérifie qu'un objet lu dans la session a bien la forme d'une partie de Test live. */
export function isLiveState(value: unknown): value is LiveState {
  if (typeof value !== 'object' || value === null) return false;
  const state = value as Partial<LiveState>;
  return (
    state.mode === 'live' &&
    typeof state.nonce === 'string' &&
    /^[0-9a-f]{16}$/.test(state.nonce) &&
    Array.isArray(state.exerciseIds) &&
    Array.isArray(state.results) &&
    typeof state.index === 'number' &&
    typeof state.score === 'number' &&
    (state.phase === 'exercise' || state.phase === 'feedback' || state.phase === 'done')
  );
}
