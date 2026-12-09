// Console admin : défis quotidiens (scripts bash).
// Contrôle d'accès, réseau local et CSRF sont appliqués en amont (registerSecurity).

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { audit } from '../core/audit.js';
import { ContentError, LIMITS, parseContent, parseValue, toJson, toYaml, valueToYaml } from '../core/content.js';
import {
  challengeToRaw,
  deleteChallenge,
  exportChallenges,
  getChallenge,
  importChallenges,
  listChallenges,
  saveChallenge,
  setChallengeEnabled,
  type ChallengeReport,
} from '../core/daily-challenges.js';
import { challengeOfDay, dayOf, isDay, scheduleChallenge, tiers, upcomingSchedule } from '../core/daily.js';
import type { Db } from '../core/db.js';
import type { UploadedFile } from '../core/multipart.js';
import type { Views } from '../core/views.js';

type Form = Record<string, unknown>;

const ID = '^[1-9][0-9]{0,8}$';
const idParams = { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: ID } } } as const;
const exportSchema = { querystring: { type: 'object', properties: { format: { type: 'string', enum: ['yaml', 'json'] } } } } as const;

const EXAMPLE = `slug: mon-defi
level: bac
title:
  fr: Titre du défi
  en: Challenge title
statement:
  fr: Écrire un script qui…
  en: Write a script that…
setup:
  files:
    - { path: /home/eleve/notes.txt, content: "bonjour\\n", owner: eleve, group: eleve }
checks:
  - type: exists
    path: /home/eleve/sauvegarde/notes.txt
    label: { fr: notes.txt est sauvegardé, en: notes.txt is backed up }
solution: |
  #!/bin/bash
  mkdir -p ~/sauvegarde
  cp ~/notes.txt ~/sauvegarde/
`;

function field(form: Form, name: string): string {
  const value = form[name];
  return typeof value === 'string' ? value : '';
}

export function registerDailyAdminRoutes(app: FastifyInstance, db: Db, views: Views): void {
  const csrf = (request: FastifyRequest): string => request.session?.data.csrf ?? '';
  const log = (request: FastifyRequest, action: string, detail: string): void =>
    audit(db, { scope: 'admin', action, actorId: request.user?.id ?? null, actorName: request.user?.username ?? null, ip: request.ip, detail });
  const notFound = { error: 'Page introuvable' };

  const listPage = (request: FastifyRequest, errors: string[]) => {
    const today = dayOf(Date.now());
    return {
      title: 'Défis quotidiens',
      csrf: csrf(request),
      today,
      errors,
      items: listChallenges(db),
      todays: tiers(db).map((tier) => ({ tier: tier.nameFr, challenge: challengeOfDay(db, today, tier) })),
      schedule: upcomingSchedule(db, today),
    };
  };

  app.get('/daily', (request, reply) => views.send(reply, 'admin/daily', listPage(request, [])));

  app.post<{ Params: { id: string } }>('/daily/:id/toggle', { schema: { params: idParams } }, (request, reply) => {
    const challenge = getChallenge(db, Number(request.params.id));
    if (challenge === null) return reply.code(404).send(notFound);
    setChallengeEnabled(db, challenge.id, !challenge.enabled);
    log(request, challenge.enabled ? 'daily_disabled' : 'daily_enabled', challenge.slug);
    return reply.redirect('/daily', 303);
  });

  app.post('/daily/schedule', (request, reply) => {
    const body = (request.body ?? {}) as Form;
    const day = field(body, 'day');
    const id = field(body, 'challenge');
    const errors: string[] = [];
    if (!isDay(day)) errors.push('Date invalide (AAAA-MM-JJ attendu).');
    const challenge = /^[1-9][0-9]{0,8}$/.test(id) ? getChallenge(db, Number(id)) : null;
    if (challenge === null) errors.push('Défi introuvable.');
    if (errors.length > 0 || challenge === null) return views.send(reply.code(400), 'admin/daily', listPage(request, errors));
    if (field(body, 'action') === 'remove') {
      scheduleChallenge(db, day, challenge.levelId, null);
      log(request, 'daily_unscheduled', `${day} ${challenge.slug}`);
    } else {
      scheduleChallenge(db, day, challenge.levelId, challenge.id);
      log(request, 'daily_scheduled', `${day} ${challenge.slug}`);
    }
    return reply.redirect('/daily', 303);
  });

  // --- Édition (un seul champ YAML, mêmes contrôles que l'import) ---

  const editPage = (request: FastifyRequest, id: number | null, yaml: string, errors: string[]) => ({
    title: id === null ? 'Nouveau défi' : 'Défi quotidien',
    csrf: csrf(request),
    id,
    yaml,
    errors,
  });

  app.get('/daily/new', (request, reply) => views.send(reply, 'admin/daily-edit', editPage(request, null, EXAMPLE, [])));

  app.get<{ Params: { id: string } }>('/daily/:id', { schema: { params: idParams } }, (request, reply) => {
    const challenge = getChallenge(db, Number(request.params.id));
    if (challenge === null) return reply.code(404).send(notFound);
    return views.send(reply, 'admin/daily-edit', editPage(request, challenge.id, valueToYaml(challengeToRaw(challenge)), []));
  });

  const save = (request: FastifyRequest, id: number | null) => {
    const yaml = field((request.body ?? {}) as Form, 'yaml');
    let raw: unknown;
    try {
      raw = parseValue(yaml);
    } catch (err) {
      if (!(err instanceof ContentError)) throw err;
      return { yaml, result: { ok: false as const, errors: [err.message] } };
    }
    return { yaml, result: saveChallenge(db, raw, id) };
  };

  app.post('/daily/new', (request, reply) => {
    const { yaml, result } = save(request, null);
    if (!result.ok) return views.send(reply.code(400), 'admin/daily-edit', editPage(request, null, yaml, result.errors));
    log(request, 'daily_created', String(result.id));
    return reply.redirect(`/daily/${result.id}`, 303);
  });

  app.post<{ Params: { id: string } }>('/daily/:id', { schema: { params: idParams } }, (request, reply) => {
    const current = getChallenge(db, Number(request.params.id));
    if (current === null) return reply.code(404).send(notFound);
    if (field((request.body ?? {}) as Form, 'action') === 'delete') {
      deleteChallenge(db, current.id);
      log(request, 'daily_deleted', current.slug);
      return reply.redirect('/daily', 303);
    }
    const { yaml, result } = save(request, current.id);
    if (!result.ok) return views.send(reply.code(400), 'admin/daily-edit', editPage(request, current.id, yaml, result.errors));
    log(request, 'daily_updated', current.slug);
    return reply.redirect(`/daily/${current.id}`, 303);
  });

  // --- Import et export ---

  const importPage = (request: FastifyRequest, report: ChallengeReport | null, error: string | null, filename = '') => ({
    title: 'Import des défis',
    csrf: csrf(request),
    report,
    error,
    filename,
  });

  app.get('/daily/import', (request, reply) => views.send(reply, 'admin/daily-import', importPage(request, null, null)));

  app.post('/daily/import', { bodyLimit: LIMITS.fileBytes + 64 * 1024 }, (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const file = body['file'] as UploadedFile | string | undefined;
    if (typeof file !== 'object' || file === null || file.content.trim() === '') {
      return views.send(reply.code(400), 'admin/daily-import', importPage(request, null, 'Aucun fichier envoyé.'));
    }
    const dryRun = body['dry_run'] === '1';
    let report: ChallengeReport;
    try {
      report = importChallenges(db, parseContent(file.content), { source: 'import', dryRun });
    } catch (err) {
      if (!(err instanceof ContentError)) throw err;
      return views.send(reply.code(400), 'admin/daily-import', importPage(request, null, err.message, file.filename));
    }
    if (report.ok && !dryRun) log(request, 'daily_import', `${file.filename} : ${report.created} créés, ${report.updated} mis à jour`);
    return views.send(reply.code(report.ok ? 200 : 400), 'admin/daily-import', importPage(request, report, null, file.filename));
  });

  app.get<{ Querystring: { format?: string } }>('/daily/export', { schema: exportSchema }, (request, reply) => {
    const json = request.query.format === 'json';
    const documents = exportChallenges(db);
    if (documents.length === 0) return reply.code(404).send(notFound);
    log(request, 'daily_export', 'tout');
    return reply
      .header('Content-Disposition', `attachment; filename="trainux-defis.${json ? 'json' : 'yaml'}"`)
      .type(json ? 'application/json; charset=utf-8' : 'text/yaml; charset=utf-8')
      .send(json ? toJson(documents) : toYaml(documents));
  });
}
