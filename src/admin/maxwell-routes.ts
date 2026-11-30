// Console admin : Maxwell (réglages, réactions, import et export). Chaque changement est
// inscrit au journal.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { audit } from '../core/audit.js';
import { ContentError, LIMITS, parseContent } from '../core/content.js';
import type { Db } from '../core/db.js';
import {
  deleteReaction,
  exportReactions,
  formatParams,
  importReactions,
  listReactions,
  parseParamsText,
  saveReaction,
} from '../core/maxwell/engine.js';
import { MAXWELL_RULES } from '../core/maxwell/registry.js';
import type { UploadedFile } from '../core/multipart.js';
import { getSettings, saveSettings, SETTING_SPECS, type SettingKey } from '../core/settings.js';
import type { Views } from '../core/views.js';

type Form = Record<string, unknown>;
const idParams = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', pattern: '^[1-9][0-9]{0,8}$' } },
} as const;

/** Réglages de Maxwell, aussi présents dans la page Paramètres. */
const MAXWELL_SETTINGS: readonly SettingKey[] = ['maxwell_quiz', 'maxwell_shell', 'maxwell_idle_lines', 'maxwell_repeat_max'];

function field(form: Form, name: string): string {
  const value = form[name];
  return typeof value === 'string' ? value : '';
}

/** Convertit le formulaire au format d'import, pour passer par la même validation. */
function rawFromForm(form: Form, slug: string): Record<string, unknown> {
  const en = field(form, 'text_en');
  const priority = field(form, 'priority').trim();
  return {
    slug,
    rule: field(form, 'rule'),
    // Forme invalide : on transmet une valeur qui sera refusée avec un message clair.
    params: parseParamsText(field(form, 'params')) ?? 'invalide',
    text: en.trim() === '' ? { fr: field(form, 'text_fr') } : { fr: field(form, 'text_fr'), en },
    ...(priority === '' ? {} : { priority: /^[0-9]{1,2}$/.test(priority) ? Number(priority) : -1 }),
    enabled: field(form, 'enabled') === '1',
  };
}

export function registerMaxwellAdminRoutes(app: FastifyInstance, db: Db, views: Views): void {
  const log = (request: FastifyRequest, action: string, detail: string): void =>
    audit(db, {
      scope: 'admin',
      action,
      actorId: request.user?.id ?? null,
      actorName: request.user?.username ?? null,
      ip: request.ip,
      detail,
    });

  const rules = [...MAXWELL_RULES.values()].map((rule) => ({
    name: rule.name,
    label: rule.label,
    tone: rule.tone === 'humour' ? 'humour' : 'pédagogique',
    priority: rule.priority,
    vars: rule.vars.map((name) => `{${name}}`).join(' '),
    params: Object.entries(rule.params)
      .map(([key, spec]) =>
        spec.type === 'int'
          ? `${key} (${spec.label}, ${spec.min} à ${spec.max}${spec.default === undefined ? '' : `, ${spec.default} par défaut`})`
          : spec.type === 'choice'
            ? `${key} (${spec.label} : ${spec.values.join(' | ')})`
            : `${key} (${spec.label}, une ou plusieurs avec + : ${spec.values.join(' + ')})`,
      )
      .join(' ; '),
  }));

  const settingsFields = () => {
    const settings = getSettings(db);
    return MAXWELL_SETTINGS.map((key) => ({ key, label: SETTING_SPECS[key].label, min: SETTING_SPECS[key].min, max: SETTING_SPECS[key].max, value: settings[key] }));
  };

  const listPage = (request: FastifyRequest, errors: string[], message: string | null = null) => ({
    title: 'Maxwell',
    csrf: request.session?.data.csrf ?? '',
    errors,
    message,
    rules,
    settings: settingsFields(),
    items: listReactions(db).map((item) => ({ ...item, paramsText: formatParams(item.params) })),
  });

  app.get('/maxwell', (request, reply) => views.send(reply, 'admin/maxwell', listPage(request, [])));

  app.post('/maxwell/settings', (request, reply) => {
    const body = (request.body ?? {}) as Form;
    const values: Record<string, number> = {};
    for (const key of MAXWELL_SETTINGS) {
      const raw = field(body, key).trim();
      values[key] = /^[0-9]{1,4}$/.test(raw) ? Number(raw) : Number.NaN;
    }
    const errors = saveSettings(db, values);
    if (errors.length > 0) return views.send(reply.code(400), 'admin/maxwell', listPage(request, errors));
    log(request, 'maxwell_settings', MAXWELL_SETTINGS.map((key) => `${key}=${values[key]}`).join(' '));
    return views.send(reply, 'admin/maxwell', listPage(request, [], 'Réglages enregistrés.'));
  });

  app.post('/maxwell', (request, reply) => {
    const body = (request.body ?? {}) as Form;
    const result = saveReaction(db, rawFromForm(body, field(body, 'slug')), null);
    if (!result.ok) return views.send(reply.code(400), 'admin/maxwell', listPage(request, result.errors));
    log(request, 'maxwell_reaction_created', field(body, 'slug'));
    return reply.redirect('/maxwell', 303);
  });

  app.get('/maxwell/export', (request, reply) => {
    log(request, 'maxwell_export', '');
    return reply
      .header('Content-Disposition', 'attachment; filename="trainux-maxwell.json"')
      .type('application/json; charset=utf-8')
      .send(`${JSON.stringify(exportReactions(db), null, 2)}\n`);
  });

  app.post('/maxwell/import', { bodyLimit: LIMITS.fileBytes + 64 * 1024 }, (request, reply) => {
    const file = ((request.body ?? {}) as Record<string, unknown>)['file'] as UploadedFile | string | undefined;
    const refuse = (errors: string[]) => views.send(reply.code(400), 'admin/maxwell', listPage(request, errors));
    if (typeof file !== 'object' || file === null || file.content.trim() === '') return refuse(['Aucun fichier envoyé.']);
    let documents: unknown[];
    try {
      documents = parseContent(file.content);
    } catch (err) {
      if (!(err instanceof ContentError)) throw err;
      return refuse([err.message]);
    }
    const document = documents[0] as Record<string, unknown> | null;
    if (documents.length !== 1 || typeof document !== 'object' || document === null || Array.isArray(document)) {
      return refuse(['Un seul document attendu, de la forme « reactions: [...] ».']);
    }
    const report = importReactions(db, document['reactions']);
    if (!report.ok) return refuse(report.errors);
    log(request, 'maxwell_import', `${file.filename} : ${report.created} créées, ${report.updated} mises à jour`);
    return views.send(reply, 'admin/maxwell', listPage(request, [], `Import terminé : ${report.created} créée(s), ${report.updated} mise(s) à jour.`));
  });

  const editPage = (request: FastifyRequest, id: number, errors: string[]) => {
    const item = listReactions(db).find((entry) => entry.id === id);
    return item === undefined
      ? null
      : { title: `Maxwell : ${item.slug}`, csrf: request.session?.data.csrf ?? '', errors, rules, item: { ...item, paramsText: formatParams(item.params) } };
  };

  app.get<{ Params: { id: string } }>('/maxwell/:id', { schema: { params: idParams } }, (request, reply) => {
    const page = editPage(request, Number(request.params.id), []);
    return page === null ? reply.code(404).send({ error: 'Page introuvable' }) : views.send(reply, 'admin/maxwell-reaction', page);
  });

  app.post<{ Params: { id: string } }>('/maxwell/:id', { schema: { params: idParams } }, (request, reply) => {
    const id = Number(request.params.id);
    const page = editPage(request, id, []);
    if (page === null) return reply.code(404).send({ error: 'Page introuvable' });
    const body = (request.body ?? {}) as Form;
    if (field(body, 'action') === 'delete') {
      deleteReaction(db, id);
      log(request, 'maxwell_reaction_deleted', page.item.slug);
      return reply.redirect('/maxwell', 303);
    }
    const result = saveReaction(db, rawFromForm(body, page.item.slug), id);
    if (!result.ok) return views.send(reply.code(400), 'admin/maxwell-reaction', { ...page, errors: result.errors });
    log(request, 'maxwell_reaction_updated', page.item.slug);
    return reply.redirect('/maxwell', 303);
  });
}
