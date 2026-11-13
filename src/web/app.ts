// Serveur public. Ne contient aucune route d'administration.

import type { FastifyInstance } from 'fastify';
import { registerAuthRoutes } from '../core/auth-routes.js';
import type { Config } from '../core/config.js';
import type { Db } from '../core/db.js';
import { createBaseApp } from '../core/http.js';
import { registerSecurity, type RateSetting } from '../core/security.js';
import { registerStatic } from '../core/static.js';
import { createViews } from '../core/views.js';
import { registerProfileRoutes } from './profile-routes.js';
import { registerQuizRoutes } from './quiz-routes.js';

export interface AppOverrides {
  readonly globalRate?: RateSetting;
  readonly loginRate?: RateSetting;
  readonly logger?: boolean;
}

export function buildWebApp(config: Config, db: Db, overrides: AppOverrides = {}): FastifyInstance {
  const app = createBaseApp({ config, bodyLimit: 64 * 1024, logger: overrides.logger });
  const security = registerSecurity(app, {
    config,
    db,
    scope: 'web',
    ...(overrides.globalRate ? { globalRate: overrides.globalRate } : {}),
    ...(overrides.loginRate ? { loginRate: overrides.loginRate } : {}),
  });
  const views = createViews(config);

  const ping = db.prepare('SELECT 1 AS ok');

  // Contrôle de bon fonctionnement : ne révèle rien d'autre que "ok".
  app.get('/healthz', () => {
    ping.get();
    return { status: 'ok' };
  });

  app.get('/', (request, reply) => {
    return views.send(reply, 'web/home', {
      title: 'Accueil',
      username: request.user?.username ?? null,
      guest: request.session?.kind === 'guest',
      canPlay: request.user !== null || request.session?.kind === 'guest',
      csrf: request.session?.data.csrf ?? null,
    });
  });

  registerAuthRoutes(app, { db, scope: 'web', security, views, allowGuest: true });
  registerQuizRoutes(app, db, views);
  registerProfileRoutes(app, db, views);
  registerStatic(app);

  return app;
}
