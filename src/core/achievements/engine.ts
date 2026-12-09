// Moteur de succès : compteurs, évaluation des règles, gestion et import/export des succès.

import { now, type Db } from '../db.js';
import { RULES } from './registry.js';
import type { GameEvent, Rule } from './types.js';

// ---------------------------------------------------------------------------
// Compteurs par joueur
// ---------------------------------------------------------------------------

export function getCounter(db: Db, userId: number, key: string): number {
  const row = db.prepare('SELECT value FROM user_counters WHERE user_id = ? AND key = ?').get(userId, key) as
    | { value: number }
    | undefined;
  return row?.value ?? 0;
}

function setCounter(db: Db, userId: number, key: string, value: number): void {
  db.prepare(
    `INSERT INTO user_counters (user_id, key, value) VALUES (?, ?, ?)
     ON CONFLICT (user_id, key) DO UPDATE SET value = excluded.value`,
  ).run(userId, key, value);
}

function addCounter(db: Db, userId: number, key: string, delta: number): void {
  db.prepare(
    `INSERT INTO user_counters (user_id, key, value) VALUES (?, ?, ?)
     ON CONFLICT (user_id, key) DO UPDATE SET value = value + excluded.value`,
  ).run(userId, key, delta);
}

const COMMAND_NAME = /^[a-z][a-z0-9_-]{0,30}$/;

/** Met à jour les compteurs communs avant l'évaluation des règles. */
function track(db: Db, userId: number, event: GameEvent, at: number): void {
  if (event.type === 'answer') {
    addCounter(db, userId, 'answers_total', 1);
    if (event.correctness === 1) {
      addCounter(db, userId, 'correct_total', 1);
      if (event.hintsUsed === 0) addCounter(db, userId, 'correct_no_hint', 1);
      setCounter(db, userId, `cat:${event.categoryId}`, 1);
    }
    return;
  }
  if (event.type === 'command') {
    addCounter(db, userId, 'commands_total', 1);
    // Les noms viennent de la table des commandes du simulateur : leur nombre est borné.
    for (const name of new Set(event.commands)) {
      if (COMMAND_NAME.test(name) && getCounter(db, userId, `cmd:${name}`) === 0) {
        setCounter(db, userId, `cmd:${name}`, 1);
        addCounter(db, userId, 'commands_distinct', 1);
      }
    }
    if (event.dangerous) addCounter(db, userId, 'danger_total', 1);
    if (event.unavailable) addCounter(db, userId, 'unavailable_total', 1);
    return;
  }
  if (event.type === 'daily') {
    // La série est tenue par le défi du jour (core/daily.ts) : le compteur la reflète.
    setCounter(db, userId, 'daily_streak', event.streak);
    addCounter(db, userId, 'daily_solved', 1);
    return;
  }
  if (event.type === 'exercise') {
    if (event.success) {
      addCounter(db, userId, 'exercises_solved', 1);
      if (event.hintsUsed === 0) addCounter(db, userId, 'exercises_no_hint', 1);
    }
    return;
  }
  if (event.answered === 0) return; // partie arrêtée sans avoir répondu : ne compte pas
  addCounter(db, userId, 'games_played', 1);
  // Jours consécutifs, comptés en jours UTC.
  const day = Math.floor(at / 86_400);
  const last = getCounter(db, userId, 'last_day');
  if (day !== last) {
    setCounter(db, userId, 'day_streak', day === last + 1 ? getCounter(db, userId, 'day_streak') + 1 : 1);
    setCounter(db, userId, 'last_day', day);
  }
}

// ---------------------------------------------------------------------------
// Paramètres d'une règle
// ---------------------------------------------------------------------------

export type ParamsResult =
  | { readonly ok: true; readonly params: Record<string, number> }
  | { readonly ok: false; readonly errors: string[] };

/** Vérifie des paramètres contre la règle : exactement les clés attendues, entiers bornés. */
export function validateParams(rule: Rule, raw: unknown): ParamsResult {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, errors: ['paramètres : liste clé/valeur attendue'] };
  }
  const errors: string[] = [];
  const params: Record<string, number> = {};
  const given = raw as Record<string, unknown>;
  for (const key of Object.keys(given)) {
    if (!Object.hasOwn(rule.params, key)) errors.push(`paramètre inconnu « ${key.slice(0, 40)} » pour la règle ${rule.name}`);
  }
  for (const [key, spec] of Object.entries(rule.params)) {
    const value = given[key];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < spec.min || value > spec.max) {
      errors.push(`paramètre « ${key} » (${spec.label}) : nombre entier entre ${spec.min} et ${spec.max} attendu`);
    } else {
      params[key] = value;
    }
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, params };
}

/** Lit des paramètres saisis sous la forme « min=500, autre=3 ». Null si la forme est invalide. */
export function parseParamsText(text: string): Record<string, number> | null {
  const params = Object.create(null) as Record<string, number>;
  for (const item of text.split(/[\s,;]+/).filter((part) => part !== '')) {
    const match = /^([a-z][a-z_]{0,39})=([0-9]{1,9})$/.exec(item);
    if (!match) return null;
    params[match[1] as string] = Number(match[2]);
  }
  return params;
}

export function formatParams(params: Readonly<Record<string, number>>): string {
  return Object.entries(params)
    .map(([key, value]) => `${key}=${value}`)
    .join(', ');
}

// ---------------------------------------------------------------------------
// Évaluation
// ---------------------------------------------------------------------------

interface AchievementRow {
  id: number;
  slug: string;
  name_fr: string;
  name_en: string;
  description_fr: string;
  description_en: string;
  rule_type: string;
  rule_params: string;
  hidden: number;
  enabled: number;
}

function parseStored(row: AchievementRow): { rule: Rule; params: Record<string, number> } | null {
  const rule = RULES.get(row.rule_type);
  if (rule === undefined) return null;
  try {
    const checked = validateParams(rule, JSON.parse(row.rule_params));
    return checked.ok ? { rule, params: checked.params } : null;
  } catch {
    return null;
  }
}

/**
 * Traite un événement de jeu pour un compte : met à jour ses compteurs, puis débloque les
 * succès dont la règle est satisfaite. Retourne les identifiants des succès débloqués.
 * Un succès mal configuré (règle inconnue, paramètres invalides) est ignoré sans erreur.
 */
export function processEvent(db: Db, userId: number, event: GameEvent, at: number = now()): string[] {
  const unlocked: string[] = [];
  db.transaction(() => {
    track(db, userId, event, at);
    const stats = (db.prepare('SELECT points, level, best_streak FROM user_stats WHERE user_id = ?').get(userId) as
      | { points: number; level: number; best_streak: number }
      | undefined) ?? { points: 0, level: 1, best_streak: 0 };
    const candidates = db
      .prepare(
        `SELECT * FROM achievements a WHERE a.enabled = 1 AND NOT EXISTS
           (SELECT 1 FROM user_achievements ua WHERE ua.user_id = ? AND ua.achievement_id = a.id)
         ORDER BY a.id`,
      )
      .all(userId) as AchievementRow[];
    const unlock = db.prepare(
      'INSERT OR IGNORE INTO user_achievements (user_id, achievement_id, unlocked_at) VALUES (?, ?, ?)',
    );
    for (const row of candidates) {
      const parsed = parseStored(row);
      if (parsed === null || !parsed.rule.events.includes(event.type)) continue;
      const satisfied = parsed.rule.check({
        db,
        userId,
        event,
        params: parsed.params,
        stats: { points: stats.points, level: stats.level, bestStreak: stats.best_streak },
        counter: (key) => getCounter(db, userId, key),
      });
      if (satisfied && unlock.run(userId, row.id, at).changes === 1) unlocked.push(row.slug);
    }
  }).immediate();
  return unlocked;
}

export interface NearAchievement {
  readonly name: string;
  readonly remaining: number;
}

/**
 * Succès visibles, actifs et pas encore débloqués dont la règle sait mesurer l'avancement,
 * triés du plus proche au plus lointain. Sert à Maxwell (« succès en approche »).
 * Les succès cachés ne sont jamais annoncés.
 */
export function nearAchievements(db: Db, userId: number, event: GameEvent, locale: 'fr' | 'en', maxRemaining: number): NearAchievement[] {
  const stats = (db.prepare('SELECT points, level, best_streak FROM user_stats WHERE user_id = ?').get(userId) as
    | { points: number; level: number; best_streak: number }
    | undefined) ?? { points: 0, level: 1, best_streak: 0 };
  const rows = db
    .prepare(
      `SELECT * FROM achievements a WHERE a.enabled = 1 AND a.hidden = 0 AND NOT EXISTS
         (SELECT 1 FROM user_achievements ua WHERE ua.user_id = ? AND ua.achievement_id = a.id)
       ORDER BY a.id`,
    )
    .all(userId) as AchievementRow[];
  const near: NearAchievement[] = [];
  for (const row of rows) {
    const parsed = parseStored(row);
    if (parsed === null || parsed.rule.progress === undefined || !parsed.rule.events.includes(event.type)) continue;
    const progress = parsed.rule.progress({
      db,
      userId,
      event,
      params: parsed.params,
      stats: { points: stats.points, level: stats.level, bestStreak: stats.best_streak },
      counter: (key) => getCounter(db, userId, key),
    });
    if (progress === null) continue;
    const remaining = progress.target - progress.current;
    if (remaining >= 1 && remaining <= maxRemaining) near.push({ name: locale === 'en' ? row.name_en : row.name_fr, remaining });
  }
  return near.sort((a, b) => a.remaining - b.remaining);
}

/** Noms des succès, dans la langue demandée, pour un affichage après déblocage. */
export function achievementNames(db: Db, slugs: readonly string[], locale: 'fr' | 'en'): string[] {
  const find = db.prepare('SELECT name_fr, name_en FROM achievements WHERE slug = ?');
  return slugs
    .map((slug) => find.get(slug) as { name_fr: string; name_en: string } | undefined)
    .filter((row) => row !== undefined)
    .map((row) => (locale === 'en' ? row.name_en : row.name_fr));
}

// ---------------------------------------------------------------------------
// Affichage pour un joueur
// ---------------------------------------------------------------------------

export interface PlayerAchievement {
  readonly name: string;
  readonly description: string;
  readonly unlockedAt: number | null;
}

/** Succès actifs vus par un joueur. Un succès caché reste masqué tant qu'il n'est pas débloqué. */
export function listForPlayer(db: Db, userId: number, locale: 'fr' | 'en'): PlayerAchievement[] {
  const rows = db
    .prepare(
      `SELECT a.*, ua.unlocked_at FROM achievements a
       LEFT JOIN user_achievements ua ON ua.achievement_id = a.id AND ua.user_id = ?
       WHERE a.enabled = 1 OR ua.unlocked_at IS NOT NULL
       ORDER BY ua.unlocked_at IS NULL, ua.unlocked_at DESC, a.id`,
    )
    .all(userId) as Array<AchievementRow & { unlocked_at: number | null }>;
  return rows.map((row) => {
    const masked = row.hidden === 1 && row.unlocked_at === null;
    return {
      name: masked ? '???' : locale === 'en' ? row.name_en : row.name_fr,
      description: masked
        ? locale === 'en'
          ? 'Hidden achievement'
          : 'Succès caché'
        : locale === 'en'
          ? row.description_en
          : row.description_fr,
      unlockedAt: row.unlocked_at,
    };
  });
}

// ---------------------------------------------------------------------------
// Gestion (console admin), import et export
// ---------------------------------------------------------------------------

export interface AchievementInput {
  readonly slug: string;
  readonly name: { fr: string; en: string };
  readonly description: { fr: string; en: string };
  readonly rule: string;
  readonly params: Record<string, number>;
  readonly hidden: boolean;
  readonly enabled: boolean;
}

export interface StoredAchievement extends AchievementInput {
  readonly id: number;
  /** Faux si la règle n'existe plus ou si les paramètres en base sont invalides. */
  readonly valid: boolean;
  readonly unlockedBy: number;
}

export function listAchievements(db: Db): StoredAchievement[] {
  const rows = db
    .prepare(
      `SELECT a.*, (SELECT COUNT(*) FROM user_achievements ua WHERE ua.achievement_id = a.id) AS unlocked_by
       FROM achievements a ORDER BY a.id`,
    )
    .all() as Array<AchievementRow & { unlocked_by: number }>;
  return rows.map((row) => {
    const parsed = parseStored(row);
    return {
      id: row.id,
      slug: row.slug,
      name: { fr: row.name_fr, en: row.name_en },
      description: { fr: row.description_fr, en: row.description_en },
      rule: row.rule_type,
      params: parsed?.params ?? {},
      hidden: row.hidden === 1,
      enabled: row.enabled === 1,
      valid: parsed !== null,
      unlockedBy: row.unlocked_by,
    };
  });
}

const SLUG = /^[a-z0-9][a-z0-9_-]{0,39}$/;

function cleanText(value: unknown, label: string, max: number, errors: string[]): string {
  const text = typeof value === 'string' ? value.trim() : '';
  // eslint-disable-next-line no-control-regex
  if (text === '' || text.length > max || /[\u0000-\u001f\u007f]/.test(text)) {
    errors.push(`${label} : texte de 1 à ${max} caractères attendu`);
  }
  return text;
}

/** Valide un succès venu d'un formulaire ou d'un fichier. */
export function validateAchievement(raw: unknown, path: string, errors: string[]): AchievementInput | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    errors.push(`${path} : succès invalide`);
    return null;
  }
  const before = errors.length;
  const input = raw as Record<string, unknown>;
  const allowed = ['slug', 'name', 'description', 'rule', 'params', 'hidden', 'enabled'];
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) errors.push(`${path} : champ inconnu « ${key.slice(0, 40)} »`);
  }
  const slug = typeof input['slug'] === 'string' && SLUG.test(input['slug']) ? input['slug'] : null;
  if (slug === null) errors.push(`${path}.slug : identifiant invalide (minuscules, chiffres, _ -, 40 caractères maximum)`);

  const bilingual = (value: unknown, label: string, max: number): { fr: string; en: string } => {
    if (typeof value === 'string') {
      const text = cleanText(value, label, max, errors);
      return { fr: text, en: text };
    }
    const object = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
    const fr = cleanText(object['fr'], `${label}.fr`, max, errors);
    const en = object['en'] === undefined || object['en'] === '' ? fr : cleanText(object['en'], `${label}.en`, max, errors);
    return { fr, en };
  };
  const name = bilingual(input['name'], `${path}.name`, 80);
  const description = bilingual(input['description'], `${path}.description`, 300);

  const rule = typeof input['rule'] === 'string' ? RULES.get(input['rule']) : undefined;
  let params: Record<string, number> = {};
  if (rule === undefined) {
    errors.push(`${path}.rule : règle inconnue (règles disponibles : ${[...RULES.keys()].join(', ')})`);
  } else {
    const checked = validateParams(rule, input['params'] ?? {});
    if (checked.ok) params = checked.params;
    else errors.push(...checked.errors.map((error) => `${path} : ${error}`));
  }
  for (const flag of ['hidden', 'enabled']) {
    if (input[flag] !== undefined && typeof input[flag] !== 'boolean') errors.push(`${path}.${flag} : true ou false attendu`);
  }
  if (errors.length > before || slug === null || rule === undefined) return null;
  return {
    slug,
    name,
    description,
    rule: rule.name,
    params,
    hidden: input['hidden'] === true,
    enabled: input['enabled'] !== false,
  };
}

function write(db: Db, input: AchievementInput, id: number | null): void {
  const values = [
    input.name.fr,
    input.name.en,
    input.description.fr,
    input.description.en,
    input.rule,
    JSON.stringify(input.params),
    input.hidden ? 1 : 0,
    input.enabled ? 1 : 0,
  ];
  if (id === null) {
    db.prepare(
      `INSERT INTO achievements (slug, name_fr, name_en, description_fr, description_en, rule_type,
                                 rule_params, hidden, enabled) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(input.slug, ...values);
  } else {
    db.prepare(
      `UPDATE achievements SET name_fr = ?, name_en = ?, description_fr = ?, description_en = ?,
                               rule_type = ?, rule_params = ?, hidden = ?, enabled = ? WHERE id = ?`,
    ).run(...values, id);
  }
}

export type SaveResult = { readonly ok: true } | { readonly ok: false; readonly errors: string[] };

/** Crée (id null) ou modifie un succès. L'identifiant court ne change pas après création. */
export function saveAchievement(db: Db, raw: unknown, id: number | null): SaveResult {
  const errors: string[] = [];
  const input = validateAchievement(raw, 'succès', errors);
  if (input === null) return { ok: false, errors };
  const existing = db.prepare('SELECT id FROM achievements WHERE slug = ?').get(input.slug) as { id: number } | undefined;
  if (id === null && existing !== undefined) return { ok: false, errors: ['identifiant déjà utilisé'] };
  write(db, input, id);
  return { ok: true };
}

export function deleteAchievement(db: Db, id: number): boolean {
  return db.prepare('DELETE FROM achievements WHERE id = ?').run(id).changes === 1;
}

export interface AchievementImportReport {
  readonly ok: boolean;
  readonly errors: string[];
  readonly created: number;
  readonly updated: number;
}

/** Importe une liste de succès. Tout ou rien. Un succès déjà présent (même identifiant) est mis à jour. */
export function importAchievements(db: Db, list: unknown): AchievementImportReport {
  const errors: string[] = [];
  const inputs: AchievementInput[] = [];
  if (!Array.isArray(list) || list.length === 0 || list.length > 500) {
    return { ok: false, errors: ['achievements : liste de 1 à 500 succès attendue'], created: 0, updated: 0 };
  }
  list.forEach((raw, index) => {
    const input = validateAchievement(raw, `achievements[${index + 1}]`, errors);
    if (input !== null) inputs.push(input);
  });
  if (new Set(inputs.map((input) => input.slug)).size !== inputs.length) errors.push('achievements : identifiant en double');
  if (errors.length > 0) return { ok: false, errors: errors.slice(0, 50), created: 0, updated: 0 };

  let created = 0;
  let updated = 0;
  db.transaction(() => {
    const find = db.prepare('SELECT id FROM achievements WHERE slug = ?');
    for (const input of inputs) {
      const existing = find.get(input.slug) as { id: number } | undefined;
      write(db, input, existing?.id ?? null);
      if (existing === undefined) created += 1;
      else updated += 1;
    }
  }).immediate();
  return { ok: true, errors: [], created, updated };
}

/** Document au format d'import. */
export function exportAchievements(db: Db): { achievements: Array<Record<string, unknown>> } {
  return {
    achievements: listAchievements(db).map((item) => ({
      slug: item.slug,
      name: item.name.fr === item.name.en ? item.name.fr : item.name,
      description: item.description.fr === item.description.en ? item.description.fr : item.description,
      rule: item.rule,
      ...(Object.keys(item.params).length > 0 ? { params: item.params } : {}),
      ...(item.hidden ? { hidden: true } : {}),
      ...(item.enabled ? {} : { enabled: false }),
    })),
  };
}
