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
  live_exercises_min: { label: 'Shell : nombre minimal d\'exercices par partie', fallback: 1, min: 1, max: 50 },
  live_exercises_max: { label: 'Shell : nombre maximal d\'exercices par partie', fallback: 20, min: 1, max: 100 },
  live_exercises_default: { label: 'Shell : nombre d\'exercices proposé par défaut', fallback: 5, min: 1, max: 100 },
  live_base_points: { label: 'Shell : points de base par exercice réussi', fallback: 30, min: 1, max: 1000 },
  live_max_files: { label: 'Shell : nombre maximal de fichiers par terminal', fallback: 2000, min: 500, max: 10_000 },
  live_max_kib: { label: 'Shell : taille maximale des fichiers par terminal (Kio)', fallback: 512, min: 256, max: 4096 },
  live_output_kib: { label: 'Shell : sortie maximale d\'une ligne de commande (Kio)', fallback: 64, min: 8, max: 1024 },
  live_commands_per_line: { label: 'Shell : nombre maximal de commandes par ligne', fallback: 64, min: 8, max: 1000 },
  live_regex_ksteps: { label: 'Shell : budget des expressions régulières par ligne (milliers de pas)', fallback: 400, min: 50, max: 10_000 },
  live_lines_per_minute: { label: 'Shell : lignes de commande par minute et par joueur', fallback: 60, min: 10, max: 600 },
  live_terminals_max: { label: 'Shell : nombre maximal de terminaux gardés en mémoire', fallback: 50, min: 5, max: 500 },
  live_idle_minutes: { label: 'Shell : un terminal inactif est fermé après (minutes)', fallback: 30, min: 5, max: 1440 },
  daily_base_points: { label: 'Défi du jour : points de base d\'un défi réussi (multipliés par le niveau)', fallback: 50, min: 1, max: 1000 },
  daily_steps_k: { label: 'Défi du jour : étapes maximales d\'une exécution de script (milliers)', fallback: 100, min: 10, max: 1000 },
  daily_runs_per_minute: { label: 'Défi du jour : exécutions et validations par minute et par joueur', fallback: 20, min: 5, max: 120 },
  backup_keep: { label: 'Sauvegardes : nombre de sauvegardes automatiques conservées', fallback: 14, min: 1, max: 365 },
  maxwell_quiz: { label: 'Maxwell : actif dans le Quizz (0 = non, 1 = oui)', fallback: 1, min: 0, max: 1 },
  maxwell_shell: { label: 'Maxwell : actif dans le Shell (0 = non, 1 = oui)', fallback: 1, min: 0, max: 1 },
  maxwell_idle_lines: { label: 'Maxwell : lignes sans progrès avant de proposer un conseil', fallback: 8, min: 2, max: 100 },
  maxwell_repeat_max: { label: 'Maxwell : répétitions d\'une même réaction par exercice ou partie', fallback: 2, min: 1, max: 20 },
} as const satisfies Record<string, Spec>;

export type SettingKey = keyof typeof SETTING_SPECS;
export type Settings = Record<SettingKey, number>;

/** Mémoire totale accordée aux terminaux du Test live, en Kio. */
export const MAX_TERMINALS_KIB = 256 * 1024;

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
  if (next.live_exercises_min > next.live_exercises_max) {
    errors.push('Le nombre minimal d\'exercices dépasse le nombre maximal');
  }
  if (next.live_exercises_default < next.live_exercises_min || next.live_exercises_default > next.live_exercises_max) {
    errors.push('Le nombre d\'exercices par défaut doit être entre le minimum et le maximum');
  }
  // Garde-fou mémoire : tous les terminaux pleins ne doivent pas dépasser 256 Mio.
  if (next.live_terminals_max * next.live_max_kib > MAX_TERMINALS_KIB) {
    errors.push(`Terminaux en mémoire × taille maximale : ${MAX_TERMINALS_KIB / 1024} Mio au plus (actuellement ${Math.round((next.live_terminals_max * next.live_max_kib) / 1024)} Mio)`);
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
