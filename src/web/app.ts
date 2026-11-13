// Serveur public. Ne contient aucune route d'administration.

import type { FastifyInstance } from 'fastify';
import { registerAuthRoutes } from '../core/auth-routes.js';
import type { Config } from '../core/config.js';
import type { Db } from '../core/db.js';
import { createBaseApp } from '../core/http.js';
import { registerSecurity, type RateSetting } from '../core/security.js';
import { registerStatic } from '../core/static.js';
import { isLocale } from '../core/i18n.js';
import { createViews, LANG_COOKIE } from '../core/views.js';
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
  const views = createViews(config, 'web');

  const ping = db.prepare('SELECT 1 AS ok');

  // Contrôle de bon fonctionnement : ne révèle rien d'autre que "ok".
  app.get('/healthz', () => {
    ping.get();
    return { status: 'ok' };
  });

  app.get('/', (request, reply) => {
    return views.send(reply, 'web/home', {
      titleKey: 'nav.home',
      canPlay: request.user !== null || request.session?.kind === 'guest',
    });
  });

  // Sélecteur de langue pour les visiteurs et les invités : un simple cookie de préférence.
  // Pour un compte, la langue se règle dans le profil.
  app.get<{ Params: { code: string } }>('/lang/:code', (request, reply) => {
    if (!isLocale(request.params.code)) return reply.code(404).send({ error: 'Page introuvable' });
    const attributes = [`${LANG_COOKIE}=${request.params.code}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=31536000'];
    if (config.env === 'production') attributes.push('Secure');
    // Retour à la page d'où l'on vient, seulement si elle appartient au site.
    let target = '/';
    try {
      const referer = new URL(request.headers.referer ?? '');
      // Un chemin commençant par « // » serait lu par le navigateur comme une autre adresse.
      if (referer.origin === config.publicOrigin && !referer.pathname.startsWith('//')) {
        target = referer.pathname;
      }
    } catch {
      // en-tête absent ou invalide : retour à l'accueil
    }
    return reply.header('Set-Cookie', attributes.join('; ')).redirect(target, 303);
  });

  registerAuthRoutes(app, { db, scope: 'web', security, views, allowGuest: true });
  registerQuizRoutes(app, db, views);
  registerProfileRoutes(app, db, views);
  registerStatic(app);

  return app;
}
