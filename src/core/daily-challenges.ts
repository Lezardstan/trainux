// Défis du jour : contrôle, import, export, enregistrement.
//
// Un défi est un exercice de script : un état de départ, des conditions, et un script de
// référence. Comme pour les exercices du Shell, un défi n'est enregistré qu'après un essai réel
// dans le simulateur : les conditions ne sont pas remplies au départ, le script de départ ne
// suffit pas, et le script de référence les remplit toutes.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCRIPT_COMMANDS } from '../shell/commands/script.js';
import { buildShell, evaluate, type Check, type Setup } from '../shell/exercise.js';
import { parseScript } from '../shell/script-parser.js';
import { SCRIPT_SHELL_LIMITS, type RunResult, type ShellLimits, type ShellLocale } from '../shell/shell.js';
import { DEFAULT_LIMITS, type FsLimits } from '../shell/vfs.js';
import { checkKeys, isObject, levelIdOf, readBilingual, readSlug, readText, type Bilingual, type Errors, type Source } from './content.js';
import { now, type Db } from './db.js';
import { checkToRaw, readBool, readList, same, setupToRaw, validateCheck, validateSetup } from './exercises.js';

export const DAILY_LIMITS = {
  challenges: 1000,
  title: 80,
  statement: 4000,
  hints: 5,
  checks: 20,
  script: 8000,
  args: 10,
  arg: 200,
  errorsShown: 50,
} as const;

/** Nom du fichier script dans le système simulé, et dans les messages d'erreur. */
export const SCRIPT_NAME = 'defi.sh';

export interface ChallengeInput {
  slug: string;
  level: string;
  title: Bilingual;
  statement: Bilingual;
  setup: Setup;
  checks: Check[];
  args: string[];
  hints: Bilingual[];
  starter: string;
  solution: string;
  enabled: boolean;
}

export interface StoredChallenge extends ChallengeInput {
  id: number;
  levelId: number;
  levelRank: number;
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/;

function readScript(value: unknown, at: string, errors: Errors, required: boolean): string | null {
  if (value === undefined && !required) return '';
  if (typeof value !== 'string' || (required && value.trim() === '') || value.length > DAILY_LIMITS.script || CONTROL.test(value.replace(/\t/g, ''))) {
    errors.push(`${at} : script attendu (${DAILY_LIMITS.script} caractères au plus)`);
    return null;
  }
  const text = value.replace(/\r\n/g, '\n');
  const parsed = parseScript(text);
  if (!parsed.ok) {
    errors.push(`${at} : ligne ${parsed.line} : ${parsed.kind === 'unsupported' ? `construction non gérée par le simulateur (${parsed.detail})` : parsed.detail}`);
    return null;
  }
  return text;
}

/** Contrôle la forme d'un défi. Ne lance pas l'essai dans le simulateur (voir checkChallenge). */
export function validateChallenge(raw: unknown, at: string, errors: Errors): ChallengeInput | null {
  if (!isObject(raw)) {
    errors.push(`${at} : défi invalide`);
    return null;
  }
  const before = errors.length;
  checkKeys(raw, ['slug', 'level', 'title', 'statement', 'setup', 'checks', 'args', 'hints', 'starter', 'solution', 'enabled'], at, errors);
  const slug = readSlug(raw['slug'], `${at}.slug`, errors);
  const level = readSlug(raw['level'], `${at}.level`, errors);
  const title = readBilingual(raw['title'], `${at}.title`, DAILY_LIMITS.title, errors);
  const statement = readBilingual(raw['statement'], `${at}.statement`, DAILY_LIMITS.statement, errors);
  const setup = validateSetup(raw['setup'], `${at}.setup`, errors);

  const checks: Check[] = [];
  const checkList = raw['checks'];
  if (!Array.isArray(checkList) || checkList.length === 0 || checkList.length > DAILY_LIMITS.checks) {
    errors.push(`${at}.checks : 1 à ${DAILY_LIMITS.checks} conditions attendues`);
  } else {
    checkList.forEach((item, index) => {
      const check = validateCheck(item, `${at}.checks[${index + 1}]`, errors);
      if (check !== null) checks.push(check);
    });
  }

  const args: string[] = [];
  (readList(raw['args'], `${at}.args`, DAILY_LIMITS.args, errors) ?? []).forEach((item, index) => {
    const value = typeof item === 'number' ? String(item) : item;
    const arg = readText(value, `${at}.args[${index + 1}]`, DAILY_LIMITS.arg, errors);
    if (arg !== null) args.push(arg);
  });

  const hints: Bilingual[] = [];
  (readList(raw['hints'], `${at}.hints`, DAILY_LIMITS.hints, errors) ?? []).forEach((item, index) => {
    const hint = readBilingual(item, `${at}.hints[${index + 1}]`, 500, errors);
    if (hint !== null) hints.push(hint);
  });

  const starter = readScript(raw['starter'], `${at}.starter`, errors, false);
  const solution = readScript(raw['solution'], `${at}.solution`, errors, true);
  const enabled = raw['enabled'] === undefined ? true : readBool(raw['enabled'], `${at}.enabled`, errors);

  if (errors.length > before || slug === null || level === null || title === null || statement === null || setup === null || starter === null || solution === null || enabled === null) {
    return null;
  }
  return { slug, level, title, statement, setup, checks, args, hints, starter, solution, enabled };
}

export interface ScriptRun {
  /** Résultat de chaque condition après l'exécution. */
  readonly passed: boolean[];
  readonly result: RunResult;
}

/**
 * Exécute un script dans un système neuf (état de départ du défi) et contrôle les conditions.
 * Lève une erreur si l'état de départ ne peut pas être construit.
 */
export function runChallengeScript(
  challenge: Pick<ChallengeInput, 'setup' | 'checks' | 'args'>,
  script: string,
  locale: ShellLocale,
  limits: ShellLimits = SCRIPT_SHELL_LIMITS,
  fsLimits: FsLimits = DEFAULT_LIMITS,
): ScriptRun {
  const shell = buildShell(challenge.setup, SCRIPT_COMMANDS, locale, limits, fsLimits, { scripting: true });
  const result = shell.runScript(script.replace(/\r\n/g, '\n'), challenge.args, SCRIPT_NAME);
  return { passed: evaluate(shell, challenge.checks, result), result };
}

/** Essai dans le simulateur : conditions non remplies au départ, ni par le script de départ ; remplies par la solution. */
export function verifyChallenge(challenge: ChallengeInput): string[] {
  const problems: string[] = [];
  let initial: boolean[];
  try {
    const shell = buildShell(challenge.setup, SCRIPT_COMMANDS, 'fr', SCRIPT_SHELL_LIMITS, DEFAULT_LIMITS, { scripting: true });
    initial = evaluate(shell, challenge.checks, null);
  } catch (error) {
    return [`setup : état de départ impossible (${(error as Error).message})`];
  }
  if (initial.every((passed) => passed)) problems.push('checks : les conditions sont déjà remplies au départ');
  if (challenge.starter.trim() !== '') {
    const start = runChallengeScript(challenge, challenge.starter, 'fr');
    if (start.passed.every((passed) => passed)) problems.push('starter : le script de départ remplit déjà toutes les conditions');
  }
  const run = runChallengeScript(challenge, challenge.solution, 'fr');
  const limits = run.result.unsupported.filter((tag) => !tag.startsWith('danger:'));
  if (limits.length > 0) problems.push(`solution : utilise un élément non géré par le simulateur (${limits.join(', ')})`);
  run.passed.forEach((passed, index) => {
    if (!passed) problems.push(`checks[${index + 1}] : condition non remplie après la solution`);
  });
  return problems;
}

/** Forme et essai dans le simulateur. Les erreurs sont ajoutées à la liste. */
export function checkChallenge(raw: unknown, at: string, errors: Errors): ChallengeInput | null {
  const challenge = validateChallenge(raw, at, errors);
  if (challenge === null) return null;
  const problems = verifyChallenge(challenge);
  if (problems.length > 0) {
    errors.push(...problems.map((problem) => `${at}.${problem}`));
    return null;
  }
  return challenge;
}

export function challengeToRaw(challenge: ChallengeInput): Record<string, unknown> {
  return {
    slug: challenge.slug,
    level: challenge.level,
    title: same(challenge.title),
    statement: same(challenge.statement),
    ...(Object.keys(setupToRaw(challenge.setup)).length > 0 ? { setup: setupToRaw(challenge.setup) } : {}),
    checks: challenge.checks.map(checkToRaw),
    ...(challenge.args.length > 0 ? { args: challenge.args } : {}),
    ...(challenge.hints.length > 0 ? { hints: challenge.hints.map(same) } : {}),
    ...(challenge.starter !== '' ? { starter: challenge.starter } : {}),
    solution: challenge.solution,
    ...(challenge.enabled ? {} : { enabled: false }),
  };
}

// --- Base de données ---------------------------------------------------------------------------------

interface Row {
  id: number;
  slug: string;
  level_id: number;
  level: string;
  rank: number;
  title_fr: string;
  title_en: string;
  statement_fr: string;
  statement_en: string;
  setup: string;
  checks: string;
  args: string;
  hints: string;
  starter: string;
  solution: string;
  enabled: number;
}

const SELECT = `SELECT d.id, d.slug, d.level_id, l.slug AS level, l.rank, d.title_fr, d.title_en, d.statement_fr, d.statement_en,
  d.setup, d.checks, d.args, d.hints, d.starter, d.solution, d.enabled
  FROM daily_challenges d JOIN levels l ON l.id = d.level_id`;

/** Relit un défi en repassant par le contrôle de forme (contenu modifié à la main : refusé). */
function fromRow(row: Row): StoredChallenge | null {
  let raw: Record<string, unknown>;
  try {
    raw = {
      slug: row.slug,
      level: row.level,
      title: { fr: row.title_fr, en: row.title_en },
      statement: { fr: row.statement_fr, en: row.statement_en },
      setup: JSON.parse(row.setup) as unknown,
      checks: JSON.parse(row.checks) as unknown,
      args: JSON.parse(row.args) as unknown,
      hints: JSON.parse(row.hints) as unknown,
      starter: row.starter,
      solution: row.solution,
      enabled: row.enabled === 1,
    };
  } catch {
    return null;
  }
  const challenge = validateChallenge(raw, 'défi', []);
  return challenge === null ? null : { id: row.id, levelId: row.level_id, levelRank: row.rank, ...challenge };
}

export function getChallenge(db: Db, id: number): StoredChallenge | null {
  const row = db.prepare(`${SELECT} WHERE d.id = ?`).get(id) as Row | undefined;
  return row === undefined ? null : fromRow(row);
}

/** Défis actifs d'un niveau, par identifiant croissant (ordre du tirage à tour de rôle). */
export function enabledChallengeIds(db: Db, levelId: number): number[] {
  return (db.prepare('SELECT id FROM daily_challenges WHERE enabled = 1 AND level_id = ? ORDER BY id').all(levelId) as Array<{ id: number }>).map((row) => row.id);
}

function store(db: Db, challenge: ChallengeInput, source: Source, id: number | null, at: string, errors: Errors): 'created' | 'updated' | null {
  const levelId = levelIdOf(db, challenge.level);
  if (levelId === null) {
    errors.push(`${at}.level : niveau « ${challenge.level} » inconnu`);
    return null;
  }
  const values = {
    slug: challenge.slug,
    level_id: levelId,
    title_fr: challenge.title.fr,
    title_en: challenge.title.en,
    statement_fr: challenge.statement.fr,
    statement_en: challenge.statement.en,
    // Même forme que l'import (droits en octal…) : relue par le même contrôle.
    setup: JSON.stringify(setupToRaw(challenge.setup)),
    checks: JSON.stringify(challenge.checks.map(checkToRaw)),
    args: JSON.stringify(challenge.args),
    hints: JSON.stringify(challenge.hints),
    starter: challenge.starter,
    solution: challenge.solution,
    enabled: challenge.enabled ? 1 : 0,
    source,
    now: now(),
  };
  const existing = (id !== null
    ? db.prepare('SELECT id FROM daily_challenges WHERE id = ?').get(id)
    : db.prepare('SELECT id FROM daily_challenges WHERE slug = ?').get(challenge.slug)) as { id: number } | undefined;
  if (existing !== undefined) {
    const clash = db.prepare('SELECT id FROM daily_challenges WHERE slug = ? AND id <> ?').get(challenge.slug, existing.id);
    if (clash !== undefined) {
      errors.push(`${at}.slug : identifiant déjà utilisé par un autre défi`);
      return null;
    }
    db.prepare(
      `UPDATE daily_challenges SET slug = @slug, level_id = @level_id, title_fr = @title_fr, title_en = @title_en,
         statement_fr = @statement_fr, statement_en = @statement_en, setup = @setup, checks = @checks, args = @args,
         hints = @hints, starter = @starter, solution = @solution, enabled = @enabled, updated_at = @now WHERE id = @id`,
    ).run({ ...values, id: existing.id });
    return 'updated';
  }
  if (id !== null) {
    errors.push(`${at} : défi introuvable`);
    return null;
  }
  const count = (db.prepare('SELECT COUNT(*) AS n FROM daily_challenges').get() as { n: number }).n;
  if (count >= DAILY_LIMITS.challenges) {
    errors.push(`${at} : ${DAILY_LIMITS.challenges} défis au plus`);
    return null;
  }
  db.prepare(
    `INSERT INTO daily_challenges (slug, level_id, title_fr, title_en, statement_fr, statement_en, setup, checks, args, hints, starter, solution, enabled, source, created_at, updated_at)
     VALUES (@slug, @level_id, @title_fr, @title_en, @statement_fr, @statement_en, @setup, @checks, @args, @hints, @starter, @solution, @enabled, @source, @now, @now)`,
  ).run(values);
  return 'created';
}

export interface ChallengeReport {
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly errors: string[];
  readonly errorCount: number;
  readonly created: number;
  readonly updated: number;
}

class Rollback extends Error {}

/** Vrai si le document brut est un fichier de défis (clé « challenges »). */
export function isChallengeDocument(raw: unknown): boolean {
  return isObject(raw) && raw['challenges'] !== undefined;
}

/** Importe des documents de défis (tout ou rien). Un défi de même identifiant est mis à jour. */
export function importChallenges(db: Db, rawDocuments: readonly unknown[], options: { source: Source; dryRun: boolean }): ChallengeReport {
  const errors: Errors = [];
  const items: Array<{ challenge: ChallengeInput; at: string }> = [];
  const seen = new Set<string>();
  let total = 0;
  rawDocuments.forEach((raw, docIndex) => {
    const doc = rawDocuments.length === 1 ? 'document' : `document ${docIndex + 1}`;
    if (!isObject(raw) || !Array.isArray(raw['challenges'])) {
      errors.push(`${doc}.challenges : liste de défis attendue`);
      return;
    }
    checkKeys(raw, ['challenges'], doc, errors);
    total += raw['challenges'].length;
    if (total > DAILY_LIMITS.challenges) {
      errors.push(`${doc}.challenges : ${DAILY_LIMITS.challenges} défis au plus par fichier`);
      return;
    }
    raw['challenges'].forEach((item, index) => {
      const at = `${doc}.challenges[${index + 1}]`;
      const challenge = checkChallenge(item, at, errors);
      if (challenge === null) return;
      if (seen.has(challenge.slug)) errors.push(`${at}.slug : identifiant « ${challenge.slug} » présent deux fois dans le fichier`);
      seen.add(challenge.slug);
      items.push({ challenge, at });
    });
  });
  const counts = { created: 0, updated: 0 };
  const report = (ok: boolean): ChallengeReport => ({ ok, dryRun: options.dryRun, errors: errors.slice(0, DAILY_LIMITS.errorsShown), errorCount: errors.length, ...counts });
  if (errors.length > 0) return report(false);
  try {
    db.transaction(() => {
      for (const { challenge, at } of items) {
        const result = store(db, challenge, options.source, null, at, errors);
        if (result !== null) counts[result] += 1;
      }
      if (errors.length > 0 || options.dryRun) throw new Rollback();
    })();
  } catch (err) {
    if (!(err instanceof Rollback)) throw err;
  }
  if (errors.length > 0) {
    counts.created = 0;
    counts.updated = 0;
  }
  return report(errors.length === 0);
}

/** Défis au format d'import. */
export function exportChallenges(db: Db): Array<Record<string, unknown>> {
  const rows = db.prepare(`${SELECT} ORDER BY l.rank, d.slug`).all() as Row[];
  const challenges = rows.map(fromRow).filter((c): c is StoredChallenge => c !== null);
  return challenges.length === 0 ? [] : [{ challenges: challenges.map(({ id: _id, levelId: _l, levelRank: _r, ...c }) => challengeToRaw(c)) }];
}

export type SaveChallengeResult = { readonly ok: true; readonly id: number } | { readonly ok: false; readonly errors: string[] };

/** Crée ou modifie un défi depuis la console (mêmes contrôles que l'import). */
export function saveChallenge(db: Db, raw: unknown, id: number | null): SaveChallengeResult {
  const errors: Errors = [];
  const challenge = checkChallenge(raw, 'défi', errors);
  if (challenge !== null && id === null && db.prepare('SELECT 1 FROM daily_challenges WHERE slug = ?').get(challenge.slug) !== undefined) {
    errors.push('défi.slug : identifiant déjà utilisé par un autre défi');
  } else if (challenge !== null) {
    store(db, challenge, 'admin', id, 'défi', errors);
  }
  if (errors.length > 0 || challenge === null) return { ok: false, errors: errors.slice(0, DAILY_LIMITS.errorsShown) };
  const row = db.prepare('SELECT id FROM daily_challenges WHERE slug = ?').get(challenge.slug) as { id: number };
  return { ok: true, id: row.id };
}

export function deleteChallenge(db: Db, id: number): boolean {
  return db.prepare('DELETE FROM daily_challenges WHERE id = ?').run(id).changes > 0;
}

export function setChallengeEnabled(db: Db, id: number, enabled: boolean): boolean {
  return db.prepare('UPDATE daily_challenges SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id).changes > 0;
}

export interface ChallengeListItem {
  id: number;
  slug: string;
  title: string;
  level: string;
  rank: number;
  checks: number;
  enabled: boolean;
}

export function listChallenges(db: Db): ChallengeListItem[] {
  const rows = db
    .prepare(
      `SELECT d.id, d.slug, d.title_fr AS title, l.name_fr AS level, l.rank, json_array_length(d.checks) AS checks, d.enabled
       FROM daily_challenges d JOIN levels l ON l.id = d.level_id ORDER BY l.rank, d.slug LIMIT ${DAILY_LIMITS.challenges}`,
    )
    .all() as Array<Omit<ChallengeListItem, 'enabled'> & { enabled: number }>;
  return rows.map((row) => ({ ...row, enabled: row.enabled === 1 }));
}

// --- Défis livrés avec le site (data/defis/) -----------------------------------------------------------

const LOT_FILE = /^[a-z0-9][a-z0-9_-]{0,40}\.yaml$/;

export function challengeLotsDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../data/defis');
}

/**
 * Chaque fichier de data/defis/ est importé une seule fois (drapeau « daily_seeded:<nom> »).
 * Ensuite, l'admin est libre de modifier ou supprimer ces défis : ils ne reviennent pas.
 */
export function seedChallengeLots(db: Db, parse: (text: string) => unknown[], dir: string = challengeLotsDir()): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((name) => LOT_FILE.test(name)).sort();
  } catch {
    return [];
  }
  const messages: string[] = [];
  for (const name of names) {
    const flag = `daily_seeded:${name}`;
    if (db.prepare('SELECT 1 FROM settings WHERE key = ?').get(flag) !== undefined) continue;
    const file = path.join(dir, name);
    if (!fs.lstatSync(file).isFile()) continue;
    let report: ChallengeReport;
    try {
      report = importChallenges(db, parse(fs.readFileSync(file, 'utf8')), { source: 'seed', dryRun: false });
    } catch (err) {
      messages.push(`défis ${name} illisibles : ${(err as Error).message}`);
      continue;
    }
    if (!report.ok) {
      messages.push(`défis ${name} refusés (${report.errorCount} erreur(s)) : ${report.errors[0] ?? ''}`);
      continue;
    }
    db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run(flag, '1', Date.now());
    messages.push(`défis ${name} : ${report.created} créé(s), ${report.updated} mis à jour`);
  }
  return messages;
}
