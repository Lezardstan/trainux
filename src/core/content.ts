// Contenu du quizz : validation, import et export YAML/JSON, enregistrement des questions.
//
// Format d'un document (voir examples/import.yaml) :
//   category: { slug, name: { fr, en } }
//   levels:    [ { slug, name, rank, multiplier, max_hints, seconds_per_question } ]   (facultatif)
//   questions: [ { level, type: qcm|free, text, choices|answer, hints, explanation, enabled } ]
// Un texte s'écrit { fr: ..., en: ... } ou en une seule chaîne (même texte dans les deux langues).

import { parseAllDocuments, stringify } from 'yaml';
import { now, type Db } from './db.js';
import { HTML_PATTERN } from './maxwell/engine.js';

export const SLUG_PATTERN = '^[a-z0-9][a-z0-9+_-]{0,39}$';
const SLUG = new RegExp(SLUG_PATTERN);

export const LIMITS = {
  fileBytes: 2 * 1024 * 1024,
  documents: 50,
  questions: 2000,
  text: 2000,
  name: 80,
  answer: 200,
  choicesMin: 2,
  choicesMax: 10,
  hints: 5,
  errorsShown: 50,
} as const;

export interface Bilingual {
  fr: string;
  en: string;
}

export interface ChoiceInput {
  text: Bilingual;
  correct: boolean;
  /** Explication propre à cette réponse quand elle est cochée à tort (Maxwell), facultative. */
  why?: Bilingual | null;
}

export interface QuestionInput {
  level: string;
  type: 'qcm' | 'free';
  text: Bilingual;
  explanation: Bilingual;
  choices: ChoiceInput[];
  answer: string | null;
  hints: Bilingual[];
  enabled: boolean;
}

export interface LevelInput {
  slug: string;
  name: Bilingual | null;
  rank: number | null;
  multiplier: number | null;
  maxHints: number | null;
  seconds: number | null;
}

export interface ContentDoc {
  category: { slug: string; name: Bilingual | null };
  levels: LevelInput[];
  questions: QuestionInput[];
}

export class ContentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContentError';
  }
}

// ---------------------------------------------------------------------------
// Lecture du fichier
// ---------------------------------------------------------------------------

/** Analyse un texte YAML ou JSON. Retourne la liste des documents bruts qu'il contient. */
export function parseContent(text: string): unknown[] {
  if (Buffer.byteLength(text) > LIMITS.fileBytes) throw new ContentError('Fichier trop gros (2 Mio maximum).');
  let documents;
  try {
    documents = parseAllDocuments(text, { uniqueKeys: true, strict: true, version: '1.2' });
  } catch (err) {
    throw new ContentError(`Fichier illisible : ${(err as Error).message.split('\n')[0]}`);
  }
  const values: unknown[] = [];
  for (const document of documents) {
    const problem = document.errors[0];
    if (problem !== undefined) throw new ContentError(`Fichier illisible : ${problem.message.split('\n')[0]}`);
    let value: unknown;
    try {
      // Les alias YAML (&x, *x) sont refusés : inutiles ici, et ils servent aux fichiers piégés.
      value = document.toJS({ maxAliasCount: 0 });
    } catch {
      throw new ContentError('Fichier refusé : les alias YAML (&nom, *nom) ne sont pas acceptés.');
    }
    if (Array.isArray(value)) values.push(...value);
    else if (value !== null && value !== undefined) values.push(value);
  }
  if (values.length === 0) throw new ContentError('Fichier vide.');
  if (values.length > LIMITS.documents) throw new ContentError('Trop de documents dans le fichier.');
  return values;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export type Errors = string[];

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function checkKeys(object: Record<string, unknown>, allowed: readonly string[], path: string, errors: Errors): void {
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) errors.push(`${path} : champ inconnu « ${key.slice(0, 40)} »`);
  }
}

export function readText(value: unknown, path: string, max: number, errors: Errors): string | null {
  if (typeof value !== 'string') {
    errors.push(`${path} : texte attendu`);
    return null;
  }
  const text = value.replace(/\r\n/g, '\n').trim();
  if (text.length === 0) {
    errors.push(`${path} : texte vide`);
    return null;
  }
  if (text.length > max) {
    errors.push(`${path} : trop long (${max} caractères maximum)`);
    return null;
  }
  // Seuls le saut de ligne et la tabulation sont admis parmi les caractères de contrôle.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(text)) {
    errors.push(`${path} : caractère de contrôle interdit`);
    return null;
  }
  return text;
}

export function readBilingual(value: unknown, path: string, max: number, errors: Errors): Bilingual | null {
  if (typeof value === 'string') {
    const text = readText(value, path, max, errors);
    return text === null ? null : { fr: text, en: text };
  }
  if (!isObject(value)) {
    errors.push(`${path} : texte ou { fr, en } attendu`);
    return null;
  }
  checkKeys(value, ['fr', 'en'], path, errors);
  const fr = readText(value['fr'], `${path}.fr`, max, errors);
  // L'anglais est facultatif : à défaut, le texte français sert pour les deux langues.
  const en = value['en'] === undefined ? fr : readText(value['en'], `${path}.en`, max, errors);
  return fr === null || en === null ? null : { fr, en };
}

export function readSlug(value: unknown, path: string, errors: Errors): string | null {
  if (typeof value !== 'string' || !SLUG.test(value)) {
    errors.push(`${path} : identifiant invalide (minuscules, chiffres, + _ -, 40 caractères maximum)`);
    return null;
  }
  return value;
}

export function readNumber(
  value: unknown,
  path: string,
  errors: Errors,
  rule: { integer: boolean; min: number; max: number },
): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || (rule.integer && !Number.isInteger(value))) {
    errors.push(`${path} : nombre ${rule.integer ? 'entier ' : ''}attendu`);
    return null;
  }
  if (value < rule.min || value > rule.max) {
    errors.push(`${path} : doit être entre ${rule.min} et ${rule.max}`);
    return null;
  }
  return value;
}

export const LEVEL_RULES = {
  rank: { integer: true, min: 1, max: 1000 },
  multiplier: { integer: false, min: 0.1, max: 100 },
  maxHints: { integer: true, min: 0, max: LIMITS.hints },
  seconds: { integer: true, min: 5, max: 3600 },
} as const;

/** Valide une question. Retourne null si elle contient une erreur (ajoutée à errors). */
export function validateQuestion(raw: unknown, path: string, errors: Errors): QuestionInput | null {
  if (!isObject(raw)) {
    errors.push(`${path} : question invalide`);
    return null;
  }
  const before = errors.length;
  checkKeys(raw, ['level', 'type', 'text', 'choices', 'answer', 'hints', 'explanation', 'enabled'], path, errors);

  const level = readSlug(raw['level'], `${path}.level`, errors);
  const type = raw['type'];
  if (type !== 'qcm' && type !== 'free') errors.push(`${path}.type : « qcm » ou « free » attendu`);
  const text = readBilingual(raw['text'], `${path}.text`, LIMITS.text, errors);
  const explanation =
    raw['explanation'] === undefined || raw['explanation'] === ''
      ? { fr: '', en: '' }
      : readBilingual(raw['explanation'], `${path}.explanation`, LIMITS.text, errors);

  const enabled = raw['enabled'] === undefined ? true : raw['enabled'];
  if (typeof enabled !== 'boolean') errors.push(`${path}.enabled : true ou false attendu`);

  const hints: Bilingual[] = [];
  if (raw['hints'] !== undefined) {
    if (!Array.isArray(raw['hints']) || raw['hints'].length > LIMITS.hints) {
      errors.push(`${path}.hints : liste de ${LIMITS.hints} indices au plus attendue`);
    } else {
      raw['hints'].forEach((hint, index) => {
        const value = readBilingual(hint, `${path}.hints[${index + 1}]`, LIMITS.text, errors);
        if (value !== null) hints.push(value);
      });
    }
  }

  const choices: ChoiceInput[] = [];
  let answer: string | null = null;
  if (type === 'qcm') {
    if (raw['answer'] !== undefined) errors.push(`${path}.answer : interdit pour un QCM`);
    const list = raw['choices'];
    if (!Array.isArray(list) || list.length < LIMITS.choicesMin || list.length > LIMITS.choicesMax) {
      errors.push(`${path}.choices : entre ${LIMITS.choicesMin} et ${LIMITS.choicesMax} réponses attendues`);
    } else {
      list.forEach((choice, index) => {
        const choicePath = `${path}.choices[${index + 1}]`;
        if (!isObject(choice)) {
          errors.push(`${choicePath} : { text, correct } attendu`);
          return;
        }
        checkKeys(choice, ['text', 'correct', 'why'], choicePath, errors);
        const choiceText = readBilingual(choice['text'], `${choicePath}.text`, LIMITS.text, errors);
        const correct = choice['correct'] === undefined ? false : choice['correct'];
        let why: Bilingual | null = null;
        if (choice['why'] !== undefined && choice['why'] !== '') {
          const whyErrors = errors.length;
          why = readBilingual(choice['why'], `${choicePath}.why`, LIMITS.text, errors);
          // Texte affiché par Maxwell : texte brut seulement.
          if (why !== null && (HTML_PATTERN.test(why.fr) || HTML_PATTERN.test(why.en))) {
            errors.push(`${choicePath}.why : HTML refusé (texte brut seulement)`);
            why = null;
          }
          if (errors.length > whyErrors) why = null;
        }
        if (typeof correct !== 'boolean') errors.push(`${choicePath}.correct : true ou false attendu`);
        else if (choiceText !== null) choices.push(why === null ? { text: choiceText, correct } : { text: choiceText, correct, why });
      });
      if (choices.length === list.length) {
        const good = choices.filter((choice) => choice.correct).length;
        if (good === 0) errors.push(`${path}.choices : aucune bonne réponse`);
        if (good === choices.length) errors.push(`${path}.choices : il faut au moins une mauvaise réponse`);
        if (new Set(choices.map((choice) => choice.text.fr)).size !== choices.length) {
          errors.push(`${path}.choices : deux réponses identiques`);
        }
      }
    }
  } else if (type === 'free') {
    if (raw['choices'] !== undefined) errors.push(`${path}.choices : interdit pour une réponse libre`);
    answer = readText(raw['answer'], `${path}.answer`, LIMITS.answer, errors);
    if (answer !== null && answer.includes('\n')) errors.push(`${path}.answer : une seule ligne attendue`);
  }

  if (errors.length > before || level === null || text === null || explanation === null) return null;
  return {
    level,
    type: type as 'qcm' | 'free',
    text,
    explanation,
    choices,
    answer,
    hints,
    enabled: enabled as boolean,
  };
}

function validateLevel(raw: unknown, path: string, errors: Errors): LevelInput | null {
  if (!isObject(raw)) {
    errors.push(`${path} : niveau invalide`);
    return null;
  }
  checkKeys(raw, ['slug', 'name', 'rank', 'multiplier', 'max_hints', 'seconds_per_question'], path, errors);
  const slug = readSlug(raw['slug'], `${path}.slug`, errors);
  const optional = <T>(key: string, read: (value: unknown) => T | null): T | null =>
    raw[key] === undefined ? null : read(raw[key]);
  const level: LevelInput = {
    slug: slug ?? '',
    name: optional('name', (v) => readBilingual(v, `${path}.name`, LIMITS.name, errors)),
    rank: optional('rank', (v) => readNumber(v, `${path}.rank`, errors, LEVEL_RULES.rank)),
    multiplier: optional('multiplier', (v) => readNumber(v, `${path}.multiplier`, errors, LEVEL_RULES.multiplier)),
    maxHints: optional('max_hints', (v) => readNumber(v, `${path}.max_hints`, errors, LEVEL_RULES.maxHints)),
    seconds: optional('seconds_per_question', (v) =>
      readNumber(v, `${path}.seconds_per_question`, errors, LEVEL_RULES.seconds),
    ),
  };
  return slug === null ? null : level;
}

/** Valide un document complet. Les erreurs sont ajoutées à errors. */
export function validateDocument(raw: unknown, path: string, errors: Errors): ContentDoc | null {
  if (!isObject(raw)) {
    errors.push(`${path} : document invalide (category et questions attendus)`);
    return null;
  }
  const before = errors.length;
  checkKeys(raw, ['category', 'levels', 'questions'], path, errors);

  let category: ContentDoc['category'] | null = null;
  if (!isObject(raw['category'])) {
    errors.push(`${path}.category : { slug, name } attendu`);
  } else {
    checkKeys(raw['category'], ['slug', 'name'], `${path}.category`, errors);
    const slug = readSlug(raw['category']['slug'], `${path}.category.slug`, errors);
    const name =
      raw['category']['name'] === undefined
        ? null
        : readBilingual(raw['category']['name'], `${path}.category.name`, LIMITS.name, errors);
    if (slug !== null) category = { slug, name };
  }

  const levels: LevelInput[] = [];
  if (raw['levels'] !== undefined) {
    if (!Array.isArray(raw['levels']) || raw['levels'].length > 50) {
      errors.push(`${path}.levels : liste attendue`);
    } else {
      raw['levels'].forEach((item, index) => {
        const level = validateLevel(item, `${path}.levels[${index + 1}]`, errors);
        if (level !== null) levels.push(level);
      });
    }
  }

  const questions: QuestionInput[] = [];
  const list = raw['questions'] ?? [];
  if (!Array.isArray(list) || list.length > LIMITS.questions) {
    errors.push(`${path}.questions : liste de ${LIMITS.questions} questions au plus attendue`);
  } else {
    list.forEach((item, index) => {
      const question = validateQuestion(item, `${path}.questions[${index + 1}]`, errors);
      if (question !== null) questions.push(question);
    });
  }

  return errors.length > before || category === null ? null : { category, levels, questions };
}

// ---------------------------------------------------------------------------
// Enregistrement
// ---------------------------------------------------------------------------

export type Source = 'seed' | 'import' | 'admin';

function writeQuestionParts(db: Db, questionId: number, question: QuestionInput): void {
  db.prepare('DELETE FROM choices WHERE question_id = ?').run(questionId);
  db.prepare('DELETE FROM free_answers WHERE question_id = ?').run(questionId);
  db.prepare('DELETE FROM hints WHERE question_id = ?').run(questionId);
  const addChoice = db.prepare(
    'INSERT INTO choices (question_id, position, text_fr, text_en, is_correct, why_fr, why_en) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  question.choices.forEach((choice, index) =>
    addChoice.run(questionId, index + 1, choice.text.fr, choice.text.en, choice.correct ? 1 : 0, choice.why?.fr ?? '', choice.why?.en ?? ''),
  );
  if (question.answer !== null) {
    db.prepare('INSERT INTO free_answers (question_id, answer) VALUES (?, ?)').run(questionId, question.answer);
  }
  const addHint = db.prepare('INSERT INTO hints (question_id, position, text_fr, text_en) VALUES (?, ?, ?, ?)');
  question.hints.forEach((hint, index) => addHint.run(questionId, index + 1, hint.fr, hint.en));
}

/** Crée (id absent) ou remplace (id fourni) une question. À appeler dans une transaction. */
function writeQuestion(
  db: Db,
  categoryId: number,
  levelId: number,
  question: QuestionInput,
  source: Source,
  id: number | null,
): number {
  const at = now();
  let questionId: number;
  if (id === null) {
    const info = db
      .prepare(
        `INSERT INTO questions (category_id, level_id, type, text_fr, text_en, explanation_fr,
                                explanation_en, enabled, source, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        categoryId,
        levelId,
        question.type,
        question.text.fr,
        question.text.en,
        question.explanation.fr,
        question.explanation.en,
        question.enabled ? 1 : 0,
        source,
        at,
        at,
      );
    questionId = Number(info.lastInsertRowid);
  } else {
    db.prepare(
      `UPDATE questions SET category_id = ?, level_id = ?, type = ?, text_fr = ?, text_en = ?,
                            explanation_fr = ?, explanation_en = ?, enabled = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      categoryId,
      levelId,
      question.type,
      question.text.fr,
      question.text.en,
      question.explanation.fr,
      question.explanation.en,
      question.enabled ? 1 : 0,
      at,
      id,
    );
    questionId = id;
  }
  writeQuestionParts(db, questionId, question);
  return questionId;
}

export function levelIdOf(db: Db, slug: string): number | null {
  const row = db.prepare('SELECT id FROM levels WHERE slug = ?').get(slug) as { id: number } | undefined;
  return row?.id ?? null;
}

export interface ImportReport {
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly errors: string[];
  readonly errorCount: number;
  readonly categoriesCreated: number;
  readonly levelsCreated: number;
  readonly questionsCreated: number;
  readonly questionsUpdated: number;
}

class Rollback extends Error {}

/**
 * Importe des documents bruts (issus de parseContent).
 * Tout ou rien : à la moindre erreur, rien n'est enregistré.
 * Une question déjà présente (même catégorie, niveau, type et énoncé français) est mise à jour.
 * dryRun : contrôle et compte, sans rien enregistrer.
 */
export function importDocuments(
  db: Db,
  rawDocuments: readonly unknown[],
  options: { source: Source; dryRun: boolean },
): ImportReport {
  const errors: Errors = [];
  const documents: ContentDoc[] = [];
  rawDocuments.forEach((raw, index) => {
    const path = rawDocuments.length === 1 ? 'document' : `document ${index + 1}`;
    const document = validateDocument(raw, path, errors);
    if (document !== null) documents.push(document);
  });

  const counts = { categoriesCreated: 0, levelsCreated: 0, questionsCreated: 0, questionsUpdated: 0 };
  const report = (ok: boolean): ImportReport => ({
    ok,
    dryRun: options.dryRun,
    errors: errors.slice(0, LIMITS.errorsShown),
    errorCount: errors.length,
    ...counts,
  });
  if (errors.length > 0) return report(false);

  const apply = db.transaction(() => {
    documents.forEach((document, index) => {
      const path = documents.length === 1 ? 'document' : `document ${index + 1}`;

      // Catégorie : créée si absente, noms mis à jour s'ils sont fournis.
      let category = db.prepare('SELECT id FROM categories WHERE slug = ?').get(document.category.slug) as
        | { id: number }
        | undefined;
      if (category === undefined) {
        if (document.category.name === null) {
          errors.push(`${path}.category.name : obligatoire pour une nouvelle catégorie`);
          return;
        }
        const position = db.prepare('SELECT COALESCE(MAX(position), 0) + 1 AS p FROM categories').get() as { p: number };
        const info = db
          .prepare('INSERT INTO categories (slug, name_fr, name_en, position) VALUES (?, ?, ?, ?)')
          .run(document.category.slug, document.category.name.fr, document.category.name.en, position.p);
        category = { id: Number(info.lastInsertRowid) };
        counts.categoriesCreated += 1;
      } else if (document.category.name !== null) {
        db.prepare('UPDATE categories SET name_fr = ?, name_en = ? WHERE id = ?').run(
          document.category.name.fr,
          document.category.name.en,
          category.id,
        );
      }

      // Niveaux : un niveau existant n'est jamais modifié par un import.
      document.levels.forEach((level, levelIndex) => {
        if (levelIdOf(db, level.slug) !== null) return;
        const levelPath = `${path}.levels[${levelIndex + 1}]`;
        if (
          level.name === null ||
          level.rank === null ||
          level.multiplier === null ||
          level.maxHints === null ||
          level.seconds === null
        ) {
          errors.push(
            `${levelPath} : nouveau niveau « ${level.slug} », il faut name, rank, multiplier, max_hints et seconds_per_question`,
          );
          return;
        }
        if (db.prepare('SELECT 1 FROM levels WHERE rank = ?').get(level.rank) !== undefined) {
          errors.push(`${levelPath}.rank : le rang ${level.rank} est déjà pris`);
          return;
        }
        db.prepare(
          `INSERT INTO levels (slug, name_fr, name_en, rank, multiplier, max_hints, seconds_per_question)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(level.slug, level.name.fr, level.name.en, level.rank, level.multiplier, level.maxHints, level.seconds);
        counts.levelsCreated += 1;
      });

      const findExisting = db.prepare(
        'SELECT id FROM questions WHERE category_id = ? AND level_id = ? AND type = ? AND text_fr = ?',
      );
      document.questions.forEach((question, questionIndex) => {
        const levelId = levelIdOf(db, question.level);
        if (levelId === null) {
          errors.push(`${path}.questions[${questionIndex + 1}].level : niveau inconnu « ${question.level} »`);
          return;
        }
        const existing = findExisting.get(category.id, levelId, question.type, question.text.fr) as
          | { id: number }
          | undefined;
        writeQuestion(db, category.id, levelId, question, options.source, existing?.id ?? null);
        if (existing === undefined) counts.questionsCreated += 1;
        else counts.questionsUpdated += 1;
      });
    });
    // Erreur ou simple contrôle : tout ce qui vient d'être écrit est annulé.
    if (errors.length > 0 || options.dryRun) throw new Rollback();
  });

  try {
    apply.immediate();
  } catch (err) {
    if (!(err instanceof Rollback)) throw err;
  }
  return report(errors.length === 0);
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

interface QuestionRow {
  id: number;
  category_id: number;
  level_id: number;
  level_slug: string;
  type: 'qcm' | 'free';
  text_fr: string;
  text_en: string;
  explanation_fr: string;
  explanation_en: string;
  enabled: number;
}

function loadQuestion(db: Db, row: QuestionRow): QuestionInput {
  const choices = db
    .prepare('SELECT text_fr, text_en, is_correct, why_fr, why_en FROM choices WHERE question_id = ? ORDER BY position')
    .all(row.id) as Array<{ text_fr: string; text_en: string; is_correct: number; why_fr: string; why_en: string }>;
  const answer = db.prepare('SELECT answer FROM free_answers WHERE question_id = ?').get(row.id) as
    | { answer: string }
    | undefined;
  const hints = db
    .prepare('SELECT text_fr, text_en FROM hints WHERE question_id = ? ORDER BY position')
    .all(row.id) as Array<{ text_fr: string; text_en: string }>;
  return {
    level: row.level_slug,
    type: row.type,
    text: { fr: row.text_fr, en: row.text_en },
    explanation: { fr: row.explanation_fr, en: row.explanation_en },
    choices: choices.map((c) => ({
      text: { fr: c.text_fr, en: c.text_en },
      correct: c.is_correct === 1,
      ...(c.why_fr === '' ? {} : { why: { fr: c.why_fr, en: c.why_en === '' ? c.why_fr : c.why_en } }),
    })),
    answer: answer?.answer ?? null,
    hints: hints.map((h) => ({ fr: h.text_fr, en: h.text_en })),
    enabled: row.enabled === 1,
  };
}

const QUESTION_SELECT = `
  SELECT q.id, q.category_id, q.level_id, l.slug AS level_slug, q.type, q.text_fr, q.text_en,
         q.explanation_fr, q.explanation_en, q.enabled
  FROM questions q JOIN levels l ON l.id = q.level_id`;

/** Texte identique dans les deux langues : écrit en une seule chaîne. */
function compact(text: Bilingual): Bilingual | string {
  return text.fr === text.en ? text.fr : text;
}

/** Une question au format d'import, sans les champs vides ou par défaut. */
function toExport(question: QuestionInput): Record<string, unknown> {
  const out: Record<string, unknown> = { level: question.level, type: question.type, text: compact(question.text) };
  if (question.type === 'qcm') {
    out['choices'] = question.choices.map((c) => ({
      text: compact(c.text),
      ...(c.correct ? { correct: true } : {}),
      ...(c.why ? { why: compact(c.why) } : {}),
    }));
  } else {
    out['answer'] = question.answer;
  }
  if (question.hints.length > 0) out['hints'] = question.hints.map(compact);
  if (question.explanation.fr !== '') out['explanation'] = compact(question.explanation);
  if (!question.enabled) out['enabled'] = false;
  return out;
}

/** Documents au format d'import, pour une catégorie (slug) ou pour toutes (null). */
export function exportDocuments(db: Db, categorySlug: string | null): Array<Record<string, unknown>> {
  const categories = db
    .prepare(
      `SELECT id, slug, name_fr, name_en FROM categories
       WHERE (? IS NULL OR slug = ?) ORDER BY position, slug`,
    )
    .all(categorySlug, categorySlug) as Array<{ id: number; slug: string; name_fr: string; name_en: string }>;
  return categories.map((category) => {
    const rows = db
      .prepare(`${QUESTION_SELECT} WHERE q.category_id = ? ORDER BY l.rank, q.id`)
      .all(category.id) as QuestionRow[];
    // Les niveaux utilisés sont décrits en entier : le fichier se suffit à lui-même.
    // À l'import, un niveau qui existe déjà n'est pas modifié.
    const levels = db
      .prepare(
        `SELECT slug, name_fr, name_en, rank, multiplier, max_hints, seconds_per_question FROM levels
         WHERE id IN (SELECT level_id FROM questions WHERE category_id = ?) ORDER BY rank`,
      )
      .all(category.id) as Array<Omit<LevelRow, 'id' | 'questions'>>;
    return {
      category: { slug: category.slug, name: { fr: category.name_fr, en: category.name_en } },
      ...(levels.length === 0
        ? {}
        : {
            levels: levels.map((level) => ({
              slug: level.slug,
              name: compact({ fr: level.name_fr, en: level.name_en }),
              rank: level.rank,
              multiplier: level.multiplier,
              max_hints: level.max_hints,
              seconds_per_question: level.seconds_per_question,
            })),
          }),
      questions: rows.map((row) => toExport(loadQuestion(db, row))),
    };
  });
}

export function toYaml(documents: ReadonlyArray<Record<string, unknown>>): string {
  return documents.map((document) => stringify(document, { lineWidth: 0 })).join('---\n');
}

/**
 * Lit une seule valeur YAML ou JSON (champ de formulaire de la console). Mêmes protections
 * que pour un fichier : pas d'alias, pas de clé en double. Texte vide : undefined.
 */
export function parseValue(text: string): unknown {
  if (text.trim() === '') return undefined;
  if (text.length > 300_000) throw new ContentError('Texte trop long.');
  let documents;
  try {
    documents = parseAllDocuments(text, { uniqueKeys: true, strict: true, version: '1.2' });
  } catch (err) {
    throw new ContentError(`texte illisible : ${(err as Error).message.split('\n')[0]}`);
  }
  const document = documents[0];
  if (document === undefined || documents.length > 1) throw new ContentError('une seule valeur attendue (pas de « --- »)');
  const problem = document.errors[0];
  if (problem !== undefined) throw new ContentError(`texte illisible : ${problem.message.split('\n')[0]}`);
  try {
    return document.toJS({ maxAliasCount: 0 }) as unknown;
  } catch {
    throw new ContentError('les alias YAML (&nom, *nom) ne sont pas acceptés');
  }
}

/** Écrit une valeur en YAML (pour l'afficher dans un champ de formulaire). */
export function valueToYaml(value: unknown): string {
  return stringify(value, { lineWidth: 0 });
}

export function toJson(documents: ReadonlyArray<Record<string, unknown>>): string {
  return `${JSON.stringify(documents, null, 2)}\n`;
}

// ---------------------------------------------------------------------------
// Console admin : questions
// ---------------------------------------------------------------------------

export interface StoredQuestion extends QuestionInput {
  readonly id: number;
  readonly categoryId: number;
}

export function getQuestion(db: Db, id: number): StoredQuestion | null {
  const row = db.prepare(`${QUESTION_SELECT} WHERE q.id = ?`).get(id) as QuestionRow | undefined;
  return row === undefined ? null : { ...loadQuestion(db, row), id: row.id, categoryId: row.category_id };
}

export type SaveResult = { readonly ok: true; readonly id: number } | { readonly ok: false; readonly errors: string[] };

/** Crée ou modifie une question depuis le formulaire de la console. raw est au format d'import. */
export function saveQuestion(db: Db, categoryId: number, raw: unknown, id: number | null): SaveResult {
  const errors: Errors = [];
  const question = validateQuestion(raw, 'question', errors);
  if (question === null) return { ok: false, errors };
  const levelId = levelIdOf(db, question.level);
  if (levelId === null) return { ok: false, errors: ['question.level : niveau inconnu'] };
  if (db.prepare('SELECT 1 FROM categories WHERE id = ?').get(categoryId) === undefined) {
    return { ok: false, errors: ['catégorie inconnue'] };
  }
  const save = db.transaction(() => writeQuestion(db, categoryId, levelId, question, 'admin', id));
  return { ok: true, id: save.immediate() };
}

export function deleteQuestion(db: Db, id: number): boolean {
  return db.prepare('DELETE FROM questions WHERE id = ?').run(id).changes === 1;
}

export interface QuestionFilter {
  readonly categoryId: number | null;
  readonly levelId: number | null;
  readonly search: string | null;
}

export interface QuestionListItem {
  readonly id: number;
  readonly category: string;
  readonly level: string;
  readonly type: string;
  readonly text: string;
  readonly enabled: boolean;
}

export const PAGE_SIZE = 50;

export function listQuestions(
  db: Db,
  filter: QuestionFilter,
  page: number,
): { items: QuestionListItem[]; hasNext: boolean } {
  // Recherche : les caractères spéciaux de LIKE (%, _) sont neutralisés.
  const like = filter.search === null ? null : `%${filter.search.replace(/[\\%_]/g, '\\$&')}%`;
  const rows = db
    .prepare(
      `SELECT q.id, c.name_fr AS category, l.name_fr AS level, q.type, q.text_fr AS text, q.enabled
       FROM questions q JOIN categories c ON c.id = q.category_id JOIN levels l ON l.id = q.level_id
       WHERE (? IS NULL OR q.category_id = ?) AND (? IS NULL OR q.level_id = ?)
         AND (? IS NULL OR q.text_fr LIKE ? ESCAPE '\\' OR q.text_en LIKE ? ESCAPE '\\')
       ORDER BY c.position, l.rank, q.id LIMIT ? OFFSET ?`,
    )
    .all(
      filter.categoryId,
      filter.categoryId,
      filter.levelId,
      filter.levelId,
      like,
      like,
      like,
      PAGE_SIZE + 1,
      (page - 1) * PAGE_SIZE,
    ) as Array<{ id: number; category: string; level: string; type: string; text: string; enabled: number }>;
  return {
    items: rows.slice(0, PAGE_SIZE).map((row) => ({ ...row, enabled: row.enabled === 1 })),
    hasNext: rows.length > PAGE_SIZE,
  };
}

// ---------------------------------------------------------------------------
// Console admin : catégories et niveaux
// ---------------------------------------------------------------------------

export interface CategoryRow {
  readonly id: number;
  readonly slug: string;
  readonly name_fr: string;
  readonly name_en: string;
  readonly position: number;
  readonly questions: number;
}

export function listCategories(db: Db): CategoryRow[] {
  return db
    .prepare(
      `SELECT c.*, (SELECT COUNT(*) FROM questions q WHERE q.category_id = c.id) AS questions
       FROM categories c ORDER BY c.position, c.slug`,
    )
    .all() as CategoryRow[];
}

export interface LevelRow {
  readonly id: number;
  readonly slug: string;
  readonly name_fr: string;
  readonly name_en: string;
  readonly rank: number;
  readonly multiplier: number;
  readonly max_hints: number;
  readonly seconds_per_question: number;
  /** Couleur du bouton du niveau sur la page de réglages (#RRGGBB). */
  readonly color: string;
  /** Points qu'un compte doit avoir pour choisir ce niveau (0 = toujours ouvert). */
  readonly unlock_points: number;
  readonly questions: number;
}

export function listLevels(db: Db): LevelRow[] {
  return db
    .prepare(
      `SELECT l.*, (SELECT COUNT(*) FROM questions q WHERE q.level_id = l.id) AS questions
       FROM levels l ORDER BY l.rank`,
    )
    .all() as LevelRow[];
}

/** Nombre de questions par catégorie et par niveau (tableau de suivi). */
export function questionCounts(db: Db): Map<string, number> {
  const rows = db
    .prepare('SELECT category_id, level_id, COUNT(*) AS n FROM questions GROUP BY category_id, level_id')
    .all() as Array<{ category_id: number; level_id: number; n: number }>;
  return new Map(rows.map((row) => [`${row.category_id}:${row.level_id}`, row.n]));
}

export type EditResult = { readonly ok: true } | { readonly ok: false; readonly errors: string[] };

function isConstraint(err: unknown, kind: 'UNIQUE' | 'FOREIGN'): boolean {
  const code = String((err as { code?: string }).code);
  if (kind === 'UNIQUE') return code === 'SQLITE_CONSTRAINT_UNIQUE';
  // Une clé étrangère « RESTRICT » est signalée par SQLite sous le code TRIGGER.
  return code === 'SQLITE_CONSTRAINT_FOREIGNKEY' || code === 'SQLITE_CONSTRAINT_TRIGGER';
}

export interface CategoryInput {
  slug: unknown;
  name: unknown;
  position: unknown;
}

/** Crée (id null) ou modifie une catégorie. L'identifiant court ne change pas après création. */
export function saveCategory(db: Db, input: CategoryInput, id: number | null): EditResult {
  const errors: Errors = [];
  const slug = id === null ? readSlug(input.slug, 'identifiant', errors) : null;
  const name = readBilingual(input.name, 'nom', LIMITS.name, errors);
  const position = readNumber(input.position, 'position', errors, { integer: true, min: 0, max: 10000 });
  if (errors.length > 0 || name === null || position === null) return { ok: false, errors };
  try {
    if (id === null) {
      db.prepare('INSERT INTO categories (slug, name_fr, name_en, position) VALUES (?, ?, ?, ?)').run(
        slug,
        name.fr,
        name.en,
        position,
      );
    } else {
      db.prepare('UPDATE categories SET name_fr = ?, name_en = ?, position = ? WHERE id = ?').run(
        name.fr,
        name.en,
        position,
        id,
      );
    }
    return { ok: true };
  } catch (err) {
    if (isConstraint(err, 'UNIQUE')) return { ok: false, errors: ['identifiant déjà utilisé'] };
    throw err;
  }
}

export interface LevelFormInput {
  slug: unknown;
  name: unknown;
  rank: unknown;
  multiplier: unknown;
  maxHints: unknown;
  seconds: unknown;
  color?: unknown;
  unlockPoints?: unknown;
}

const COLOR = /^#[0-9A-Fa-f]{6}$/;

function readColor(value: unknown, errors: Errors): string | null {
  if (typeof value === 'string' && COLOR.test(value.trim())) return value.trim().toUpperCase();
  errors.push('couleur : attendu #RRGGBB (ex. #FD5D5D)');
  return null;
}

export function saveLevel(db: Db, input: LevelFormInput, id: number | null): EditResult {
  const errors: Errors = [];
  const slug = id === null ? readSlug(input.slug, 'identifiant', errors) : null;
  const name = readBilingual(input.name, 'nom', LIMITS.name, errors);
  const rank = readNumber(input.rank, 'rang', errors, LEVEL_RULES.rank);
  const multiplier = readNumber(input.multiplier, 'multiplicateur', errors, LEVEL_RULES.multiplier);
  const maxHints = readNumber(input.maxHints, 'indices max', errors, LEVEL_RULES.maxHints);
  const seconds = readNumber(input.seconds, 'temps par question', errors, LEVEL_RULES.seconds);
  const current =
    id === null
      ? undefined
      : (db.prepare('SELECT color, unlock_points FROM levels WHERE id = ?').get(id) as
          | { color: string; unlock_points: number }
          | undefined);
  const color = input.color === undefined ? (current?.color ?? '#8C0000') : readColor(input.color, errors);
  const unlock =
    input.unlockPoints === undefined
      ? (current?.unlock_points ?? 0)
      : readNumber(input.unlockPoints, 'points pour débloquer', errors, { integer: true, min: 0, max: 1_000_000_000 });
  if (errors.length > 0 || name === null) return { ok: false, errors };
  try {
    if (id === null) {
      db.prepare(
        `INSERT INTO levels (slug, name_fr, name_en, rank, multiplier, max_hints, seconds_per_question, color, unlock_points)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(slug, name.fr, name.en, rank, multiplier, maxHints, seconds, color, unlock);
    } else {
      db.prepare(
        `UPDATE levels SET name_fr = ?, name_en = ?, rank = ?, multiplier = ?, max_hints = ?,
                           seconds_per_question = ?, color = ?, unlock_points = ? WHERE id = ?`,
      ).run(name.fr, name.en, rank, multiplier, maxHints, seconds, color, unlock, id);
    }
    return { ok: true };
  } catch (err) {
    if (isConstraint(err, 'UNIQUE')) return { ok: false, errors: ['identifiant ou rang déjà utilisé'] };
    throw err;
  }
}

/** Supprime une catégorie ou un niveau, seulement s'il ne contient aucune question. */
export function deleteTaxon(db: Db, table: 'categories' | 'levels', id: number): EditResult {
  try {
    const sql = table === 'categories' ? 'DELETE FROM categories WHERE id = ?' : 'DELETE FROM levels WHERE id = ?';
    db.prepare(sql).run(id);
    return { ok: true };
  } catch (err) {
    if (isConstraint(err, 'FOREIGN')) {
      return { ok: false, errors: ['suppression impossible : des questions ou des exercices y sont rattachés'] };
    }
    throw err;
  }
}
