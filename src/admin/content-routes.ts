// Console admin : questions, catégories, niveaux, import et export.
// Contrôle d'accès, réseau local et CSRF sont appliqués en amont (registerSecurity).

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { audit } from '../core/audit.js';
import {
  ContentError,
  deleteQuestion,
  deleteTaxon,
  exportDocuments,
  getQuestion,
  importDocuments,
  LIMITS,
  listCategories,
  listLevels,
  listQuestions,
  parseContent,
  questionCounts,
  saveCategory,
  saveLevel,
  saveQuestion,
  SLUG_PATTERN,
  toJson,
  toYaml,
  type ImportReport,
  type StoredQuestion,
} from '../core/content.js';
import type { Db } from '../core/db.js';
import type { UploadedFile } from '../core/multipart.js';
import type { Views } from '../core/views.js';

type Form = Record<string, unknown>;

const ID = '^[1-9][0-9]{0,8}$';
const idParams = { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: ID } } } as const;
const OPTIONAL_ID = '^([1-9][0-9]{0,8})?$';

const listSchema = {
  querystring: {
    type: 'object',
    properties: {
      category: { type: 'string', pattern: OPTIONAL_ID },
      level: { type: 'string', pattern: OPTIONAL_ID },
      q: { type: 'string', maxLength: 100 },
      page: { type: 'string', pattern: '^[1-9][0-9]{0,5}$' },
    },
  },
} as const;

const exportSchema = {
  querystring: {
    type: 'object',
    properties: {
      category: { type: 'string', pattern: `(${SLUG_PATTERN})|(^$)` },
      format: { type: 'string', enum: ['yaml', 'json'] },
    },
  },
} as const;

export const CHOICE_SLOTS = 8;
export const HINT_SLOTS = LIMITS.hints;

/** Valeur d'un champ de formulaire, ou chaîne vide s'il est absent ou répété. */
function field(form: Form, name: string): string {
  const value = form[name];
  return typeof value === 'string' ? value : '';
}

/** Nombre saisi dans un formulaire. NaN si ce n'est pas un nombre simple. */
function numberField(form: Form, name: string): number {
  const text = field(form, name).trim().replace(',', '.');
  return /^[0-9]{1,6}(\.[0-9]{1,3})?$/.test(text) ? Number(text) : Number.NaN;
}

function bilingual(form: Form, prefix: string): Record<string, string> {
  const fr = field(form, `${prefix}_fr`);
  const en = field(form, `${prefix}_en`);
  return en.trim() === '' ? { fr } : { fr, en };
}

/** Contenu du formulaire de question, tel qu'il est affiché. */
interface QuestionForm {
  categoryId: string;
  level: string;
  type: string;
  enabled: boolean;
  text_fr: string;
  text_en: string;
  explanation_fr: string;
  explanation_en: string;
  answer: string;
  choices: Array<{ fr: string; en: string; ok: boolean; why_fr: string; why_en: string }>;
  hints: Array<{ fr: string; en: string }>;
}

function emptyForm(): QuestionForm {
  return {
    categoryId: '',
    level: '',
    type: 'qcm',
    enabled: true,
    text_fr: '',
    text_en: '',
    explanation_fr: '',
    explanation_en: '',
    answer: '',
    choices: Array.from({ length: CHOICE_SLOTS }, () => ({ fr: '', en: '', ok: false, why_fr: '', why_en: '' })),
    hints: Array.from({ length: HINT_SLOTS }, () => ({ fr: '', en: '' })),
  };
}

function formFromStored(question: StoredQuestion): QuestionForm {
  const form = emptyForm();
  form.categoryId = String(question.categoryId);
  form.level = question.level;
  form.type = question.type;
  form.enabled = question.enabled;
  form.text_fr = question.text.fr;
  form.text_en = question.text.en;
  form.explanation_fr = question.explanation.fr;
  form.explanation_en = question.explanation.en;
  form.answer = question.answer ?? '';
  question.choices.slice(0, CHOICE_SLOTS).forEach((choice, index) => {
    form.choices[index] = { fr: choice.text.fr, en: choice.text.en, ok: choice.correct, why_fr: choice.why?.fr ?? '', why_en: choice.why?.en ?? '' };
  });
  question.hints.forEach((hint, index) => {
    form.hints[index] = { fr: hint.fr, en: hint.en };
  });
  return form;
}

function formFromBody(body: Form): QuestionForm {
  const form = emptyForm();
  form.categoryId = field(body, 'category');
  form.level = field(body, 'level');
  form.type = field(body, 'type');
  form.enabled = field(body, 'enabled') === '1';
  form.text_fr = field(body, 'text_fr');
  form.text_en = field(body, 'text_en');
  form.explanation_fr = field(body, 'explanation_fr');
  form.explanation_en = field(body, 'explanation_en');
  form.answer = field(body, 'answer');
  form.choices = form.choices.map((_, index) => ({
    fr: field(body, `choice_fr_${index + 1}`),
    en: field(body, `choice_en_${index + 1}`),
    ok: field(body, `choice_ok_${index + 1}`) === '1',
    why_fr: field(body, `choice_why_fr_${index + 1}`),
    why_en: field(body, `choice_why_en_${index + 1}`),
  }));
  form.hints = form.hints.map((_, index) => ({
    fr: field(body, `hint_fr_${index + 1}`),
    en: field(body, `hint_en_${index + 1}`),
  }));
  return form;
}

/** Convertit le formulaire au format d'import, pour passer par la même validation. */
function rawFromBody(body: Form): Record<string, unknown> {
  const type = field(body, 'type');
  const raw: Record<string, unknown> = {
    level: field(body, 'level'),
    type,
    text: bilingual(body, 'text'),
    enabled: field(body, 'enabled') === '1',
  };
  if (field(body, 'explanation_fr').trim() !== '') raw['explanation'] = bilingual(body, 'explanation');
  const hints = [];
  for (let i = 1; i <= HINT_SLOTS; i++) {
    if (field(body, `hint_fr_${i}`).trim() !== '') hints.push(hintAt(body, i));
  }
  if (hints.length > 0) raw['hints'] = hints;
  if (type === 'qcm') {
    const choices = [];
    for (let i = 1; i <= CHOICE_SLOTS; i++) {
      if (field(body, `choice_fr_${i}`).trim() === '') continue;
      const en = field(body, `choice_en_${i}`);
      const fr = field(body, `choice_fr_${i}`);
      const whyFr = field(body, `choice_why_fr_${i}`);
      const whyEn = field(body, `choice_why_en_${i}`);
      choices.push({
        text: en.trim() === '' ? { fr } : { fr, en },
        correct: field(body, `choice_ok_${i}`) === '1',
        ...(whyFr.trim() === '' ? {} : { why: whyEn.trim() === '' ? { fr: whyFr } : { fr: whyFr, en: whyEn } }),
      });
    }
    raw['choices'] = choices;
  } else {
    raw['answer'] = field(body, 'answer');
  }
  return raw;
}

function hintAt(body: Form, index: number): Record<string, string> {
  const fr = field(body, `hint_fr_${index}`);
  const en = field(body, `hint_en_${index}`);
  return en.trim() === '' ? { fr } : { fr, en };
}

export function registerContentRoutes(app: FastifyInstance, db: Db, views: Views): void {
  const csrf = (request: FastifyRequest): string => request.session?.data.csrf ?? '';
  const log = (request: FastifyRequest, action: string, detail: string): void =>
    audit(db, {
      scope: 'admin',
      action,
      actorId: request.user?.id ?? null,
      actorName: request.user?.username ?? null,
      ip: request.ip,
      detail,
    });
  const notFound = { error: 'Page introuvable' };

  // --- Questions ---

  app.get<{ Querystring: { category?: string; level?: string; q?: string; page?: string } }>(
    '/content',
    { schema: listSchema },
    (request, reply) => {
      const query = request.query;
      const categories = listCategories(db);
      const levels = listLevels(db);
      const counts = questionCounts(db);
      const search = (query.q ?? '').trim();
      const page = Number(query.page ?? '1');
      const list = listQuestions(
        db,
        {
          categoryId: query.category ? Number(query.category) : null,
          levelId: query.level ? Number(query.level) : null,
          search: search === '' ? null : search,
        },
        page,
      );
      const params = new URLSearchParams();
      if (query.category) params.set('category', query.category);
      if (query.level) params.set('level', query.level);
      if (search !== '') params.set('q', search);
      return views.send(reply, 'admin/content', {
        title: 'Questions',
        categories,
        levels,
        matrix: categories.map((category) => ({
          name: category.name_fr,
          cells: levels.map((level) => counts.get(`${category.id}:${level.id}`) ?? 0),
          total: category.questions,
        })),
        filter: { category: query.category ?? '', level: query.level ?? '', q: search },
        items: list.items,
        page,
        hasNext: list.hasNext,
        query: params.toString(),
      });
    },
  );

  const questionPage = (request: FastifyRequest, id: number | null, form: QuestionForm, errors: string[]) => ({
    title: id === null ? 'Nouvelle question' : `Question ${id}`,
    csrf: csrf(request),
    id,
    form,
    errors,
    categories: listCategories(db),
    levels: listLevels(db),
  });

  app.get('/content/new', (request, reply) =>
    views.send(reply, 'admin/question', questionPage(request, null, emptyForm(), [])),
  );

  app.get<{ Params: { id: string } }>('/content/:id', { schema: { params: idParams } }, (request, reply) => {
    const question = getQuestion(db, Number(request.params.id));
    if (question === null) return reply.code(404).send(notFound);
    return views.send(reply, 'admin/question', questionPage(request, question.id, formFromStored(question), []));
  });

  const save = (request: FastifyRequest, id: number | null) => {
    const body = (request.body ?? {}) as Form;
    const categoryId = /^[1-9][0-9]{0,8}$/.test(field(body, 'category')) ? Number(field(body, 'category')) : 0;
    return saveQuestion(db, categoryId, rawFromBody(body), id);
  };

  app.post('/content/new', (request, reply) => {
    const result = save(request, null);
    if (!result.ok) {
      const page = questionPage(request, null, formFromBody((request.body ?? {}) as Form), result.errors);
      return views.send(reply.code(400), 'admin/question', page);
    }
    log(request, 'question_created', `question ${result.id}`);
    return reply.redirect(`/content/${result.id}`, 303);
  });

  app.post<{ Params: { id: string } }>('/content/:id', { schema: { params: idParams } }, (request, reply) => {
    const id = Number(request.params.id);
    if (getQuestion(db, id) === null) return reply.code(404).send(notFound);
    const body = (request.body ?? {}) as Form;
    if (field(body, 'action') === 'delete') {
      deleteQuestion(db, id);
      log(request, 'question_deleted', `question ${id}`);
      return reply.redirect('/content', 303);
    }
    const result = save(request, id);
    if (!result.ok) {
      const page = questionPage(request, id, formFromBody(body), result.errors);
      return views.send(reply.code(400), 'admin/question', page);
    }
    log(request, 'question_updated', `question ${id}`);
    return reply.redirect(`/content/${id}`, 303);
  });

  // --- Import et export ---

  const importPage = (request: FastifyRequest, report: ImportReport | null, error: string | null, filename = '') => ({
    title: 'Import',
    csrf: csrf(request),
    categories: listCategories(db),
    report,
    error,
    filename,
  });

  app.get('/content/import', (request, reply) =>
    views.send(reply, 'admin/import', importPage(request, null, null)),
  );

  app.post('/content/import', { bodyLimit: LIMITS.fileBytes + 64 * 1024 }, (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const file = body['file'] as UploadedFile | string | undefined;
    if (typeof file !== 'object' || file === null || file.content.trim() === '') {
      return views.send(reply.code(400), 'admin/import', importPage(request, null, 'Aucun fichier envoyé.'));
    }
    const dryRun = body['dry_run'] === '1';
    let report: ImportReport;
    try {
      report = importDocuments(db, parseContent(file.content), { source: 'import', dryRun });
    } catch (err) {
      if (!(err instanceof ContentError)) throw err;
      return views.send(reply.code(400), 'admin/import', importPage(request, null, err.message, file.filename));
    }
    if (report.ok && !dryRun) {
      log(
        request,
        'content_import',
        `${file.filename} : ${report.questionsCreated} créées, ${report.questionsUpdated} mises à jour`,
      );
    }
    return views.send(reply.code(report.ok ? 200 : 400), 'admin/import', importPage(request, report, null, file.filename));
  });

  app.get<{ Querystring: { category?: string; format?: string } }>(
    '/content/export',
    { schema: exportSchema },
    (request, reply) => {
      const slug = request.query.category ? request.query.category : null;
      const json = request.query.format === 'json';
      const documents = exportDocuments(db, slug);
      if (slug !== null && documents.length === 0) return reply.code(404).send(notFound);
      log(request, 'content_export', slug ?? 'tout');
      return reply
        .header('Content-Disposition', `attachment; filename="trainux-${slug ?? 'tout'}.${json ? 'json' : 'yaml'}"`)
        .type(json ? 'application/json; charset=utf-8' : 'text/yaml; charset=utf-8')
        .send(json ? toJson(documents) : toYaml(documents));
    },
  );

  // --- Catégories ---

  const categoriesPage = (request: FastifyRequest, errors: string[]) => ({
    title: 'Catégories',
    csrf: csrf(request),
    categories: listCategories(db),
    errors,
  });

  const categoryInput = (body: Form) => ({
    slug: field(body, 'slug'),
    name: bilingual(body, 'name'),
    position: numberField(body, 'position'),
  });

  app.get('/categories', (request, reply) => views.send(reply, 'admin/categories', categoriesPage(request, [])));

  app.post('/categories', (request, reply) => {
    const body = (request.body ?? {}) as Form;
    const result = saveCategory(db, categoryInput(body), null);
    if (!result.ok) return views.send(reply.code(400), 'admin/categories', categoriesPage(request, result.errors));
    log(request, 'category_created', field(body, 'slug'));
    return reply.redirect('/categories', 303);
  });

  const categoryPage = (request: FastifyRequest, id: number, errors: string[]) => {
    const category = listCategories(db).find((item) => item.id === id);
    return category === undefined ? null : { title: category.name_fr, csrf: csrf(request), category, errors };
  };

  app.get<{ Params: { id: string } }>('/categories/:id', { schema: { params: idParams } }, (request, reply) => {
    const page = categoryPage(request, Number(request.params.id), []);
    return page === null ? reply.code(404).send(notFound) : views.send(reply, 'admin/category', page);
  });

  app.post<{ Params: { id: string } }>('/categories/:id', { schema: { params: idParams } }, (request, reply) => {
    const id = Number(request.params.id);
    const current = categoryPage(request, id, []);
    if (current === null) return reply.code(404).send(notFound);
    const body = (request.body ?? {}) as Form;
    const remove = field(body, 'action') === 'delete';
    const result = remove ? deleteTaxon(db, 'categories', id) : saveCategory(db, categoryInput(body), id);
    if (!result.ok) {
      return views.send(reply.code(400), 'admin/category', { ...current, errors: result.errors });
    }
    log(request, remove ? 'category_deleted' : 'category_updated', current.category.slug);
    return reply.redirect('/categories', 303);
  });

  // --- Niveaux ---

  const levelsPage = (request: FastifyRequest, errors: string[]) => ({
    title: 'Niveaux',
    csrf: csrf(request),
    levels: listLevels(db),
    errors,
  });

  const levelInput = (body: Form) => ({
    slug: field(body, 'slug'),
    name: bilingual(body, 'name'),
    rank: numberField(body, 'rank'),
    multiplier: numberField(body, 'multiplier'),
    maxHints: numberField(body, 'max_hints'),
    seconds: numberField(body, 'seconds'),
    // Champs ajoutés en 0.2.0 : absents, le niveau garde ses valeurs par défaut.
    color: field(body, 'color') === '' ? undefined : field(body, 'color'),
    unlockPoints: field(body, 'unlock_points') === '' ? undefined : numberField(body, 'unlock_points'),
  });

  app.get('/levels', (request, reply) => views.send(reply, 'admin/levels', levelsPage(request, [])));

  app.post('/levels', (request, reply) => {
    const body = (request.body ?? {}) as Form;
    const result = saveLevel(db, levelInput(body), null);
    if (!result.ok) return views.send(reply.code(400), 'admin/levels', levelsPage(request, result.errors));
    log(request, 'level_created', field(body, 'slug'));
    return reply.redirect('/levels', 303);
  });

  const levelPage = (request: FastifyRequest, id: number, errors: string[]) => {
    const level = listLevels(db).find((item) => item.id === id);
    return level === undefined ? null : { title: level.name_fr, csrf: csrf(request), level, errors };
  };

  app.get<{ Params: { id: string } }>('/levels/:id', { schema: { params: idParams } }, (request, reply) => {
    const page = levelPage(request, Number(request.params.id), []);
    return page === null ? reply.code(404).send(notFound) : views.send(reply, 'admin/level', page);
  });

  app.post<{ Params: { id: string } }>('/levels/:id', { schema: { params: idParams } }, (request, reply) => {
    const id = Number(request.params.id);
    const current = levelPage(request, id, []);
    if (current === null) return reply.code(404).send(notFound);
    const body = (request.body ?? {}) as Form;
    const remove = field(body, 'action') === 'delete';
    const result = remove ? deleteTaxon(db, 'levels', id) : saveLevel(db, levelInput(body), id);
    if (!result.ok) {
      return views.send(reply.code(400), 'admin/level', { ...current, errors: result.errors });
    }
    log(request, remove ? 'level_deleted' : 'level_updated', current.level.slug);
    return reply.redirect('/levels', 303);
  });
}
