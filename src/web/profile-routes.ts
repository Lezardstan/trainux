// Profil, succès et classement. Réservés aux comptes connectés : un invité n'a ni
// progression ni accès au classement.

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { listForPlayer } from '../core/achievements/engine.js';
import type { AuthUser } from '../core/auth.js';
import type { Db } from '../core/db.js';
import { getProfile, leaderboard, rankOf, setLocale } from '../core/profile.js';
import type { Views } from '../core/views.js';

export function formatDate(seconds: number | null): string {
  if (seconds === null) return '';
  return `${new Date(seconds * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

export function registerProfileRoutes(app: FastifyInstance, db: Db, views: Views): void {
  /** Retourne le compte connecté, ou répond (renvoi vers la connexion, ou refus) et retourne null. */
  const account = (request: FastifyRequest, reply: FastifyReply): AuthUser | null => {
    if (request.user !== null) return request.user;
    if (request.method === 'GET') void reply.redirect('/login', 303);
    else void reply.code(403).send({ error: 'Accès refusé' });
    return null;
  };

  app.get('/profile', (request, reply) => {
    const user = account(request, reply);
    if (user === null) return reply;
    const profile = getProfile(db, user.id);
    return views.send(reply, 'web/profile', {
      titleKey: 'nav.profile',
      csrf: request.session?.data.csrf ?? '',
      username: user.username,
      locale: user.locale,
      profile,
      recent: profile.recent.map((game) => ({ ...game, startedText: formatDate(game.startedAt) })),
    });
  });

  app.post('/profile/prefs', (request, reply) => {
    const user = account(request, reply);
    if (user === null) return reply;
    const locale = (request.body as Record<string, unknown> | null)?.['locale'];
    if (typeof locale !== 'string' || !setLocale(db, user.id, locale)) {
      return reply.code(400).send({ error: 'Requête invalide' });
    }
    return reply.redirect('/profile', 303);
  });

  app.get('/achievements', (request, reply) => {
    const user = account(request, reply);
    if (user === null) return reply;
    const items = listForPlayer(db, user.id, user.locale);
    return views.send(reply, 'web/achievements', {
      titleKey: 'nav.achievements',
      unlocked: items
        .filter((item) => item.unlockedAt !== null)
        .map((item) => ({ ...item, unlockedText: formatDate(item.unlockedAt) })),
      locked: items.filter((item) => item.unlockedAt === null),
    });
  });

  app.get('/leaderboard', (request, reply) => {
    const user = account(request, reply);
    if (user === null) return reply;
    return views.send(reply, 'web/leaderboard', {
      titleKey: 'nav.leaderboard',
      rows: leaderboard(db).map((row) => ({ ...row, self: row.userId === user.id })),
      ownRank: rankOf(db, user.id),
    });
  });
}
