// Routes de connexion et de déconnexion, communes au site public et à la console admin.

import type { FastifyInstance } from 'fastify';
import { login, USERNAME_PATTERN } from './auth.js';
import type { Db } from './db.js';
import { PASSWORD_MAX_LENGTH } from './password.js';
import type { Security } from './security.js';
import type { Scope } from './sessions.js';
import type { Views } from './views.js';

export interface AuthRoutesOptions {
  readonly db: Db;
  readonly scope: Scope;
  readonly security: Security;
  readonly views: Views;
  /** Propose le mode invité (site public seulement). */
  readonly allowGuest: boolean;
}

const loginSchema = {
  body: {
    type: 'object',
    required: ['username', 'password'],
    properties: {
      username: { type: 'string', pattern: USERNAME_PATTERN },
      password: { type: 'string', minLength: 1, maxLength: PASSWORD_MAX_LENGTH },
      _csrf: { type: 'string', maxLength: 64 },
    },
  },
} as const;

interface LoginBody {
  username: string;
  password: string;
}

export function registerAuthRoutes(app: FastifyInstance, options: AuthRoutesOptions): void {
  const { db, scope, security, views, allowGuest } = options;
  const title = scope === 'admin' ? 'Console admin' : 'Connexion';

  app.get('/login', (request, reply) => {
    if (request.user !== null) return reply.redirect('/', 303);
    const session = security.ensureSession(request, reply);
    return views.send(reply, 'login', { title, csrf: session.data.csrf, allowGuest, error: null });
  });

  app.post<{ Body: LoginBody }>(
    '/login',
    { schema: loginSchema, attachValidation: true },
    async (request, reply) => {
      const session = security.ensureSession(request, reply);
      const refuse = (status: number, error: string) =>
        views.send(reply.code(status), 'login', { title, csrf: session.data.csrf, allowGuest, error });

      if (!security.allowLoginAttempt(request, reply)) {
        return refuse(429, 'Trop de tentatives. Réessayez dans une minute.');
      }
      // Même message pour un format invalide, un compte inconnu, bloqué ou un mauvais mot
      // de passe : on ne révèle pas quels pseudos existent.
      const generic = 'Identifiant ou mot de passe incorrect.';
      if (request.validationError) return refuse(401, generic);

      const user = await login(db, {
        username: request.body.username,
        password: request.body.password,
        scope,
        ip: request.ip,
      });
      if (user === null) return refuse(401, generic);

      security.startSession(request, reply, scope === 'admin' ? 'admin' : 'user', user.id);
      return reply.redirect('/', 303);
    },
  );

  app.post('/logout', (request, reply) => {
    security.endSession(request, reply);
    return reply.redirect('/', 303);
  });

  if (allowGuest) {
    app.post('/guest', (request, reply) => {
      if (request.user !== null) return reply.redirect('/', 303);
      security.startSession(request, reply, 'guest', null);
      return reply.redirect('/', 303);
    });
  }
}
