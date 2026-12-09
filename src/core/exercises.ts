// Exercices du Test live : contrôle, import, export, enregistrement.
//
// Le format d'un fichier d'exercices est le même que celui de l'export (voir data/exercices.yaml).
// Un exercice n'est enregistré que s'il passe deux contrôles : sa forme (champs, bornes), puis
// un essai réel dans le simulateur (les conditions ne sont pas déjà remplies, la solution fournie
// les remplit). Un exercice impossible ou déjà gagné ne peut donc pas entrer en base.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMMANDS } from '../shell/commands/index.js';
import { CHECK_TYPES, verifyExercise, type Check, type Setup, type SetupFile, type SetupService, type SetupUser, type TextMatch } from '../shell/exercise.js';
import { Regex, RegexBudget, RegexError } from '../shell/regex.js';
import { normalizePath, PLAYER } from '../shell/vfs.js';
import { checkKeys, isObject, levelIdOf, readBilingual, readSlug, readText, type Bilingual, type Errors, type Source } from './content.js';
import type { Db } from './db.js';

export const EXERCISE_LIMITS = {
  exercises: 500,
  title: 80,
  statement: 2000,
  hints: 5,
  checks: 20,
  solutionLines: 20,
  line: 500,
  files: 100,
  fileContent: 20_000,
  setupBytes: 200_000,
  accounts: 10,
  services: 10,
  processes: 10,
  path: 300,
  match: 2000,
  errorsShown: 50,
} as const;

export interface ExerciseInput {
  slug: string;
  category: string;
  level: string;
  title: Bilingual;
  statement: Bilingual;
  setup: Setup;
  checks: Check[];
  hints: Bilingual[];
  solution: string[];
  enabled: boolean;
}

const ACCOUNT = /^[a-z_][a-z0-9_-]{0,31}$/;
const SERVICE = /^[a-z][a-z0-9@_.-]{0,40}$/;
const HOSTNAME = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,62})$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/;

// --- Lecture des champs ---------------------------------------------------------------

function readPath(value: unknown, at: string, errors: Errors): string | null {
  if (typeof value !== 'string' || !value.startsWith('/') || value.length > EXERCISE_LIMITS.path || CONTROL.test(value) || value.includes('\n')) {
    errors.push(`${at} : chemin absolu attendu (${EXERCISE_LIMITS.path} caractères au plus)`);
    return null;
  }
  if (normalizePath('/', value) !== value || value === '/') {
    errors.push(`${at} : chemin non normalisé (pas de « .. », de « // » ni de « / » final)`);
    return null;
  }
  return value;
}

function readName(value: unknown, at: string, errors: Errors, pattern: RegExp = ACCOUNT): string | null {
  if (typeof value !== 'string' || !pattern.test(value)) {
    errors.push(`${at} : nom invalide`);
    return null;
  }
  return value;
}

export function readBool(value: unknown, at: string, errors: Errors): boolean | null {
  if (typeof value !== 'boolean') {
    errors.push(`${at} : true ou false attendu`);
    return null;
  }
  return value;
}

/** Droits en octal : "640", "0640" ou 640. */
function readMode(value: unknown, at: string, errors: Errors): number | null {
  const text = typeof value === 'number' && Number.isInteger(value) ? String(value) : value;
  if (typeof text !== 'string' || !/^[0-7]{3,4}$/.test(text)) {
    errors.push(`${at} : droits en octal attendus (ex. "640")`);
    return null;
  }
  return parseInt(text, 8);
}

/** Texte brut (contenu de fichier, texte à comparer) : peut être vide, garde ses espaces. */
function readRaw(value: unknown, at: string, max: number, errors: Errors, multiline = true): string | null {
  if (typeof value !== 'string') {
    errors.push(`${at} : texte attendu`);
    return null;
  }
  const text = value.replace(/\r\n/g, '\n');
  if (text.length > max || CONTROL.test(text) || (!multiline && text.includes('\n'))) {
    errors.push(`${at} : texte trop long (${max} caractères au plus) ou caractère interdit`);
    return null;
  }
  return text;
}

export function readList(value: unknown, at: string, max: number, errors: Errors): unknown[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max) {
    errors.push(`${at} : liste de ${max} éléments au plus attendue`);
    return null;
  }
  return value;
}

function readNames(value: unknown, at: string, errors: Errors): string[] | null {
  const list = readList(value, at, EXERCISE_LIMITS.accounts, errors);
  if (list === null) return null;
  const names = list.map((item, index) => readName(item, `${at}[${index + 1}]`, errors));
  return names.includes(null) ? null : (names as string[]);
}

// --- État de départ -----------------------------------------------------------------------

export function validateSetup(raw: unknown, at: string, errors: Errors): Setup | null {
  if (raw === undefined || raw === null) return { cwd: null, hostname: null, groups: [], users: [], files: [], services: [], processes: [] };
  if (!isObject(raw)) {
    errors.push(`${at} : objet attendu`);
    return null;
  }
  const before = errors.length;
  checkKeys(raw, ['cwd', 'hostname', 'groups', 'users', 'files', 'services', 'processes'], at, errors);
  const cwd = raw['cwd'] === undefined ? null : readPath(raw['cwd'], `${at}.cwd`, errors);
  const hostname = raw['hostname'] === undefined ? null : readName(raw['hostname'], `${at}.hostname`, errors, HOSTNAME);
  const groups = readNames(raw['groups'], `${at}.groups`, errors) ?? [];

  const users: SetupUser[] = [];
  (readList(raw['users'], `${at}.users`, EXERCISE_LIMITS.accounts, errors) ?? []).forEach((item, index) => {
    const here = `${at}.users[${index + 1}]`;
    const object = typeof item === 'string' ? { name: item } : item;
    if (!isObject(object)) {
      errors.push(`${here} : nom ou { name, groups, home, shell } attendu`);
      return;
    }
    checkKeys(object, ['name', 'groups', 'home', 'shell'], here, errors);
    const name = readName(object['name'], `${here}.name`, errors);
    const memberOf = readNames(object['groups'], `${here}.groups`, errors);
    const home = object['home'] === undefined ? true : readBool(object['home'], `${here}.home`, errors);
    const shell = object['shell'] === undefined ? '/bin/bash' : readPath(object['shell'], `${here}.shell`, errors);
    if (name === 'root' || name === PLAYER) errors.push(`${here}.name : ce compte existe déjà`);
    else if (name !== null && memberOf !== null && home !== null && shell !== null) users.push({ name, groups: memberOf, home, shell });
  });

  const files: SetupFile[] = [];
  let bytes = 0;
  (readList(raw['files'], `${at}.files`, EXERCISE_LIMITS.files, errors) ?? []).forEach((item, index) => {
    const here = `${at}.files[${index + 1}]`;
    if (!isObject(item)) {
      errors.push(`${here} : { path, content | dir | link } attendu`);
      return;
    }
    checkKeys(item, ['path', 'content', 'dir', 'link', 'mode', 'owner', 'group'], here, errors);
    const file: SetupFile = { path: '' };
    const filePath = readPath(item['path'], `${here}.path`, errors);
    if (filePath === null) return;
    file.path = filePath;
    const kinds = ['content', 'dir', 'link'].filter((key) => item[key] !== undefined);
    if (kinds.length > 1) errors.push(`${here} : un seul de content, dir, link`);
    if (item['link'] !== undefined) {
      const link = readRaw(item['link'], `${here}.link`, EXERCISE_LIMITS.path, errors, false);
      if (link === null || link === '') {
        if (link === '') errors.push(`${here}.link : cible vide`);
        return;
      }
      file.link = link;
    } else if (item['dir'] !== undefined) {
      if (item['dir'] !== true) {
        errors.push(`${here}.dir : true attendu`);
        return;
      }
      file.dir = true;
    } else {
      const content = item['content'] === undefined ? '' : readRaw(item['content'], `${here}.content`, EXERCISE_LIMITS.fileContent, errors);
      if (content === null) return;
      file.content = content;
      bytes += content.length;
    }
    if (item['mode'] !== undefined) {
      const mode = readMode(item['mode'], `${here}.mode`, errors);
      if (mode === null) return;
      file.mode = mode;
    }
    for (const key of ['owner', 'group'] as const) {
      if (item[key] === undefined) continue;
      const name = readName(item[key], `${here}.${key}`, errors);
      if (name === null) return;
      file[key] = name;
    }
    files.push(file);
  });
  if (bytes > EXERCISE_LIMITS.setupBytes) errors.push(`${at}.files : contenu total trop gros (${EXERCISE_LIMITS.setupBytes} caractères au plus)`);

  const services: SetupService[] = [];
  (readList(raw['services'], `${at}.services`, EXERCISE_LIMITS.services, errors) ?? []).forEach((item, index) => {
    const here = `${at}.services[${index + 1}]`;
    if (!isObject(item)) {
      errors.push(`${here} : { name, active, enabled } attendu`);
      return;
    }
    checkKeys(item, ['name', 'active', 'enabled', 'description', 'port'], here, errors);
    const name = readName(item['name'], `${here}.name`, errors, SERVICE);
    if (name === null) return;
    const service: SetupService = { name };
    for (const key of ['active', 'enabled'] as const) {
      if (item[key] === undefined) continue;
      const flag = readBool(item[key], `${here}.${key}`, errors);
      if (flag !== null) service[key] = flag;
    }
    if (item['description'] !== undefined) {
      const description = readText(item['description'], `${here}.description`, 80, errors);
      if (description !== null && !description.includes('\n')) service.description = description;
    }
    if (item['port'] !== undefined) {
      const port = item['port'];
      if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) errors.push(`${here}.port : entier entre 1 et 65535 attendu`);
      else service.port = port;
    }
    services.push(service);
  });

  const processes: Setup['processes'] = [];
  (readList(raw['processes'], `${at}.processes`, EXERCISE_LIMITS.processes, errors) ?? []).forEach((item, index) => {
    const here = `${at}.processes[${index + 1}]`;
    if (!isObject(item)) {
      errors.push(`${here} : { command, user } attendu`);
      return;
    }
    checkKeys(item, ['command', 'user'], here, errors);
    const command = readText(item['command'], `${here}.command`, 200, errors);
    const user = item['user'] === undefined ? 'root' : readName(item['user'], `${here}.user`, errors);
    if (command !== null && user !== null && !command.includes('\n')) processes.push({ command, user });
  });

  return errors.length > before ? null : { cwd, hostname, groups, users, files, services, processes };
}

// --- Conditions de réussite ------------------------------------------------------------------

const MATCH_KEYS = ['equals', 'contains', 'not_contains', 'matches'] as const;

function readMatch(raw: Record<string, unknown>, at: string, errors: Errors): TextMatch | null {
  const present = MATCH_KEYS.filter((key) => raw[key] !== undefined);
  if (present.length !== 1) {
    errors.push(`${at} : une seule de ces clés est attendue : ${MATCH_KEYS.join(', ')}`);
    return null;
  }
  const key = present[0] as (typeof MATCH_KEYS)[number];
  const text = readRaw(raw[key], `${at}.${key}`, EXERCISE_LIMITS.match, errors);
  if (text === null) return null;
  if (key === 'matches') {
    try {
      Regex.compile(text, { extended: true }, new RegexBudget(1));
    } catch (error) {
      if (!(error instanceof RegexError)) throw error;
      errors.push(`${at}.matches : expression régulière invalide (${error.message})`);
      return null;
    }
  }
  return { [key]: text };
}

export function validateCheck(raw: unknown, at: string, errors: Errors): Check | null {
  if (!isObject(raw) || typeof raw['type'] !== 'string' || !(CHECK_TYPES as readonly string[]).includes(raw['type'])) {
    errors.push(`${at}.type : type de condition inconnu (types : ${CHECK_TYPES.join(', ')})`);
    return null;
  }
  const before = errors.length;
  const type = raw['type'] as (typeof CHECK_TYPES)[number];
  const keys: Record<(typeof CHECK_TYPES)[number], readonly string[]> = {
    exists: ['path', 'kind'],
    absent: ['path'],
    content: ['path', ...MATCH_KEYS],
    mode: ['path', 'mode'],
    owner: ['path', 'owner', 'group'],
    link: ['path', 'target'],
    same_file: ['path', 'other'],
    user: ['name', 'exists', 'group', 'groups', 'not_groups', 'shell', 'home', 'locked'],
    group: ['name', 'exists'],
    service: ['name', 'active', 'enabled'],
    process: ['command', 'running'],
    hostname: ['equals'],
    cwd: ['path'],
    output: ['command', ...MATCH_KEYS],
  };
  checkKeys(raw, ['type', 'label', ...keys[type]], at, errors);
  const label = raw['label'] === undefined ? undefined : readBilingual(raw['label'], `${at}.label`, 200, errors);
  const optional = <T>(key: string, read: (value: unknown, where: string, errs: Errors) => T | null): T | undefined => {
    if (raw[key] === undefined) return undefined;
    return read(raw[key], `${at}.${key}`, errors) ?? undefined;
  };
  const filePath = keys[type].includes('path') ? readPath(raw['path'], `${at}.path`, errors) : null;
  let check: Check | null = null;

  switch (type) {
    case 'exists': {
      const kind = raw['kind'];
      if (kind !== undefined && kind !== 'file' && kind !== 'dir' && kind !== 'link') errors.push(`${at}.kind : file, dir ou link attendu`);
      else if (filePath !== null) check = { type, path: filePath, ...(kind === undefined ? {} : { kind }) };
      break;
    }
    case 'absent':
    case 'cwd':
      if (filePath !== null) check = { type, path: filePath };
      break;
    case 'content': {
      const match = readMatch(raw, at, errors);
      if (filePath !== null && match !== null) check = { type, path: filePath, ...match };
      break;
    }
    case 'mode': {
      const mode = readMode(raw['mode'], `${at}.mode`, errors);
      if (filePath !== null && mode !== null) check = { type, path: filePath, mode };
      break;
    }
    case 'owner': {
      const owner = optional('owner', readName);
      const group = optional('group', readName);
      if (owner === undefined && group === undefined) errors.push(`${at} : owner ou group attendu`);
      else if (filePath !== null) check = { type, path: filePath, ...(owner === undefined ? {} : { owner }), ...(group === undefined ? {} : { group }) };
      break;
    }
    case 'link': {
      const target = readRaw(raw['target'], `${at}.target`, EXERCISE_LIMITS.path, errors, false);
      if (filePath !== null && target !== null && target !== '') check = { type, path: filePath, target };
      break;
    }
    case 'same_file': {
      const other = readPath(raw['other'], `${at}.other`, errors);
      if (filePath !== null && other !== null) check = { type, path: filePath, other };
      break;
    }
    case 'user': {
      const name = readName(raw['name'], `${at}.name`, errors);
      const exists = optional('exists', readBool);
      const group = optional('group', readName);
      const groups = optional('groups', readNames);
      const notGroups = optional('not_groups', readNames);
      const shell = optional('shell', readPath);
      const home = optional('home', readPath);
      const locked = optional('locked', readBool);
      if (name !== null) {
        check = {
          type, name,
          ...(exists === undefined ? {} : { exists }), ...(group === undefined ? {} : { group }), ...(groups === undefined ? {} : { groups }),
          ...(notGroups === undefined ? {} : { not_groups: notGroups }), ...(shell === undefined ? {} : { shell }), ...(home === undefined ? {} : { home }),
          ...(locked === undefined ? {} : { locked }),
        };
      }
      break;
    }
    case 'group': {
      const name = readName(raw['name'], `${at}.name`, errors);
      const exists = optional('exists', readBool);
      if (name !== null) check = { type, name, ...(exists === undefined ? {} : { exists }) };
      break;
    }
    case 'service': {
      const name = readName(raw['name'], `${at}.name`, errors, SERVICE);
      const active = optional('active', readBool);
      const enabled = optional('enabled', readBool);
      if (active === undefined && enabled === undefined) errors.push(`${at} : active ou enabled attendu`);
      else if (name !== null) check = { type, name, ...(active === undefined ? {} : { active }), ...(enabled === undefined ? {} : { enabled }) };
      break;
    }
    case 'process': {
      const command = readText(raw['command'], `${at}.command`, 200, errors);
      const running = readBool(raw['running'], `${at}.running`, errors);
      if (command !== null && running !== null) check = { type, command, running };
      break;
    }
    case 'hostname': {
      const equals = readName(raw['equals'], `${at}.equals`, errors, HOSTNAME);
      if (equals !== null) check = { type, equals };
      break;
    }
    case 'output': {
      const match = readMatch(raw, at, errors);
      const command = optional('command', (value, where, errs) => readName(value, where, errs, /^[a-z][a-z0-9_-]{0,30}$/));
      if (command !== undefined && !COMMANDS.has(command)) errors.push(`${at}.command : commande absente du simulateur`);
      else if (match !== null) check = { type, ...match, ...(command === undefined ? {} : { command }) };
      break;
    }
  }
  if (errors.length > before || check === null) return null;
  return label === undefined || label === null ? check : { ...check, label };
}

// --- Exercice complet ---------------------------------------------------------------------------

/** Contrôle la forme d'un exercice. Ne lance pas l'essai dans le simulateur (voir checkExercise). */
export function validateExercise(raw: unknown, at: string, errors: Errors): ExerciseInput | null {
  if (!isObject(raw)) {
    errors.push(`${at} : exercice invalide`);
    return null;
  }
  const before = errors.length;
  checkKeys(raw, ['slug', 'category', 'level', 'title', 'statement', 'setup', 'checks', 'hints', 'solution', 'enabled'], at, errors);
  const slug = readSlug(raw['slug'], `${at}.slug`, errors);
  const category = readSlug(raw['category'], `${at}.category`, errors);
  const level = readSlug(raw['level'], `${at}.level`, errors);
  const title = readBilingual(raw['title'], `${at}.title`, EXERCISE_LIMITS.title, errors);
  const statement = readBilingual(raw['statement'], `${at}.statement`, EXERCISE_LIMITS.statement, errors);
  const setup = validateSetup(raw['setup'], `${at}.setup`, errors);

  const checks: Check[] = [];
  const checkList = raw['checks'];
  if (!Array.isArray(checkList) || checkList.length === 0 || checkList.length > EXERCISE_LIMITS.checks) {
    errors.push(`${at}.checks : 1 à ${EXERCISE_LIMITS.checks} conditions attendues`);
  } else {
    checkList.forEach((item, index) => {
      const check = validateCheck(item, `${at}.checks[${index + 1}]`, errors);
      if (check !== null) checks.push(check);
    });
  }

  const hints: Bilingual[] = [];
  (readList(raw['hints'], `${at}.hints`, EXERCISE_LIMITS.hints, errors) ?? []).forEach((item, index) => {
    const hint = readBilingual(item, `${at}.hints[${index + 1}]`, 500, errors);
    if (hint !== null) hints.push(hint);
  });

  const solution: string[] = [];
  const lines = raw['solution'];
  if (!Array.isArray(lines) || lines.length === 0 || lines.length > EXERCISE_LIMITS.solutionLines) {
    errors.push(`${at}.solution : 1 à ${EXERCISE_LIMITS.solutionLines} lignes de commande attendues`);
  } else {
    lines.forEach((item, index) => {
      const line = readText(item, `${at}.solution[${index + 1}]`, EXERCISE_LIMITS.line, errors);
      if (line !== null && line.includes('\n')) errors.push(`${at}.solution[${index + 1}] : une seule ligne par élément`);
      else if (line !== null) solution.push(line);
    });
  }
  const enabled = raw['enabled'] === undefined ? true : readBool(raw['enabled'], `${at}.enabled`, errors);

  if (errors.length > before || slug === null || category === null || level === null || title === null || statement === null || setup === null || enabled === null) {
    return null;
  }
  return { slug, category, level, title, statement, setup, checks, hints, solution, enabled };
}

/** Forme et essai dans le simulateur. Les erreurs sont ajoutées à la liste. */
export function checkExercise(raw: unknown, at: string, errors: Errors): ExerciseInput | null {
  const exercise = validateExercise(raw, at, errors);
  if (exercise === null) return null;
  const verification = verifyExercise(exercise.setup, exercise.checks, exercise.solution, COMMANDS);
  if (!verification.ok) {
    errors.push(...verification.problems.map((problem) => `${at}.${problem}`));
    return null;
  }
  return exercise;
}

// --- Forme d'export (identique à la forme d'import) -------------------------------------------------

const octal = (mode: number): string => mode.toString(8).padStart(3, '0');

export function setupToRaw(setup: Setup): Record<string, unknown> {
  const raw: Record<string, unknown> = {};
  if (setup.cwd !== null) raw['cwd'] = setup.cwd;
  if (setup.hostname !== null) raw['hostname'] = setup.hostname;
  if (setup.groups.length > 0) raw['groups'] = setup.groups;
  if (setup.users.length > 0) raw['users'] = setup.users.map((user) => ({ ...user }));
  if (setup.files.length > 0) raw['files'] = setup.files.map((file) => ({ ...file, ...(file.mode === undefined ? {} : { mode: octal(file.mode) }) }));
  if (setup.services.length > 0) raw['services'] = setup.services.map((service) => ({ ...service }));
  if (setup.processes.length > 0) raw['processes'] = setup.processes.map((proc) => ({ ...proc }));
  return raw;
}

export function checkToRaw(check: Check): Record<string, unknown> {
  return check.type === 'mode' ? { ...check, mode: octal(check.mode) } : { ...check };
}

export function same(text: Bilingual): Bilingual | string {
  return text.fr === text.en ? text.fr : { fr: text.fr, en: text.en };
}

export function exerciseToRaw(exercise: ExerciseInput): Record<string, unknown> {
  return {
    slug: exercise.slug,
    category: exercise.category,
    level: exercise.level,
    title: same(exercise.title),
    statement: same(exercise.statement),
    ...(Object.keys(setupToRaw(exercise.setup)).length > 0 ? { setup: setupToRaw(exercise.setup) } : {}),
    checks: exercise.checks.map(checkToRaw),
    ...(exercise.hints.length > 0 ? { hints: exercise.hints.map(same) } : {}),
    solution: exercise.solution,
    ...(exercise.enabled ? {} : { enabled: false }),
  };
}

// --- Base de données ---------------------------------------------------------------------------------

interface Row {
  id: number;
  slug: string;
  category_id: number;
  category: string;
  level: string;
  title_fr: string;
  title_en: string;
  statement_fr: string;
  statement_en: string;
  setup: string;
  checks: string;
  hints: string;
  solution: string;
  enabled: number;
}

const SELECT = `SELECT e.id, e.slug, e.category_id, c.slug AS category, l.slug AS level, e.title_fr, e.title_en, e.statement_fr, e.statement_en,
  e.setup, e.checks, e.hints, e.solution, e.enabled
  FROM exercises e JOIN categories c ON c.id = e.category_id JOIN levels l ON l.id = e.level_id`;

export interface StoredExercise extends ExerciseInput {
  id: number;
}

/**
 * Relit un exercice de la base en repassant par le contrôle de forme : un contenu modifié
 * à la main (ou venu d'une sauvegarde trafiquée) est refusé au lieu d'être utilisé.
 */
function fromRow(row: Row): StoredExercise | null {
  let raw: Record<string, unknown>;
  try {
    raw = {
      slug: row.slug,
      category: row.category,
      level: row.level,
      title: { fr: row.title_fr, en: row.title_en },
      statement: { fr: row.statement_fr, en: row.statement_en },
      setup: JSON.parse(row.setup) as unknown,
      checks: JSON.parse(row.checks) as unknown,
      hints: JSON.parse(row.hints) as unknown,
      solution: JSON.parse(row.solution) as unknown,
      enabled: row.enabled === 1,
    };
  } catch {
    return null;
  }
  const exercise = validateExercise(raw, 'exercice', []);
  return exercise === null ? null : { id: row.id, ...exercise };
}

export function getExercise(db: Db, id: number): StoredExercise | null {
  const row = db.prepare(`${SELECT} WHERE e.id = ?`).get(id) as Row | undefined;
  return row === undefined ? null : fromRow(row);
}

function categoryIdOf(db: Db, slug: string): number | null {
  const row = db.prepare('SELECT id FROM categories WHERE slug = ?').get(slug) as { id: number } | undefined;
  return row?.id ?? null;
}

/** Écrit un exercice contrôlé. Retourne 'created' ou 'updated'. id : exercice à remplacer (formulaire). */
function store(db: Db, exercise: ExerciseInput, source: Source, id: number | null, at: string, errors: Errors): 'created' | 'updated' | null {
  const categoryId = categoryIdOf(db, exercise.category);
  const levelId = levelIdOf(db, exercise.level);
  if (categoryId === null) errors.push(`${at}.category : catégorie « ${exercise.category} » inconnue`);
  if (levelId === null) errors.push(`${at}.level : niveau « ${exercise.level} » inconnu`);
  if (categoryId === null || levelId === null) return null;
  const raw = exerciseToRaw(exercise);
  const values = [
    exercise.slug, categoryId, levelId, exercise.title.fr, exercise.title.en, exercise.statement.fr, exercise.statement.en,
    JSON.stringify(raw['setup'] ?? {}), JSON.stringify(raw['checks']), JSON.stringify(exercise.hints), JSON.stringify(exercise.solution), exercise.enabled ? 1 : 0,
  ];
  const now = Date.now();
  const existing = db.prepare('SELECT id FROM exercises WHERE slug = ?').get(exercise.slug) as { id: number } | undefined;
  if (existing !== undefined && id !== null && existing.id !== id) {
    errors.push(`${at}.slug : identifiant déjà utilisé par un autre exercice`);
    return null;
  }
  const target = id ?? existing?.id ?? null;
  if (target === null) {
    db.prepare(
      `INSERT INTO exercises (slug, category_id, level_id, title_fr, title_en, statement_fr, statement_en, setup, checks, hints, solution, enabled, source, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(...values, source, now, now);
    return 'created';
  }
  db.prepare(
    `UPDATE exercises SET slug = ?, category_id = ?, level_id = ?, title_fr = ?, title_en = ?, statement_fr = ?, statement_en = ?,
       setup = ?, checks = ?, hints = ?, solution = ?, enabled = ?, updated_at = ? WHERE id = ?`,
  ).run(...values, now, target);
  return 'updated';
}

export interface ExerciseReport {
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly errors: string[];
  readonly errorCount: number;
  readonly created: number;
  readonly updated: number;
}

class Rollback extends Error {}

/** Vrai si le document brut est un fichier d'exercices (clé « exercises »). */
export function isExerciseDocument(raw: unknown): boolean {
  return isObject(raw) && raw['exercises'] !== undefined;
}

/**
 * Importe des documents d'exercices (issus de parseContent). Tout ou rien.
 * Un exercice déjà présent (même identifiant) est mis à jour.
 */
export function importExercises(db: Db, rawDocuments: readonly unknown[], options: { source: Source; dryRun: boolean }): ExerciseReport {
  const errors: Errors = [];
  const exercises: Array<{ exercise: ExerciseInput; at: string }> = [];
  const seen = new Set<string>();
  let total = 0;
  rawDocuments.forEach((raw, docIndex) => {
    const doc = rawDocuments.length === 1 ? 'document' : `document ${docIndex + 1}`;
    if (!isObject(raw) || !Array.isArray(raw['exercises'])) {
      errors.push(`${doc}.exercises : liste d'exercices attendue`);
      return;
    }
    checkKeys(raw, ['exercises'], doc, errors);
    total += raw['exercises'].length;
    if (total > EXERCISE_LIMITS.exercises) {
      errors.push(`${doc}.exercises : ${EXERCISE_LIMITS.exercises} exercices au plus par fichier`);
      return;
    }
    raw['exercises'].forEach((item, index) => {
      const at = `${doc}.exercises[${index + 1}]`;
      const exercise = checkExercise(item, at, errors);
      if (exercise === null) return;
      if (seen.has(exercise.slug)) errors.push(`${at}.slug : identifiant « ${exercise.slug} » présent deux fois dans le fichier`);
      seen.add(exercise.slug);
      exercises.push({ exercise, at });
    });
  });

  const counts = { created: 0, updated: 0 };
  const report = (ok: boolean): ExerciseReport => ({ ok, dryRun: options.dryRun, errors: errors.slice(0, EXERCISE_LIMITS.errorsShown), errorCount: errors.length, ...counts });
  if (errors.length > 0) return report(false);
  try {
    db.transaction(() => {
      for (const { exercise, at } of exercises) {
        const result = store(db, exercise, options.source, null, at, errors);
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

/** Exercices au format d'import. categorySlug : une seule catégorie, ou null pour tout. */
export function exportExercises(db: Db, categorySlug: string | null): Array<Record<string, unknown>> {
  const rows = (
    categorySlug === null
      ? db.prepare(`${SELECT} ORDER BY c.position, l.rank, e.slug`).all()
      : db.prepare(`${SELECT} WHERE c.slug = ? ORDER BY l.rank, e.slug`).all(categorySlug)
  ) as Row[];
  const exercises = rows.map(fromRow).filter((exercise): exercise is StoredExercise => exercise !== null);
  return exercises.length === 0 ? [] : [{ exercises: exercises.map(({ id: _id, ...exercise }) => exerciseToRaw(exercise)) }];
}

export type SaveExerciseResult = { readonly ok: true; readonly id: number } | { readonly ok: false; readonly errors: string[] };

/** Crée ou modifie un exercice depuis la console (mêmes contrôles que l'import). */
export function saveExercise(db: Db, raw: unknown, id: number | null): SaveExerciseResult {
  const errors: Errors = [];
  const exercise = checkExercise(raw, 'exercice', errors);
  // Création depuis la console : un identifiant existant est refusé (l'import, lui, met à jour).
  if (exercise !== null && id === null && db.prepare('SELECT 1 FROM exercises WHERE slug = ?').get(exercise.slug) !== undefined) {
    errors.push('exercice.slug : identifiant déjà utilisé par un autre exercice');
  } else if (exercise !== null) {
    store(db, exercise, 'admin', id, 'exercice', errors);
  }
  if (errors.length > 0 || exercise === null) return { ok: false, errors: errors.slice(0, EXERCISE_LIMITS.errorsShown) };
  const row = db.prepare('SELECT id FROM exercises WHERE slug = ?').get(exercise.slug) as { id: number };
  return { ok: true, id: row.id };
}

export function deleteExercise(db: Db, id: number): boolean {
  return db.prepare('DELETE FROM exercises WHERE id = ?').run(id).changes > 0;
}

export interface ExerciseListItem {
  id: number;
  slug: string;
  title: string;
  category: string;
  level: string;
  checks: number;
  enabled: boolean;
}

export function listExercises(db: Db, filter: { categoryId: number | null; levelId: number | null }): ExerciseListItem[] {
  const rows = db
    .prepare(
      `SELECT e.id, e.slug, e.title_fr AS title, c.name_fr AS category, l.name_fr AS level, json_array_length(e.checks) AS checks, e.enabled
       FROM exercises e JOIN categories c ON c.id = e.category_id JOIN levels l ON l.id = e.level_id
       WHERE (@category IS NULL OR e.category_id = @category) AND (@level IS NULL OR e.level_id = @level)
       ORDER BY c.position, l.rank, e.slug LIMIT ${EXERCISE_LIMITS.exercises * 4}`,
    )
    .all({ category: filter.categoryId, level: filter.levelId }) as Array<Omit<ExerciseListItem, 'enabled'> & { enabled: number }>;
  return rows.map((row) => ({ ...row, enabled: row.enabled === 1 }));
}

/** Nombre d'exercices par « catégorie:niveau ». */
export function exerciseCounts(db: Db): Map<string, number> {
  const rows = db.prepare('SELECT category_id, level_id, COUNT(*) AS n FROM exercises GROUP BY category_id, level_id').all() as Array<{
    category_id: number;
    level_id: number;
    n: number;
  }>;
  return new Map(rows.map((row) => [`${row.category_id}:${row.level_id}`, row.n]));
}

// --- Exercices de départ --------------------------------------------------------------------------------

const SEED_FLAG = 'live_seeded';

export function starterFile(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../data/exercices.yaml');
}

/**
 * Charge une seule fois les exercices fournis avec le site. Ensuite, l'admin est libre de
 * les modifier ou de les supprimer : ils ne reviennent pas au redémarrage.
 * parse : fonction de lecture YAML (parseContent), passée en paramètre pour les tests.
 */
export function seedExercises(db: Db, parse: (text: string) => unknown[], file: string = starterFile()): string | null {
  if (db.prepare('SELECT 1 FROM settings WHERE key = ?').get(SEED_FLAG) !== undefined) return null;
  let report: ExerciseReport;
  try {
    report = importExercises(db, parse(fs.readFileSync(file, 'utf8')), { source: 'seed', dryRun: false });
  } catch (err) {
    return `exercices de départ illisibles : ${(err as Error).message}`;
  }
  if (!report.ok) return `exercices de départ refusés (${report.errorCount} erreur(s)) : ${report.errors[0]}`;
  db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run(SEED_FLAG, '1', Date.now());
  return `exercices de départ : ${report.created} créé(s)`;
}

// --- Lots d'exercices supplémentaires (data/exercices/) ----------------------------------------------

const LOT_FILE = /^[a-z0-9][a-z0-9_-]{0,40}\.yaml$/;

export function exerciseLotsDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../data/exercices');
}

/**
 * Lots livrés après les exercices de départ : chaque fichier de data/exercices/ est importé une
 * seule fois, au premier démarrage qui le trouve (drapeau « exercises_seeded:<nom> »). Un lot
 * livré avec une mise à jour arrive donc aussi sur une base existante. Ensuite, l'admin est libre
 * de modifier ou supprimer ces exercices : ils ne reviennent pas. Un fichier refusé est signalé et
 * réessayé au démarrage suivant. Retourne un message par fichier traité.
 */
export function seedExerciseLots(db: Db, parse: (text: string) => unknown[], dir: string = exerciseLotsDir()): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((name) => LOT_FILE.test(name)).sort();
  } catch {
    return [];
  }
  const messages: string[] = [];
  for (const name of names) {
    const flag = `exercises_seeded:${name}`;
    if (db.prepare('SELECT 1 FROM settings WHERE key = ?').get(flag) !== undefined) continue;
    const file = path.join(dir, name);
    // Fichier ordinaire seulement : un lien symbolique déposé là est ignoré.
    if (!fs.lstatSync(file).isFile()) continue;
    let report: ExerciseReport;
    try {
      report = importExercises(db, parse(fs.readFileSync(file, 'utf8')), { source: 'seed', dryRun: false });
    } catch (err) {
      messages.push(`exercices ${name} illisibles : ${(err as Error).message}`);
      continue;
    }
    if (!report.ok) {
      messages.push(`exercices ${name} refusés (${report.errorCount} erreur(s)) : ${report.errors[0] ?? ''}`);
      continue;
    }
    db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run(flag, '1', Date.now());
    messages.push(`exercices ${name} : ${report.created} créé(s), ${report.updated} mis à jour`);
  }
  return messages;
}
