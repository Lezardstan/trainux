// Serveur public. Ne contient aucune route d'administration.

import type { FastifyInstance } from 'fastify';
import { registerAuthRoutes } from '../core/auth-routes.js';
import type { Config } from '../core/config.js';
import type { Db } from '../core/db.js';
import { createBaseApp } from '../core/http.js';
import { isOwnOrigin, isSecure, registerSecurity, type RateSetting } from '../core/security.js';
import { avatarVersion } from '../core/avatars.js';
import { levelsCss } from '../core/levels.js';
import { registerStatic } from '../core/static.js';
import { isLocale } from '../core/i18n.js';
import { rankOf } from '../core/profile.js';
import { createViews, LANG_COOKIE } from '../core/views.js';
import { registerDailyRoutes } from './daily-routes.js';
import { registerLiveRoutes } from './live-routes.js';
import { introFor, registerMaxwellRoutes, wantsReactions } from './maxwell-routes.js';
import { registerProfileRoutes } from './profile-routes.js';
import { registerQuizRoutes } from './quiz-routes.js';

export interface AppOverrides {
  readonly globalRate?: RateSetting;
  readonly loginRate?: RateSetting;
  readonly logger?: boolean;
}

export function buildWebApp(config: Config, db: Db, overrides: AppOverrides = {}): FastifyInstance {
  const app = createBaseApp({ config, bodyLimit: 64 * 1024, logger: overrides.logger, secure: (request) => isSecure(config, 'web', request) });
  const security = registerSecurity(app, {
    config,
    db,
    scope: 'web',
    ...(overrides.globalRate ? { globalRate: overrides.globalRate } : {}),
    ...(overrides.loginRate ? { loginRate: overrides.loginRate } : {}),
  });
  const levelOf = db.prepare('SELECT level FROM user_stats WHERE user_id = ?');
  const views = createViews(config, 'web', {
    badge: (request) => {
      if (request.user === null) return null;
      const stats = levelOf.get(request.user.id) as { level: number } | undefined;
      return { level: stats?.level ?? 1, rank: rankOf(db, request.user.id), avatar: avatarVersion(db, request.user.id) };
    },
    maxwell: (request) => (request.user !== null || request.session?.kind === 'guest' ? wantsReactions(db, request) : null),
  });

  const ping = db.prepare('SELECT 1 AS ok');

  // Contrôle de bon fonctionnement : ne révèle rien d'autre que "ok".
  app.get('/healthz', () => {
    ping.get();
    return { status: 'ok' };
  });

  // Racine : la page de connexion pour un visiteur ; le choix du mode pour un compte ou un invité.
  app.get('/', (request, reply) => {
    if (request.user === null && request.session?.kind !== 'guest') return reply.redirect('/login', 303);
    return views.send(reply, 'web/home', {
      titleKey: 'nav.home',
      quote: { text: 'quote.home.text', author: 'quote.home.author' },
      plainMain: true,
      csrf: request.session?.data.csrf ?? '',
      // Première visite : présentation de Maxwell, jusqu'à ce qu'elle soit refermée.
      intro: introFor(db, request, views.locale(request)),
    });
  });

  // Sélecteur de langue pour les visiteurs et les invités : un simple cookie de préférence.
  // Pour un compte, la langue se règle dans le profil.
  app.get<{ Params: { code: string } }>('/lang/:code', (request, reply) => {
    if (!isLocale(request.params.code)) return reply.code(404).send({ error: 'Page introuvable' });
    const attributes = [`${LANG_COOKIE}=${request.params.code}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=31536000'];
    if (isSecure(config, 'web', request)) attributes.push('Secure');
    // Retour à la page d'où l'on vient, seulement si elle appartient au site.
    let target = '/';
    try {
      const referer = new URL(request.headers.referer ?? '');
      // Un chemin commençant par « // » serait lu par le navigateur comme une autre adresse.
      const own = config.publicOrigin === null ? null : new Set([config.publicOrigin]);
      if (isOwnOrigin(referer.origin, own, request) && !referer.pathname.startsWith('//')) {
        target = referer.pathname;
      }
    } catch {
      // en-tête absent ou invalide : retour à l'accueil
    }
    return reply.header('Set-Cookie', attributes.join('; ')).redirect(target, 303);
  });

  registerAuthRoutes(app, { db, scope: 'web', security, views, allowGuest: true });
  registerQuizRoutes(app, db, views);
  registerLiveRoutes(app, db, views);
  registerDailyRoutes(app, db, views);
  registerProfileRoutes(app, db, views);
  registerMaxwellRoutes(app, db);
  registerStatic(app);

  // Couleurs des niveaux (réglables dans la console) : petite feuille de style générée.
  // Pas de cache : une couleur changée par l'admin s'applique au rechargement suivant.
  app.get('/levels.css', (_request, reply) => {
    return reply
      .header('content-type', 'text/css; charset=utf-8')
      .header('cache-control', 'no-cache')
      .header('x-content-type-options', 'nosniff')
      .send(levelsCss(db));
  });

  return app;
}
