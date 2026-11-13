// Profil d'un joueur, classement, préférences.

import type { Db } from './db.js';
import { pointsForLevel } from './quiz.js';

export interface Profile {
  readonly points: number;
  readonly level: number;
  readonly nextLevelAt: number;
  readonly bestStreak: number;
  readonly games: number;
  readonly answers: number;
  readonly correct: number;
  /** Réponses partiellement justes (QCM à plusieurs réponses). */
  readonly partial: number;
  readonly rank: number | null;
  readonly recent: Array<{
    startedAt: number;
    score: number;
    answers: number;
    correct: number;
    partial: number;
    finished: boolean;
  }>;
}

export function getProfile(db: Db, userId: number): Profile {
  const stats = (db.prepare('SELECT points, level, best_streak FROM user_stats WHERE user_id = ?').get(userId) as
    | { points: number; level: number; best_streak: number }
    | undefined) ?? { points: 0, level: 1, best_streak: 0 };
  const totals = db
    .prepare(
      `SELECT COUNT(DISTINCT g.id) AS games, COUNT(a.id) AS answers,
              COALESCE(SUM(a.correctness = 1), 0) AS correct,
              COALESCE(SUM(a.correctness > 0 AND a.correctness < 1), 0) AS partial
       FROM games g LEFT JOIN game_answers a ON a.game_id = g.id WHERE g.user_id = ?`,
    )
    .get(userId) as { games: number; answers: number; correct: number; partial: number };
  const recent = db
    .prepare(
      `SELECT g.started_at, g.score, g.ended_at, COUNT(a.id) AS answers,
              COALESCE(SUM(a.correctness = 1), 0) AS correct,
              COALESCE(SUM(a.correctness > 0 AND a.correctness < 1), 0) AS partial
       FROM games g LEFT JOIN game_answers a ON a.game_id = g.id
       WHERE g.user_id = ? GROUP BY g.id ORDER BY g.id DESC LIMIT 10`,
    )
    .all(userId) as Array<{
    started_at: number;
    score: number;
    ended_at: number | null;
    answers: number;
    correct: number;
    partial: number;
  }>;
  return {
    points: stats.points,
    level: stats.level,
    nextLevelAt: pointsForLevel(stats.level + 1),
    bestStreak: stats.best_streak,
    ...totals,
    rank: rankOf(db, userId),
    recent: recent.map((game) => ({
      startedAt: game.started_at,
      score: game.score,
      answers: game.answers,
      correct: game.correct,
      partial: game.partial,
      finished: game.ended_at !== null,
    })),
  };
}

// Le classement ne compte que les comptes « user » actifs ayant marqué des points.
const RANKED = `FROM user_stats s JOIN users u ON u.id = s.user_id
                WHERE u.role = 'user' AND u.disabled = 0 AND s.points > 0`;

export interface LeaderboardRow {
  readonly rank: number;
  readonly userId: number;
  readonly username: string;
  readonly points: number;
  readonly level: number;
  readonly bestStreak: number;
}

export function leaderboard(db: Db, limit = 50): LeaderboardRow[] {
  const rows = db
    .prepare(
      `SELECT u.id AS userId, u.username, s.points, s.level, s.best_streak AS bestStreak ${RANKED}
       ORDER BY s.points DESC, u.username LIMIT ?`,
    )
    .all(limit) as Array<Omit<LeaderboardRow, 'rank'>>;
  // Égalité de points : même rang.
  let rank = 0;
  let previous = -1;
  return rows.map((row, index) => {
    if (row.points !== previous) rank = index + 1;
    previous = row.points;
    return { ...row, rank };
  });
}

/** Rang d'un compte, ou null s'il n'est pas classé (aucun point, compte désactivé). */
export function rankOf(db: Db, userId: number): number | null {
  const own = db.prepare(`SELECT s.points ${RANKED} AND u.id = ?`).get(userId) as { points: number } | undefined;
  if (own === undefined) return null;
  const better = db.prepare(`SELECT COUNT(*) AS n ${RANKED} AND s.points > ?`).get(own.points) as { n: number };
  return better.n + 1;
}

export function setLocale(db: Db, userId: number, locale: string): boolean {
  if (locale !== 'fr' && locale !== 'en') return false;
  db.prepare('UPDATE users SET locale = ? WHERE id = ?').run(locale, userId);
  return true;
}
