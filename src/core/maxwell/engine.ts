// Maxwell : choix de la réaction (priorités, anti-répétition), textes à trous, gestion des
// réactions dans la console (validation, import et export).
//
// Aucune exécution : un texte de réaction est du texte brut, dans lequel seuls les trous
// déclarés par la règle ({cmd}, {suggestion}…) sont remplacés par des valeurs tronquées.

import type { Db } from '../db.js';
import { MAXWELL_RULES } from './registry.js';
import type { Bubble, Locale, MaxwellEvent, MaxwellRule, MaxwellState, Mode, Params, ParamValue, PublicState } from './types.js';

export const TEXT_MAX = 2000;
export const VALUE_MAX = 40;
const SLUG = /^[a-z0-9][a-z0-9_-]{0,39}$/;

// ---------------------------------------------------------------------------
// Textes à trous
// ---------------------------------------------------------------------------

/** Valeur insérée dans un texte : du texte sur une ligne, 40 caractères au plus. */
export function cleanValue(value: string | number): string {
  // eslint-disable-next-line no-control-regex
  return String(value).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, VALUE_MAX);
}

/**
 * Remplace dans le texte les trous {nom} déclarés par la règle et fournis par elle.
 * Rien d'autre n'est interprété : un trou inconnu reste tel quel.
 */
export function fill(template: string, vars: Readonly<Record<string, string | number>>, allowed: readonly string[]): string {
  return template.replace(/\{([a-z_]{1,20})\}/g, (match, name: string) =>
    allowed.includes(name) && Object.hasOwn(vars, name) ? cleanValue(vars[name] as string | number) : match,
  );
}

/** Balise HTML, commentaire ou entité : refusés dans les textes (affichés comme du texte, mais jamais voulus). */
export const HTML_PATTERN = /<\s*\/?\s*[a-zA-Z][^<>]*>|<!--|<!\[|&#?[a-zA-Z0-9]+;/;

// ---------------------------------------------------------------------------
// État public
// ---------------------------------------------------------------------------

/** Clés de l'état public : une règle ne reçoit rien d'autre. */
export const PUBLIC_KEYS = [
  'mode',
  'adviceLeft',
  'penaltyPercent',
  'checksDone',
  'checksTotal',
  'newlyChecked',
  'solved',
  'linesWithoutProgress',
  'idleThreshold',
  'sameErrorStreak',
  'pointlessSudo',
  'exits',
  'nearAchievements',
] as const satisfies ReadonlyArray<keyof PublicState>;

/** Construit l'état public, figé, avec exactement les clés prévues (les autres sont ignorées). */
export function publicState(input: Partial<PublicState> & Pick<PublicState, 'mode'>): PublicState {
  const base: PublicState = {
    mode: input.mode,
    adviceLeft: 0,
    penaltyPercent: 0,
    checksDone: 0,
    checksTotal: 0,
    newlyChecked: 0,
    solved: false,
    linesWithoutProgress: 0,
    idleThreshold: 8,
    sameErrorStreak: 0,
    pointlessSudo: 0,
    exits: 0,
    nearAchievements: [],
  };
  const out: Record<string, unknown> = {};
  for (const key of PUBLIC_KEYS) out[key] = input[key] ?? base[key];
  out['nearAchievements'] = Object.freeze((input.nearAchievements ?? []).slice(0, 10).map((item) => Object.freeze({ ...item })));
  return Object.freeze(out) as unknown as PublicState;
}

// ---------------------------------------------------------------------------
// Paramètres d'une règle
// ---------------------------------------------------------------------------

export type ParamsResult = { readonly ok: true; readonly params: Record<string, ParamValue> } | { readonly ok: false; readonly errors: string[] };

/** Vérifie des paramètres : clés attendues seulement, entiers bornés, valeurs prises dans la liste de la règle. */
export function validateParams(rule: MaxwellRule, raw: unknown): ParamsResult {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, errors: ['paramètres : liste clé/valeur attendue'] };
  const given = raw as Record<string, unknown>;
  const errors: string[] = [];
  const params: Record<string, ParamValue> = {};
  for (const key of Object.keys(given)) {
    if (!Object.hasOwn(rule.params, key)) errors.push(`paramètre inconnu « ${key.slice(0, 40)} » pour la règle ${rule.name}`);
  }
  for (const [key, spec] of Object.entries(rule.params)) {
    const value = given[key];
    if (spec.type === 'int') {
      if (value === undefined && spec.default !== undefined) params[key] = spec.default;
      else if (typeof value !== 'number' || !Number.isInteger(value) || value < spec.min || value > spec.max) {
        errors.push(`paramètre « ${key} » (${spec.label}) : nombre entier entre ${spec.min} et ${spec.max} attendu`);
      } else params[key] = value;
    } else if (spec.type === 'choice') {
      if (typeof value !== 'string' || !spec.values.includes(value)) errors.push(`paramètre « ${key} » (${spec.label}) : une valeur parmi ${spec.values.join(', ')}`);
      else params[key] = value;
    } else {
      const list = Array.isArray(value) ? value : typeof value === 'string' ? [value] : null;
      if (
        list === null ||
        list.length === 0 ||
        list.length > spec.values.length ||
        !list.every((item) => typeof item === 'string' && spec.values.includes(item)) ||
        new Set(list).size !== list.length
      ) {
        errors.push(`paramètre « ${key} » (${spec.label}) : une ou plusieurs valeurs parmi ${spec.values.join(', ')}`);
      } else params[key] = Object.freeze([...(list as string[])]);
    }
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, params };
}

/** Lit des paramètres saisis sous la forme « kind=natural, count=3, kinds=mkfs+dd ». Null si la forme est invalide. */
export function parseParamsText(text: string): Record<string, ParamValue> | null {
  const params = Object.create(null) as Record<string, ParamValue>;
  for (const item of text.split(/[\s,;]+/).filter((part) => part !== '')) {
    const match = /^([a-z][a-z_]{0,39})=([a-z0-9_+-]{1,200})$/.exec(item);
    if (!match) return null;
    const value = match[2] as string;
    params[match[1] as string] = /^[0-9]{1,9}$/.test(value) ? Number(value) : value.includes('+') ? value.split('+').filter((v) => v !== '') : value;
  }
  return params;
}

export function formatParams(params: Readonly<Record<string, ParamValue>>): string {
  return Object.entries(params)
    .map(([key, value]) => `${key}=${Array.isArray(value) ? value.join('+') : String(value)}`)
    .join(', ');
}

// ---------------------------------------------------------------------------
// Réactions en base
// ---------------------------------------------------------------------------

interface ReactionRow {
  id: number;
  slug: string;
  rule_type: string;
  rule_params: string;
  text_fr: string;
  text_en: string;
  priority: number;
  enabled: number;
}

function parseStored(row: ReactionRow): { rule: MaxwellRule; params: Params } | null {
  const rule = MAXWELL_RULES.get(row.rule_type);
  if (rule === undefined) return null;
  try {
    const checked = validateParams(rule, JSON.parse(row.rule_params));
    return checked.ok ? { rule, params: checked.params } : null;
  } catch {
    return null;
  }
}

export interface ReactOptions {
  readonly mode: Mode;
  readonly event: MaxwellEvent;
  readonly state: PublicState;
  /** Mémoire de la partie : anti-répétition (said), mise à jour si une réaction est choisie. */
  readonly memory: MaxwellState;
  readonly locale: Locale;
  /** Nombre maximal de fois où une même réaction est dite (par exercice ou par partie). */
  readonly repeatMax: number;
  /** Expert (aucun conseil) : seules les réactions humoristiques (hors cadre) restent. */
  readonly humourOnly: boolean;
}

/** Réaction choisie, avec la ligne qui l'a produite (pour le journal et les tests). */
export interface Reaction extends Bubble {
  readonly id: number;
  readonly slug: string;
  readonly rule: string;
}

/**
 * Choisit au plus une réaction pour l'événement : la plus prioritaire parmi celles qui
 * s'appliquent et n'ont pas déjà été dites trop souvent ; à priorité égale, la moins dite.
 * Une réaction mal configurée (règle inconnue, paramètres invalides) est ignorée.
 */
export function react(db: Db, options: ReactOptions): Reaction | null {
  const rows = db.prepare('SELECT * FROM maxwell_reactions WHERE enabled = 1 ORDER BY priority, id').all() as ReactionRow[];
  let chosen: { row: ReactionRow; rule: MaxwellRule; text: string; said: number } | null = null;
  for (const row of rows) {
    if (chosen !== null && row.priority > chosen.row.priority) break;
    const parsed = parseStored(row);
    if (parsed === null) continue;
    const { rule, params } = parsed;
    if (rule.mode !== 'any' && rule.mode !== options.mode) continue;
    if (!rule.events.includes(options.event.type)) continue;
    if (options.humourOnly && rule.tone !== 'humour') continue;
    const said = options.memory.said[String(row.id)] ?? 0;
    if (said >= options.repeatMax) continue;
    if (chosen !== null && said >= chosen.said) continue;
    const match = rule.check({ event: options.event, state: options.state, params, locale: options.locale });
    if (match === null) continue;
    const template = options.locale === 'en' ? row.text_en : row.text_fr;
    let text = fill(template, match.vars ?? {}, rule.vars);
    if (match.append !== undefined && match.append !== '') text = `${text} ${match.append.slice(0, TEXT_MAX)}`;
    chosen = { row, rule, text, said };
  }
  if (chosen === null) return null;
  options.memory.said[String(chosen.row.id)] = chosen.said + 1;
  return { kind: options.event.type === 'game_end' ? 'summary' : 'reaction', tone: chosen.rule.tone, text: chosen.text, id: chosen.row.id, slug: chosen.row.slug, rule: chosen.rule.name };
}

/** Bulles de la présentation (première visite), dans l'ordre des étapes. */
export function introBubbles(db: Db, locale: Locale): string[] {
  const rows = db.prepare("SELECT * FROM maxwell_reactions WHERE enabled = 1 AND rule_type = 'first_visit' ORDER BY id").all() as ReactionRow[];
  return rows
    .map((row) => ({ row, parsed: parseStored(row) }))
    .filter((item) => item.parsed !== null)
    .sort((a, b) => (a.parsed?.params['step'] as number) - (b.parsed?.params['step'] as number) || a.row.priority - b.row.priority)
    .slice(0, 3)
    .map((item) => (locale === 'en' ? item.row.text_en : item.row.text_fr));
}

// ---------------------------------------------------------------------------
// Gestion (console), import et export
// ---------------------------------------------------------------------------

export interface ReactionInput {
  readonly slug: string;
  readonly rule: string;
  readonly params: Record<string, ParamValue>;
  readonly text: { fr: string; en: string };
  readonly priority: number;
  readonly enabled: boolean;
}

export interface StoredReaction extends ReactionInput {
  readonly id: number;
  /** Faux si la règle n'existe plus ou si les paramètres en base sont invalides. */
  readonly valid: boolean;
}

export function listReactions(db: Db): StoredReaction[] {
  const rows = db.prepare('SELECT * FROM maxwell_reactions ORDER BY priority, rule_type, id').all() as ReactionRow[];
  return rows.map((row) => {
    const parsed = parseStored(row);
    let params: Record<string, ParamValue> = {};
    if (parsed !== null) params = { ...parsed.params };
    else {
      try {
        params = JSON.parse(row.rule_params) as Record<string, ParamValue>;
      } catch {
        params = {};
      }
    }
    return {
      id: row.id,
      slug: row.slug,
      rule: row.rule_type,
      params,
      text: { fr: row.text_fr, en: row.text_en },
      priority: row.priority,
      enabled: row.enabled === 1,
      valid: parsed !== null,
    };
  });
}

function readText(value: unknown, label: string, rule: MaxwellRule | undefined, errors: string[]): string {
  const text = typeof value === 'string' ? value.replace(/\r\n/g, '\n').trim() : '';
  // eslint-disable-next-line no-control-regex
  if (text === '' || text.length > TEXT_MAX || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(text)) {
    errors.push(`${label} : texte de 1 à ${TEXT_MAX} caractères attendu`);
  } else if (HTML_PATTERN.test(text)) {
    errors.push(`${label} : HTML refusé (texte brut seulement)`);
  } else if (rule !== undefined) {
    for (const [, name] of text.matchAll(/\{([a-z_]{1,20})\}/g)) {
      if (!rule.vars.includes(name as string)) {
        errors.push(`${label} : trou {${name}} inconnu pour la règle ${rule.name} (${rule.vars.length > 0 ? rule.vars.map((v) => `{${v}}`).join(', ') : 'aucun trou'})`);
        break;
      }
    }
  }
  return text;
}

/** Valide une réaction venue d'un formulaire ou d'un fichier. */
export function validateReaction(raw: unknown, path: string, errors: string[]): ReactionInput | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    errors.push(`${path} : réaction invalide`);
    return null;
  }
  const before = errors.length;
  const input = raw as Record<string, unknown>;
  for (const key of Object.keys(input)) {
    if (!['slug', 'rule', 'params', 'text', 'priority', 'enabled'].includes(key)) errors.push(`${path} : champ inconnu « ${key.slice(0, 40)} »`);
  }
  const slug = typeof input['slug'] === 'string' && SLUG.test(input['slug']) ? input['slug'] : null;
  if (slug === null) errors.push(`${path}.slug : identifiant invalide (minuscules, chiffres, _ -, 40 caractères maximum)`);
  const rule = typeof input['rule'] === 'string' ? MAXWELL_RULES.get(input['rule']) : undefined;
  let params: Record<string, ParamValue> = {};
  if (rule === undefined) errors.push(`${path}.rule : règle inconnue (règles disponibles : ${[...MAXWELL_RULES.keys()].join(', ')})`);
  else {
    const checked = validateParams(rule, input['params'] ?? {});
    if (checked.ok) params = checked.params;
    else errors.push(...checked.errors.map((error) => `${path} : ${error}`));
  }
  const rawText = input['text'];
  let text = { fr: '', en: '' };
  if (typeof rawText === 'string') {
    const value = readText(rawText, `${path}.text`, rule, errors);
    text = { fr: value, en: value };
  } else if (typeof rawText === 'object' && rawText !== null && !Array.isArray(rawText)) {
    const object = rawText as Record<string, unknown>;
    for (const key of Object.keys(object)) if (key !== 'fr' && key !== 'en') errors.push(`${path}.text : champ inconnu « ${key.slice(0, 40)} »`);
    const fr = readText(object['fr'], `${path}.text.fr`, rule, errors);
    const en = object['en'] === undefined || object['en'] === '' ? fr : readText(object['en'], `${path}.text.en`, rule, errors);
    text = { fr, en };
  } else errors.push(`${path}.text : texte ou { fr, en } attendu`);
  let priority = rule?.priority ?? 50;
  if (input['priority'] !== undefined) {
    const value = input['priority'];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 99) errors.push(`${path}.priority : nombre entier entre 1 et 99 attendu`);
    else priority = value;
  }
  if (input['enabled'] !== undefined && typeof input['enabled'] !== 'boolean') errors.push(`${path}.enabled : true ou false attendu`);
  if (errors.length > before || slug === null || rule === undefined) return null;
  return { slug, rule: rule.name, params, text, priority, enabled: input['enabled'] !== false };
}

function write(db: Db, input: ReactionInput, id: number | null): void {
  const values = [input.rule, JSON.stringify(input.params), input.text.fr, input.text.en, input.priority, input.enabled ? 1 : 0];
  if (id === null) {
    db.prepare('INSERT INTO maxwell_reactions (slug, rule_type, rule_params, text_fr, text_en, priority, enabled) VALUES (?, ?, ?, ?, ?, ?, ?)').run(input.slug, ...values);
  } else {
    db.prepare('UPDATE maxwell_reactions SET rule_type = ?, rule_params = ?, text_fr = ?, text_en = ?, priority = ?, enabled = ? WHERE id = ?').run(...values, id);
  }
}

export type SaveResult = { readonly ok: true } | { readonly ok: false; readonly errors: string[] };

/** Crée (id null) ou modifie une réaction. L'identifiant court ne change pas après création. */
export function saveReaction(db: Db, raw: unknown, id: number | null): SaveResult {
  const errors: string[] = [];
  const input = validateReaction(raw, 'réaction', errors);
  if (input === null) return { ok: false, errors };
  const existing = db.prepare('SELECT id FROM maxwell_reactions WHERE slug = ?').get(input.slug) as { id: number } | undefined;
  if (id === null && existing !== undefined) return { ok: false, errors: ['identifiant déjà utilisé'] };
  write(db, input, id);
  return { ok: true };
}

export function deleteReaction(db: Db, id: number): boolean {
  return db.prepare('DELETE FROM maxwell_reactions WHERE id = ?').run(id).changes === 1;
}

export interface ReactionImportReport {
  readonly ok: boolean;
  readonly errors: string[];
  readonly created: number;
  readonly updated: number;
}

/** Importe une liste de réactions. Tout ou rien. Une réaction déjà présente (même identifiant) est mise à jour. */
export function importReactions(db: Db, list: unknown): ReactionImportReport {
  if (!Array.isArray(list) || list.length === 0 || list.length > 500) {
    return { ok: false, errors: ['reactions : liste de 1 à 500 réactions attendue'], created: 0, updated: 0 };
  }
  const errors: string[] = [];
  const inputs: ReactionInput[] = [];
  list.forEach((raw, index) => {
    const input = validateReaction(raw, `reactions[${index + 1}]`, errors);
    if (input !== null) inputs.push(input);
  });
  if (new Set(inputs.map((input) => input.slug)).size !== inputs.length) errors.push('reactions : identifiant en double');
  if (errors.length > 0) return { ok: false, errors: errors.slice(0, 50), created: 0, updated: 0 };
  let created = 0;
  let updated = 0;
  db.transaction(() => {
    const find = db.prepare('SELECT id FROM maxwell_reactions WHERE slug = ?');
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
export function exportReactions(db: Db): { reactions: Array<Record<string, unknown>> } {
  return {
    reactions: listReactions(db).map((item) => ({
      slug: item.slug,
      rule: item.rule,
      ...(Object.keys(item.params).length > 0 ? { params: item.params } : {}),
      priority: item.priority,
      text: item.text.fr === item.text.en ? item.text.fr : item.text,
      ...(item.enabled ? {} : { enabled: false }),
    })),
  };
}
