// Paramètres réglables par l'admin (bornes et valeurs par défaut du jeu, formule de score).
// Chaque paramètre est un nombre, avec des bornes fixées ici.

import { now, type Db } from './db.js';

interface Spec {
  readonly label: string;
  readonly fallback: number;
  readonly min: number;
  readonly max: number;
}

export const SETTING_SPECS = {
  quiz_questions_min: { label: 'Quizz : nombre minimal de questions par partie', fallback: 1, min: 1, max: 100 },
  quiz_questions_max: { label: 'Quizz : nombre maximal de questions par partie', fallback: 50, min: 1, max: 200 },
  quiz_questions_default: { label: 'Quizz : nombre de questions proposé par défaut', fallback: 10, min: 1, max: 200 },
  quiz_timer_mode: {
    label: 'Quizz : chrono (0 = interdit, 1 = au choix du joueur, 2 = imposé)',
    fallback: 1,
    min: 0,
    max: 2,
  },
  score_base_points: { label: 'Score : points de base par question', fallback: 10, min: 1, max: 1000 },
  score_streak_step_percent: {
    label: 'Score : bonus par bonne réponse consécutive (%)',
    fallback: 10,
    min: 0,
    max: 100,
  },
  score_streak_cap_percent: { label: 'Score : plafond du bonus de série (%)', fallback: 50, min: 0, max: 500 },
  score_hint_penalty_percent: { label: 'Score : malus par indice utilisé (%)', fallback: 25, min: 0, max: 100 },
} as const satisfies Record<string, Spec>;

export type SettingKey = keyof typeof SETTING_SPECS;
export type Settings = Record<SettingKey, number>;

export const SETTING_KEYS = Object.keys(SETTING_SPECS) as SettingKey[];

export function getSettings(db: Db): Settings {
  const stored = new Map(
    (db.prepare('SELECT key, value FROM settings').all() as Array<{ key: string; value: string }>).map((row) => [
      row.key,
      row.value,
    ]),
  );
  const settings = {} as Settings;
  for (const key of SETTING_KEYS) {
    const spec: Spec = SETTING_SPECS[key];
    const value = Number(stored.get(key));
    // Valeur absente ou hors bornes (base modifiée à la main) : on retombe sur la valeur par défaut.
    settings[key] =
      Number.isInteger(value) && value >= spec.min && value <= spec.max ? value : spec.fallback;
  }
  return settings;
}

/** Enregistre de nouvelles valeurs. Retourne la liste des erreurs (vide = enregistré). */
export function saveSettings(db: Db, values: Readonly<Record<string, number>>): string[] {
  const errors: string[] = [];
  const next = getSettings(db);
  for (const key of SETTING_KEYS) {
    const spec: Spec = SETTING_SPECS[key];
    const value = values[key];
    if (value === undefined) continue;
    if (!Number.isInteger(value) || value < spec.min || value > spec.max) {
      errors.push(`${spec.label} : nombre entier entre ${spec.min} et ${spec.max} attendu`);
    } else {
      next[key] = value;
    }
  }
  if (next.quiz_questions_min > next.quiz_questions_max) {
    errors.push('Le nombre minimal de questions dépasse le nombre maximal');
  }
  if (
    next.quiz_questions_default < next.quiz_questions_min ||
    next.quiz_questions_default > next.quiz_questions_max
  ) {
    errors.push('Le nombre de questions par défaut doit être entre le minimum et le maximum');
  }
  if (errors.length > 0) return errors;

  const upsert = db.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  );
  db.transaction(() => {
    for (const key of SETTING_KEYS) upsert.run(key, JSON.stringify(next[key]), now());
  }).immediate();
  return [];
}
