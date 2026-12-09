// Défi du jour : un script bash à écrire, le même pour tous les joueurs d'un même palier.
//
// Le jour change à minuit, heure de Paris. Les paliers sont les niveaux du jeu : un invité a
// toujours le palier du milieu (intermédiaire) ; un compte commence au premier et monte d'un
// palier à chaque défi réussi. Seule l'exécution du script, dans un système neuf, peut valider
// le défi : les commandes tapées à la main dans le terminal de test ne comptent pas.

import { randomBytes } from 'node:crypto';
import { processEvent } from './achievements/engine.js';
import { enabledChallengeIds, getChallenge, type StoredChallenge } from './daily-challenges.js';
import type { Db } from './db.js';
import { now } from './db.js';
import { levelForPoints } from './quiz.js';
import type { Settings } from './settings.js';

export const DAILY_TIME_ZONE = 'Europe/Paris';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: DAILY_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' });

/** Jour (AAAA-MM-JJ, heure de Paris) d'un instant donné en millisecondes. */
export function dayOf(ms: number): string {
  return dayFormat.format(ms);
}

function dayNumber(day: string): number {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return Math.round(Date.UTC(y, m - 1, d) / 86_400_000);
}

export function previousDay(day: string): string {
  return new Date((dayNumber(day) - 1) * 86_400_000).toISOString().slice(0, 10);
}

export function isDay(value: unknown): value is string {
  return typeof value === 'string' && DAY.test(value) && !Number.isNaN(dayNumber(value));
}

// --- Paliers ---------------------------------------------------------------------------------------------

export interface Tier {
  readonly levelId: number;
  readonly rank: number;
  readonly nameFr: string;
  readonly nameEn: string;
  readonly multiplier: number;
}

export function tiers(db: Db): Tier[] {
  return (
    db.prepare('SELECT id, rank, name_fr, name_en, multiplier FROM levels ORDER BY rank').all() as Array<{
      id: number;
      rank: number;
      name_fr: string;
      name_en: string;
      multiplier: number;
    }>
  ).map((row) => ({ levelId: row.id, rank: row.rank, nameFr: row.name_fr, nameEn: row.name_en, multiplier: row.multiplier }));
}

/** Palier des invités : celui du milieu (intermédiaire). */
export function guestTier(db: Db): Tier | null {
  const list = tiers(db);
  return list[Math.floor((list.length - 1) / 2)] ?? null;
}

/** Palier proposé à un compte : le plus haut niveau dont le rang ne dépasse pas sa progression. */
export function playerTier(db: Db, userId: number): Tier | null {
  const list = tiers(db);
  const rank = (db.prepare('SELECT tier_rank FROM daily_progress WHERE user_id = ?').get(userId) as { tier_rank: number } | undefined)?.tier_rank ?? 1;
  let chosen: Tier | null = list[0] ?? null;
  for (const tier of list) if (tier.rank <= rank) chosen = tier;
  return chosen;
}

/**
 * Défi d'un jour pour un palier : celui que l'admin a programmé, sinon un tirage à tour de rôle
 * parmi les défis actifs du palier (le même pour tous). Sans défi à ce palier, le plus proche en
 * dessous, puis au-dessus.
 */
export function challengeOfDay(db: Db, day: string, tier: Tier): StoredChallenge | null {
  const scheduled = db.prepare('SELECT challenge_id FROM daily_schedule WHERE day = ? AND level_id = ?').get(day, tier.levelId) as
    | { challenge_id: number }
    | undefined;
  if (scheduled !== undefined) {
    const challenge = getChallenge(db, scheduled.challenge_id);
    if (challenge !== null && challenge.enabled) return challenge;
  }
  const list = tiers(db);
  const below = list.filter((t) => t.rank < tier.rank).reverse();
  const above = list.filter((t) => t.rank > tier.rank);
  for (const candidate of [tier, ...below, ...above]) {
    const ids = enabledChallengeIds(db, candidate.levelId);
    if (ids.length === 0) continue;
    const id = ids[((dayNumber(day) % ids.length) + ids.length) % ids.length] as number;
    const challenge = getChallenge(db, id);
    if (challenge !== null) return challenge;
  }
  return null;
}

/** Programme un défi pour un jour (son palier est celui du défi). null : retire la programmation. */
export function scheduleChallenge(db: Db, day: string, levelId: number, challengeId: number | null): void {
  if (challengeId === null) db.prepare('DELETE FROM daily_schedule WHERE day = ? AND level_id = ?').run(day, levelId);
  else {
    db.prepare(
      `INSERT INTO daily_schedule (day, level_id, challenge_id) VALUES (?, ?, ?)
       ON CONFLICT (day, level_id) DO UPDATE SET challenge_id = excluded.challenge_id`,
    ).run(day, levelId, challengeId);
  }
}

export interface ScheduleRow {
  day: string;
  levelId: number;
  level: string;
  challengeId: number;
  slug: string;
  title: string;
}

/** Programmation à partir d'un jour donné (les 60 prochaines entrées). */
export function upcomingSchedule(db: Db, from: string): ScheduleRow[] {
  return db
    .prepare(
      `SELECT s.day, s.level_id AS levelId, l.name_fr AS level, s.challenge_id AS challengeId, d.slug, d.title_fr AS title
       FROM daily_schedule s JOIN levels l ON l.id = s.level_id JOIN daily_challenges d ON d.id = s.challenge_id
       WHERE s.day >= ? ORDER BY s.day, l.rank LIMIT 60`,
    )
    .all(from) as ScheduleRow[];
}

// --- Progression d'un compte -----------------------------------------------------------------------------

export interface DailyProgress {
  readonly tierRank: number;
  /** Série en cours : 0 si le dernier défi réussi date d'avant-hier ou plus. */
  readonly streak: number;
  readonly bestStreak: number;
  readonly solvedToday: boolean;
  /** Défi réussi aujourd'hui (pour le réafficher). */
  readonly todayChallengeId: number | null;
}

export function progressOf(db: Db, userId: number, today: string): DailyProgress {
  const row = db.prepare('SELECT tier_rank, current_streak, best_streak, last_day FROM daily_progress WHERE user_id = ?').get(userId) as
    | { tier_rank: number; current_streak: number; best_streak: number; last_day: string | null }
    | undefined;
  const result = db.prepare('SELECT challenge_id FROM daily_results WHERE user_id = ? AND day = ?').get(userId, today) as
    | { challenge_id: number | null }
    | undefined;
  const alive = row !== undefined && (row.last_day === today || row.last_day === previousDay(today));
  return {
    tierRank: row?.tier_rank ?? 1,
    streak: alive ? (row?.current_streak ?? 0) : 0,
    bestStreak: row?.best_streak ?? 0,
    solvedToday: result !== undefined,
    todayChallengeId: result?.challenge_id ?? null,
  };
}

export interface DailySuccess {
  readonly points: number;
  readonly streak: number;
  readonly bestStreak: number;
  /** Rang du palier proposé au prochain défi. */
  readonly nextRank: number;
  readonly levelBefore: number;
  readonly levelAfter: number;
  /** Succès débloqués (identifiants). */
  readonly unlocked: string[];
  /** Défi du jour déjà enregistré : rien n'a changé. */
  readonly already: boolean;
}

/** Enregistre la réussite du défi du jour d'un compte : points, série, palier suivant, succès. */
export function recordSuccess(db: Db, settings: Settings, userId: number, day: string, challenge: StoredChallenge, attempts: number): DailySuccess {
  const at = now();
  const outcome = db.transaction((): DailySuccess => {
    db.prepare('INSERT INTO user_stats (user_id) VALUES (?) ON CONFLICT (user_id) DO NOTHING').run(userId);
    const levelBefore = (db.prepare('SELECT level FROM user_stats WHERE user_id = ?').get(userId) as { level: number }).level;
    const progress = db.prepare('SELECT tier_rank, current_streak, best_streak, last_day FROM daily_progress WHERE user_id = ?').get(userId) as
      | { tier_rank: number; current_streak: number; best_streak: number; last_day: string | null }
      | undefined;
    if (db.prepare('SELECT 1 FROM daily_results WHERE user_id = ? AND day = ?').get(userId, day) !== undefined) {
      return {
        points: 0,
        streak: progress?.current_streak ?? 0,
        bestStreak: progress?.best_streak ?? 0,
        nextRank: progress?.tier_rank ?? 1,
        levelBefore,
        levelAfter: levelBefore,
        unlocked: [],
        already: true,
      };
    }
    const streak = progress?.last_day === previousDay(day) ? progress.current_streak + 1 : 1;
    const bestStreak = Math.max(streak, progress?.best_streak ?? 0);
    const multiplier = (db.prepare('SELECT multiplier FROM levels WHERE id = ?').get(challenge.levelId) as { multiplier: number } | undefined)?.multiplier ?? 1;
    const points = Math.max(0, Math.round(settings.daily_base_points * multiplier));
    const maxRank = (db.prepare('SELECT max(rank) AS r FROM levels').get() as { r: number | null }).r ?? 1;
    // La difficulté monte d'un palier à chaque défi réussi, jusqu'au dernier niveau.
    const nextRank = Math.min(maxRank, Math.max(progress?.tier_rank ?? 1, challenge.levelRank) + 1);
    db.prepare(
      'INSERT INTO daily_results (user_id, day, level_id, challenge_id, attempts, points, solved_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(userId, day, challenge.levelId, challenge.id, Math.max(1, attempts), points, at);
    db.prepare(
      `INSERT INTO daily_progress (user_id, tier_rank, current_streak, best_streak, last_day) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET tier_rank = excluded.tier_rank, current_streak = excluded.current_streak,
         best_streak = excluded.best_streak, last_day = excluded.last_day`,
    ).run(userId, nextRank, streak, bestStreak, day);
    const stats = db.prepare('UPDATE user_stats SET points = points + ? WHERE user_id = ? RETURNING points').get(points, userId) as { points: number };
    const levelAfter = levelForPoints(stats.points);
    db.prepare('UPDATE user_stats SET level = ? WHERE user_id = ?').run(levelAfter, userId);
    return { points, streak, bestStreak, nextRank, levelBefore, levelAfter, unlocked: [], already: false };
  }).immediate();
  if (outcome.already) return outcome;
  const unlocked = processEvent(db, userId, { type: 'daily', streak: outcome.streak }, at);
  return { ...outcome, unlocked };
}

// --- État de la page, gardé dans la session ----------------------------------------------------------------

/** Brouillon du script gardé dans la session, en caractères. */
export const DRAFT_MAX = 8000;

export interface DailyState {
  mode: 'daily';
  /** Identifiant aléatoire : nomme le terminal de test de la session. */
  nonce: string;
  day: string;
  challengeId: number;
  /** Rang du palier du défi affiché. */
  rank: number;
  /** Validations demandées aujourd'hui. */
  attempts: number;
  solved: boolean;
  /** Script en cours d'écriture (recopié à chaque envoi). */
  draft: string;
  /** Dernière validation : conditions remplies et sortie du script. */
  last: { passed: boolean[]; output: string; status: number } | null;
  /** Réussite du jour : points gagnés et série (comptes seulement). */
  reward: { points: number; streak: number; unlocked: string[] } | null;
}

export function isDailyState(value: unknown): value is DailyState {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    v['mode'] === 'daily' &&
    typeof v['nonce'] === 'string' &&
    isDay(v['day']) &&
    Number.isInteger(v['challengeId']) &&
    Number.isInteger(v['rank']) &&
    Number.isInteger(v['attempts']) &&
    typeof v['solved'] === 'boolean' &&
    typeof v['draft'] === 'string'
  );
}

export function newDailyState(day: string, challenge: StoredChallenge, solved: boolean): DailyState {
  return {
    mode: 'daily',
    nonce: randomBytes(8).toString('hex'),
    day,
    challengeId: challenge.id,
    rank: challenge.levelRank,
    attempts: 0,
    solved,
    draft: challenge.starter,
    last: null,
    reward: null,
  };
}

export function terminalKey(sessionHash: string, state: DailyState): string {
  return `${sessionHash}:daily:${state.nonce}`;
}
