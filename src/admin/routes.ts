// Routes de la console admin : comptes et journal.
// Le contrôle d'accès (compte admin connecté, réseau local, CSRF) est fait en amont pour
// toutes ces routes, dans registerSecurity.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { USERNAME_PATTERN } from '../core/auth.js';
import { listForPlayer } from '../core/achievements/engine.js';
import type { Db } from '../core/db.js';
import { getProfile } from '../core/profile.js';
import {
  adminAction,
  createUser,
  getUser,
  listUsers,
  type Actor,
  type AdminAction,
  type UserSummary,
} from '../core/users.js';
import type { Views } from '../core/views.js';

const idParams = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', pattern: '^[1-9][0-9]{0,8}$' } },
} as const;

const createSchema = {
  body: {
    type: 'object',
    required: ['username', 'role'],
    properties: {
      username: { type: 'string', pattern: USERNAME_PATTERN },
      role: { type: 'string', enum: ['user', 'admin'] },
      _csrf: { type: 'string', maxLength: 64 },
    },
  },
} as const;

const actionSchema = {
  params: idParams,
  body: {
    type: 'object',
    required: ['action'],
    properties: {
      action: { type: 'string', enum: ['reset_password', 'disable', 'enable', 'unlock', 'delete'] },
      confirm: { type: 'string', maxLength: 64 },
      _csrf: { type: 'string', maxLength: 64 },
    },
  },
} as const;

const logsSchema = {
  querystring: {
    type: 'object',
    properties: {
      page: { type: 'string', pattern: '^[1-9][0-9]{0,5}$' },
      action: { type: 'string', pattern: '^[a-z_]{0,40}$' },
    },
  },
} as const;

const PAGE_SIZE = 50;

function formatDate(seconds: number | null): string {
  if (seconds === null) return 'jamais';
  return `${new Date(seconds * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function describe(user: UserSummary) {
  return {
    ...user,
    createdText: formatDate(user.createdAt),
    lastLoginText: formatDate(user.lastLoginAt),
  };
}

function actorOf(request: FastifyRequest): Actor {
  return { id: request.user?.id ?? null, name: request.user?.username ?? '?', ip: request.ip };
}

export function registerAdminRoutes(app: FastifyInstance, db: Db, views: Views): void {
  const csrf = (request: FastifyRequest): string => request.session?.data.csrf ?? '';

  /** Progression d'un compte joueur, pour la fiche du compte. */
  const statsOf = (user: UserSummary) => {
    if (user.role !== 'user') return { profile: null, recent: [], achievements: [] };
    const profile = getProfile(db, user.id);
    return {
      profile,
      recent: profile.recent.map((game) => ({ ...game, startedText: formatDate(game.startedAt) })),
      achievements: listForPlayer(db, user.id, 'fr')
        .filter((item) => item.unlockedAt !== null)
        .map((item) => ({ name: item.name, unlockedText: formatDate(item.unlockedAt) })),
    };
  };

  const usersPage = (request: FastifyRequest, error: string | null) => ({
    title: 'Comptes',
    csrf: csrf(request),
    users: listUsers(db).map(describe),
    error,
  });

  app.get('/users', (request, reply) => views.send(reply, 'admin/users', usersPage(request, null)));

  app.post<{ Body: { username: string; role: 'user' | 'admin' } }>(
    '/users',
    { schema: createSchema, attachValidation: true },
    async (request, reply) => {
      const refuse = (error: string) =>
        views.send(reply.code(400), 'admin/users', usersPage(request, error));
      if (request.validationError) {
        return refuse('Identifiant invalide : 3 à 32 caractères (lettres, chiffres, point, tiret, souligné).');
      }
      const result = await createUser(db, actorOf(request), request.body.username, request.body.role);
      if (!result.ok) return refuse('Cet identifiant existe déjà.');
      return views.send(reply, 'admin/secret', {
        title: 'Compte créé',
        heading: 'Compte créé',
        username: request.body.username,
        password: result.password,
      });
    },
  );

  app.get<{ Params: { id: string } }>('/users/:id', { schema: { params: idParams } }, (request, reply) => {
    const user = getUser(db, Number(request.params.id));
    if (user === null) return reply.code(404).send({ error: 'Page introuvable' });
    return views.send(reply, 'admin/user', {
      title: user.username,
      csrf: csrf(request),
      user: describe(user),
      self: user.id === request.user?.id,
      error: null,
      ...statsOf(user),
    });
  });

  app.post<{ Params: { id: string }; Body: { action: AdminAction; confirm?: string } }>(
    '/users/:id',
    { schema: actionSchema },
    async (request, reply) => {
      const id = Number(request.params.id);
      const target = getUser(db, id);
      if (target === null) return reply.code(404).send({ error: 'Page introuvable' });
      const refuse = (error: string) =>
        views.send(reply.code(400), 'admin/user', {
          title: target.username,
          csrf: csrf(request),
          user: describe(target),
          self: target.id === request.user?.id,
          error,
          ...statsOf(target),
        });

      // Suppression : il faut retaper l'identifiant, pour éviter un clic malheureux.
      if (request.body.action === 'delete' && request.body.confirm !== target.username) {
        return refuse('Suppression annulée : l’identifiant saisi ne correspond pas.');
      }
      const result = await adminAction(db, actorOf(request), id, request.body.action);
      if (!result.ok) {
        return refuse('Action impossible sur votre propre compte.');
      }
      if (result.password !== undefined) {
        return views.send(reply, 'admin/secret', {
          title: 'Mot de passe réinitialisé',
          heading: 'Mot de passe réinitialisé',
          username: target.username,
          password: result.password,
        });
      }
      return reply.redirect(request.body.action === 'delete' ? '/users' : `/users/${id}`, 303);
    },
  );

  app.get<{ Querystring: { page?: string; action?: string } }>(
    '/logs',
    { schema: logsSchema },
    (request, reply) => {
      const page = Number(request.query.page ?? '1');
      const action = request.query.action ? request.query.action : null;
      const where = action === null ? '' : 'WHERE action = ?';
      const args = action === null ? [] : [action];
      const rows = db
        .prepare(
          `SELECT at, scope, actor_name, ip, action, detail FROM audit_log ${where}
           ORDER BY id DESC LIMIT ? OFFSET ?`,
        )
        .all(...args, PAGE_SIZE + 1, (page - 1) * PAGE_SIZE) as Array<{
        at: number;
        scope: string;
        actor_name: string | null;
        ip: string | null;
        action: string;
        detail: string;
      }>;
      const actions = db
        .prepare('SELECT DISTINCT action FROM audit_log ORDER BY action')
        .all()
        .map((row) => (row as { action: string }).action);
      return views.send(reply, 'admin/logs', {
        title: 'Journal',
        entries: rows.slice(0, PAGE_SIZE).map((row) => ({ ...row, atText: formatDate(row.at) })),
        actions,
        action,
        page,
        hasNext: rows.length > PAGE_SIZE,
      });
    },
  );
}
