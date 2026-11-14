// Routes de connexion et de déconnexion, communes au site public et à la console admin.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { login, USERNAME_PATTERN } from './auth.js';
import type { Db } from './db.js';
import {
  ADMIN_PASSWORD_MIN_LENGTH,
  PASSWORD_MAX_LENGTH,
  USER_PASSWORD_MIN_LENGTH,
  type PasswordIssue,
} from './password.js';
import { changePassword } from './users.js';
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

const passwordField = { type: 'string', minLength: 1, maxLength: PASSWORD_MAX_LENGTH } as const;
const passwordSchema = {
  body: {
    type: 'object',
    required: ['current', 'next', 'confirm'],
    properties: {
      current: passwordField,
      next: passwordField,
      confirm: passwordField,
      _csrf: { type: 'string', maxLength: 64 },
    },
  },
} as const;

interface PasswordBody {
  current: string;
  next: string;
  confirm: string;
}

const ISSUE_KEY: Readonly<Record<PasswordIssue, string>> = {
  too_short: 'password.issue.short',
  too_long: 'password.issue.long',
  needs_lowercase: 'password.issue.lowercase',
  needs_uppercase: 'password.issue.uppercase',
  needs_digit: 'password.issue.digit',
  needs_special: 'password.issue.special',
};

export function registerAuthRoutes(app: FastifyInstance, options: AuthRoutesOptions): void {
  const { db, scope, security, views, allowGuest } = options;
  const titleKey = scope === 'admin' ? 'login.title.admin' : 'login.title';

  app.get('/login', (request, reply) => {
    if (request.user !== null) return reply.redirect('/', 303);
    const session = security.ensureSession(request, reply);
    return views.send(reply, 'login', { titleKey, bare: true, csrf: session.data.csrf, allowGuest, error: null });
  });

  app.post<{ Body: LoginBody }>(
    '/login',
    { schema: loginSchema, attachValidation: true },
    async (request, reply) => {
      const session = security.ensureSession(request, reply);
      const refuse = (status: number, key: string) =>
        views.send(reply.code(status), 'login', {
          titleKey,
          bare: true,
          csrf: session.data.csrf,
          allowGuest,
          error: views.t(request, key),
        });

      if (!security.allowLoginAttempt(request, reply)) {
        return refuse(429, 'error.too_many');
      }
      // Même message pour un format invalide, un compte inconnu, bloqué ou un mauvais mot
      // de passe : on ne révèle pas quels pseudos existent.
      const generic = 'login.error';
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

  // --- Changement de mot de passe par son propriétaire ---

  const passwordPage = (request: FastifyRequest, error: string | null) => ({
    titleKey: 'password.title',
    csrf: request.session?.data.csrf ?? '',
    forced: request.user?.mustChangePassword === true,
    admin: scope === 'admin',
    minLength: scope === 'admin' ? ADMIN_PASSWORD_MIN_LENGTH : USER_PASSWORD_MIN_LENGTH,
    error,
  });

  app.get('/password', (request, reply) => {
    if (request.user === null) return reply.redirect('/login', 303);
    return views.send(reply, 'password', passwordPage(request, null));
  });

  app.post<{ Body: PasswordBody }>(
    '/password',
    { schema: passwordSchema, attachValidation: true },
    async (request, reply) => {
      const user = request.user;
      if (user === null) return reply.code(403).send({ error: 'Accès refusé' });
      const refuse = (status: number, key: string, vars?: Record<string, string>) =>
        views.send(reply.code(status), 'password', passwordPage(request, views.t(request, key, vars)));

      if (request.validationError) return refuse(400, 'password.error.form');
      if (request.body.next !== request.body.confirm) return refuse(400, 'password.error.mismatch');
      // Même limite que la connexion : on ne peut pas deviner le mot de passe actuel en rafale.
      if (!security.allowLoginAttempt(request, reply)) {
        return refuse(429, 'error.too_many');
      }
      const result = await changePassword(
        db,
        scope,
        user.id,
        request.ip,
        request.body.current,
        request.body.next,
      );
      if (!result.ok) {
        if (result.error === 'wrong_current') return refuse(401, 'password.error.current');
        if (result.error === 'same') return refuse(400, 'password.error.same');
        const details = (result.issues ?? []).map((issue) => views.t(request, ISSUE_KEY[issue])).join(', ');
        return refuse(400, 'password.error.policy', { details });
      }
      // Toutes les sessions du compte sont fermées ; on en ouvre une nouvelle pour celle-ci.
      security.startSession(request, reply, scope === 'admin' ? 'admin' : 'user', user.id);
      return reply.redirect('/', 303);
    },
  );

  if (allowGuest) {
    app.post('/guest', (request, reply) => {
      if (request.user !== null) return reply.redirect('/', 303);
      security.startSession(request, reply, 'guest', null);
      return reply.redirect('/', 303);
    });
  }
}
