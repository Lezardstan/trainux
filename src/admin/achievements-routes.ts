// Console admin : succès (liste, création, modification, import, export).

import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  deleteAchievement,
  exportAchievements,
  formatParams,
  importAchievements,
  listAchievements,
  parseParamsText,
  saveAchievement,
} from '../core/achievements/engine.js';
import { RULES } from '../core/achievements/registry.js';
import { audit } from '../core/audit.js';
import { ContentError, LIMITS, parseContent } from '../core/content.js';
import type { Db } from '../core/db.js';
import type { UploadedFile } from '../core/multipart.js';
import type { Views } from '../core/views.js';

type Form = Record<string, unknown>;
const idParams = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', pattern: '^[1-9][0-9]{0,8}$' } },
} as const;

function field(form: Form, name: string): string {
  const value = form[name];
  return typeof value === 'string' ? value : '';
}

/** Convertit le formulaire au format d'import, pour passer par la même validation. */
function rawFromForm(form: Form, slug: string): Record<string, unknown> {
  return {
    slug,
    name: { fr: field(form, 'name_fr'), en: field(form, 'name_en') },
    description: { fr: field(form, 'description_fr'), en: field(form, 'description_en') },
    rule: field(form, 'rule'),
    // Forme invalide : on transmet une valeur qui sera refusée avec un message clair.
    params: parseParamsText(field(form, 'params')) ?? 'invalide',
    hidden: field(form, 'hidden') === '1',
    enabled: field(form, 'enabled') === '1',
  };
}

export function registerAchievementRoutes(app: FastifyInstance, db: Db, views: Views): void {
  const log = (request: FastifyRequest, action: string, detail: string): void =>
    audit(db, {
      scope: 'admin',
      action,
      actorId: request.user?.id ?? null,
      actorName: request.user?.username ?? null,
      ip: request.ip,
      detail,
    });
  const rules = [...RULES.values()].map((rule) => ({
    name: rule.name,
    label: rule.label,
    params: Object.entries(rule.params)
      .map(([key, spec]) => `${key} (${spec.label}, ${spec.min} à ${spec.max})`)
      .join(' ; '),
  }));

  const listPage = (request: FastifyRequest, errors: string[], message: string | null = null) => ({
    title: 'Succès',
    csrf: request.session?.data.csrf ?? '',
    errors,
    message,
    rules,
    items: listAchievements(db).map((item) => ({ ...item, paramsText: formatParams(item.params) })),
  });

  app.get('/achievements', (request, reply) => views.send(reply, 'admin/achievements', listPage(request, [])));

  app.post('/achievements', (request, reply) => {
    const body = (request.body ?? {}) as Form;
    const result = saveAchievement(db, rawFromForm(body, field(body, 'slug')), null);
    if (!result.ok) return views.send(reply.code(400), 'admin/achievements', listPage(request, result.errors));
    log(request, 'achievement_created', field(body, 'slug'));
    return reply.redirect('/achievements', 303);
  });

  app.get('/achievements/export', (request, reply) => {
    log(request, 'achievements_export', '');
    return reply
      .header('Content-Disposition', 'attachment; filename="trainux-succes.json"')
      .type('application/json; charset=utf-8')
      .send(`${JSON.stringify(exportAchievements(db), null, 2)}\n`);
  });

  app.post('/achievements/import', { bodyLimit: LIMITS.fileBytes + 64 * 1024 }, (request, reply) => {
    const file = ((request.body ?? {}) as Record<string, unknown>)['file'] as UploadedFile | string | undefined;
    const refuse = (errors: string[]) => views.send(reply.code(400), 'admin/achievements', listPage(request, errors));
    if (typeof file !== 'object' || file === null || file.content.trim() === '') return refuse(['Aucun fichier envoyé.']);
    let documents: unknown[];
    try {
      documents = parseContent(file.content);
    } catch (err) {
      if (!(err instanceof ContentError)) throw err;
      return refuse([err.message]);
    }
    const document = documents[0] as Record<string, unknown> | null;
    if (documents.length !== 1 || typeof document !== 'object' || document === null) {
      return refuse(['Un seul document attendu, de la forme « achievements: [...] ».']);
    }
    const report = importAchievements(db, document['achievements']);
    if (!report.ok) return refuse(report.errors);
    log(request, 'achievements_import', `${file.filename} : ${report.created} créés, ${report.updated} mis à jour`);
    return views.send(
      reply,
      'admin/achievements',
      listPage(request, [], `Import terminé : ${report.created} créé(s), ${report.updated} mis à jour.`),
    );
  });

  const editPage = (request: FastifyRequest, id: number, errors: string[]) => {
    const item = listAchievements(db).find((entry) => entry.id === id);
    return item === undefined
      ? null
      : {
          title: item.name.fr,
          csrf: request.session?.data.csrf ?? '',
          errors,
          rules,
          item: { ...item, paramsText: formatParams(item.params) },
        };
  };

  app.get<{ Params: { id: string } }>('/achievements/:id', { schema: { params: idParams } }, (request, reply) => {
    const page = editPage(request, Number(request.params.id), []);
    return page === null ? reply.code(404).send({ error: 'Page introuvable' }) : views.send(reply, 'admin/achievement', page);
  });

  app.post<{ Params: { id: string } }>('/achievements/:id', { schema: { params: idParams } }, (request, reply) => {
    const id = Number(request.params.id);
    const page = editPage(request, id, []);
    if (page === null) return reply.code(404).send({ error: 'Page introuvable' });
    const body = (request.body ?? {}) as Form;
    if (field(body, 'action') === 'delete') {
      deleteAchievement(db, id);
      log(request, 'achievement_deleted', page.item.slug);
      return reply.redirect('/achievements', 303);
    }
    const result = saveAchievement(db, rawFromForm(body, page.item.slug), id);
    if (!result.ok) return views.send(reply.code(400), 'admin/achievement', { ...page, errors: result.errors });
    log(request, 'achievement_updated', page.item.slug);
    return reply.redirect('/achievements', 303);
  });
}
