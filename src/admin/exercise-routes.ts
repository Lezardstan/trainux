// Console admin : exercices du Test live (terminal simulé).
// Contrôle d'accès, réseau local et CSRF sont appliqués en amont (registerSecurity).

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { audit } from '../core/audit.js';
import { ContentError, LIMITS, listCategories, listLevels, parseContent, parseValue, SLUG_PATTERN, toJson, toYaml, valueToYaml } from '../core/content.js';
import type { Db } from '../core/db.js';
import {
  deleteExercise,
  exerciseCounts,
  exerciseToRaw,
  exportExercises,
  EXERCISE_LIMITS,
  getExercise,
  importExercises,
  listExercises,
  saveExercise,
  type ExerciseReport,
  type StoredExercise,
} from '../core/exercises.js';
import type { UploadedFile } from '../core/multipart.js';
import type { Views } from '../core/views.js';

type Form = Record<string, unknown>;

const ID = '^[1-9][0-9]{0,8}$';
const OPTIONAL_ID = '^([1-9][0-9]{0,8})?$';
const idParams = { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: ID } } } as const;
const listSchema = {
  querystring: { type: 'object', properties: { category: { type: 'string', pattern: OPTIONAL_ID }, level: { type: 'string', pattern: OPTIONAL_ID } } },
} as const;
const exportSchema = {
  querystring: {
    type: 'object',
    properties: { category: { type: 'string', pattern: `(${SLUG_PATTERN})|(^$)` }, format: { type: 'string', enum: ['yaml', 'json'] } },
  },
} as const;

export const EXERCISE_HINT_SLOTS = EXERCISE_LIMITS.hints;

function field(form: Form, name: string): string {
  const value = form[name];
  return typeof value === 'string' ? value : '';
}

/** Contenu du formulaire d'exercice, tel qu'il est affiché. */
interface ExerciseForm {
  slug: string;
  category: string;
  level: string;
  enabled: boolean;
  title_fr: string;
  title_en: string;
  statement_fr: string;
  statement_en: string;
  setup: string;
  checks: string;
  solution: string;
  hints: Array<{ fr: string; en: string }>;
}

function emptyForm(): ExerciseForm {
  return {
    slug: '', category: '', level: '', enabled: true, title_fr: '', title_en: '', statement_fr: '', statement_en: '',
    setup: '', checks: '- type: exists\n  path: /home/eleve/exemple\n', solution: '',
    hints: Array.from({ length: EXERCISE_HINT_SLOTS }, () => ({ fr: '', en: '' })),
  };
}

function formFromStored(exercise: StoredExercise): ExerciseForm {
  const raw = exerciseToRaw(exercise);
  const form = emptyForm();
  form.slug = exercise.slug;
  form.category = exercise.category;
  form.level = exercise.level;
  form.enabled = exercise.enabled;
  form.title_fr = exercise.title.fr;
  form.title_en = exercise.title.en;
  form.statement_fr = exercise.statement.fr;
  form.statement_en = exercise.statement.en;
  form.setup = raw['setup'] === undefined ? '' : valueToYaml(raw['setup']);
  form.checks = valueToYaml(raw['checks']);
  form.solution = exercise.solution.join('\n');
  exercise.hints.forEach((hint, index) => {
    form.hints[index] = { fr: hint.fr, en: hint.en };
  });
  return form;
}

function formFromBody(body: Form): ExerciseForm {
  const form = emptyForm();
  for (const key of ['slug', 'category', 'level', 'title_fr', 'title_en', 'statement_fr', 'statement_en', 'setup', 'checks', 'solution'] as const) {
    form[key] = field(body, key);
  }
  form.enabled = field(body, 'enabled') === '1';
  form.hints = form.hints.map((_, index) => ({ fr: field(body, `hint_fr_${index + 1}`), en: field(body, `hint_en_${index + 1}`) }));
  return form;
}

function pair(fr: string, en: string): Record<string, string> {
  return en.trim() === '' ? { fr } : { fr, en };
}

/** Convertit le formulaire au format d'import, pour passer par les mêmes contrôles. */
function rawFromForm(form: ExerciseForm, errors: string[]): Record<string, unknown> {
  const yaml = (text: string, name: string): unknown => {
    try {
      return parseValue(text);
    } catch (err) {
      if (!(err instanceof ContentError)) throw err;
      errors.push(`${name} : ${err.message}`);
      return undefined;
    }
  };
  const raw: Record<string, unknown> = {
    slug: form.slug.trim(),
    category: form.category,
    level: form.level,
    title: pair(form.title_fr, form.title_en),
    statement: pair(form.statement_fr, form.statement_en),
    checks: yaml(form.checks, 'conditions'),
    solution: form.solution.split('\n').map((line) => line.trim()).filter((line) => line !== ''),
    enabled: form.enabled,
  };
  const setup = yaml(form.setup, 'état de départ');
  if (setup !== undefined) raw['setup'] = setup;
  const hints = form.hints.filter((hint) => hint.fr.trim() !== '').map((hint) => pair(hint.fr, hint.en));
  if (hints.length > 0) raw['hints'] = hints;
  return raw;
}

export function registerExerciseRoutes(app: FastifyInstance, db: Db, views: Views): void {
  const csrf = (request: FastifyRequest): string => request.session?.data.csrf ?? '';
  const log = (request: FastifyRequest, action: string, detail: string): void =>
    audit(db, { scope: 'admin', action, actorId: request.user?.id ?? null, actorName: request.user?.username ?? null, ip: request.ip, detail });
  const notFound = { error: 'Page introuvable' };

  app.get<{ Querystring: { category?: string; level?: string } }>('/exercises', { schema: listSchema }, (request, reply) => {
    const categories = listCategories(db);
    const levels = listLevels(db);
    const counts = exerciseCounts(db);
    const query = request.query;
    return views.send(reply, 'admin/exercises', {
      title: 'Exercices',
      categories,
      levels,
      matrix: categories.map((category) => {
        const cells = levels.map((level) => counts.get(`${category.id}:${level.id}`) ?? 0);
        return { name: category.name_fr, cells, total: cells.reduce((sum, n) => sum + n, 0) };
      }),
      filter: { category: query.category ?? '', level: query.level ?? '' },
      items: listExercises(db, { categoryId: query.category ? Number(query.category) : null, levelId: query.level ? Number(query.level) : null }),
    });
  });

  const page = (request: FastifyRequest, id: number | null, form: ExerciseForm, errors: string[]) => ({
    title: id === null ? 'Nouvel exercice' : `Exercice ${form.slug}`,
    csrf: csrf(request),
    id,
    form,
    errors,
    categories: listCategories(db),
    levels: listLevels(db),
  });

  app.get('/exercises/new', (request, reply) => views.send(reply, 'admin/exercise', page(request, null, emptyForm(), [])));

  app.get<{ Params: { id: string } }>('/exercises/:id', { schema: { params: idParams } }, (request, reply) => {
    const exercise = getExercise(db, Number(request.params.id));
    if (exercise === null) return reply.code(404).send(notFound);
    return views.send(reply, 'admin/exercise', page(request, exercise.id, formFromStored(exercise), []));
  });

  const save = (request: FastifyRequest, id: number | null) => {
    const form = formFromBody((request.body ?? {}) as Form);
    const errors: string[] = [];
    const raw = rawFromForm(form, errors);
    if (errors.length > 0) return { form, result: { ok: false as const, errors } };
    return { form, result: saveExercise(db, raw, id) };
  };

  app.post('/exercises/new', (request, reply) => {
    const { form, result } = save(request, null);
    if (!result.ok) return views.send(reply.code(400), 'admin/exercise', page(request, null, form, result.errors));
    log(request, 'exercise_created', form.slug.trim());
    return reply.redirect(`/exercises/${result.id}`, 303);
  });

  app.post<{ Params: { id: string } }>('/exercises/:id', { schema: { params: idParams } }, (request, reply) => {
    const id = Number(request.params.id);
    const current = db.prepare('SELECT slug FROM exercises WHERE id = ?').get(id) as { slug: string } | undefined;
    if (current === undefined) return reply.code(404).send(notFound);
    if (field((request.body ?? {}) as Form, 'action') === 'delete') {
      deleteExercise(db, id);
      log(request, 'exercise_deleted', current.slug);
      return reply.redirect('/exercises', 303);
    }
    const { form, result } = save(request, id);
    if (!result.ok) return views.send(reply.code(400), 'admin/exercise', page(request, id, form, result.errors));
    log(request, 'exercise_updated', form.slug.trim());
    return reply.redirect(`/exercises/${id}`, 303);
  });

  // --- Import et export ---

  const importPage = (request: FastifyRequest, report: ExerciseReport | null, error: string | null, filename = '') => ({
    title: 'Import des exercices',
    csrf: csrf(request),
    categories: listCategories(db),
    report,
    error,
    filename,
  });

  app.get('/exercises/import', (request, reply) => views.send(reply, 'admin/exercise-import', importPage(request, null, null)));

  app.post('/exercises/import', { bodyLimit: LIMITS.fileBytes + 64 * 1024 }, (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const file = body['file'] as UploadedFile | string | undefined;
    if (typeof file !== 'object' || file === null || file.content.trim() === '') {
      return views.send(reply.code(400), 'admin/exercise-import', importPage(request, null, 'Aucun fichier envoyé.'));
    }
    const dryRun = body['dry_run'] === '1';
    let report: ExerciseReport;
    try {
      report = importExercises(db, parseContent(file.content), { source: 'import', dryRun });
    } catch (err) {
      if (!(err instanceof ContentError)) throw err;
      return views.send(reply.code(400), 'admin/exercise-import', importPage(request, null, err.message, file.filename));
    }
    if (report.ok && !dryRun) log(request, 'exercise_import', `${file.filename} : ${report.created} créés, ${report.updated} mis à jour`);
    return views.send(reply.code(report.ok ? 200 : 400), 'admin/exercise-import', importPage(request, report, null, file.filename));
  });

  app.get<{ Querystring: { category?: string; format?: string } }>('/exercises/export', { schema: exportSchema }, (request, reply) => {
    const slug = request.query.category ? request.query.category : null;
    const json = request.query.format === 'json';
    const documents = exportExercises(db, slug);
    if (documents.length === 0) return reply.code(404).send(notFound);
    log(request, 'exercise_export', slug ?? 'tout');
    return reply
      .header('Content-Disposition', `attachment; filename="trainux-exercices-${slug ?? 'tout'}.${json ? 'json' : 'yaml'}"`)
      .type(json ? 'application/json; charset=utf-8' : 'text/yaml; charset=utf-8')
      .send(json ? toJson(documents) : toYaml(documents));
  });
}
