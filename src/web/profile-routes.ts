// Profil, succès et classement. Réservés aux comptes connectés : un invité n'a ni
// progression ni accès au classement.

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { listForPlayer } from '../core/achievements/engine.js';
import type { AuthUser } from '../core/auth.js';
import { AVATAR_MAX_BYTES, avatarVersion, deleteAvatar, getAvatar, saveAvatar } from '../core/avatars.js';
import type { Db } from '../core/db.js';
import { parseMultipart, type BinaryFile } from '../core/multipart.js';
import { getProfile, leaderboard, rankOf, setLocale } from '../core/profile.js';
import { RateLimiter } from '../core/ratelimit.js';
import type { Views } from '../core/views.js';

const AVATAR_ERRORS = new Set([
  'avatar.error.empty',
  'avatar.error.size',
  'avatar.error.type',
  'avatar.error.invalid',
  'avatar.error.rate',
]);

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

  const profilePage = (request: FastifyRequest, reply: FastifyReply, user: AuthUser, error: string | null) => {
    const profile = getProfile(db, user.id);
    return views.send(reply, 'web/profile', {
      titleKey: 'nav.profile',
      csrf: request.session?.data.csrf ?? '',
      userId: user.id,
      username: user.username,
      locale: user.locale,
      profile,
      avatar: avatarVersion(db, user.id),
      avatarError: error,
      recent: profile.recent.map((game) => ({ ...game, startedText: formatDate(game.startedAt) })),
    });
  };

  app.get('/profile', (request, reply) => {
    const user = account(request, reply);
    if (user === null) return reply;
    return profilePage(request, reply, user, null);
  });

  // --- Photo de profil ---
  // Seule route du site qui accepte un fichier : dans un périmètre à part, avec sa propre
  // taille maximale. Le compte est vérifié avant la lecture du corps, le jeton anti-CSRF
  // après (comme pour tout formulaire), puis l'image est contrôlée et réencodée.
  const uploads = new RateLimiter(10, 10 * 60_000, 5000);
  void app.register(async (scope) => {
    scope.addContentTypeParser('multipart/form-data', { parseAs: 'buffer' }, (request, body, done) => {
      try {
        done(null, parseMultipart(body as Buffer, request.headers['content-type'] ?? '', { binaryFields: new Set(['photo']) }));
      } catch (err) {
        done(err as Error);
      }
    });
    scope.addHook('onRequest', async (request, reply) => {
      if (request.user === null) return reply.code(403).send({ error: 'Accès refusé' });
      return undefined;
    });
    scope.post('/profile/avatar', { bodyLimit: AVATAR_MAX_BYTES + 64 * 1024 }, async (request, reply) => {
      const user = request.user as AuthUser;
      if (!uploads.hit(`u${user.id}`).allowed) return profilePage(request, reply.code(429), user, 'avatar.error.rate');
      const photo = (request.body as Record<string, unknown> | null)?.['photo'];
      if (photo === null || typeof photo !== 'object' || !('data' in photo)) {
        return profilePage(request, reply.code(400), user, 'avatar.error.empty');
      }
      const result = await saveAvatar(db, user.id, (photo as BinaryFile).data);
      if (!result.ok) {
        const key = AVATAR_ERRORS.has(result.error) ? result.error : 'avatar.error.invalid';
        return profilePage(request, reply.code(400), user, key);
      }
      return reply.redirect('/profile', 303);
    });
  });

  app.post('/profile/avatar/delete', (request, reply) => {
    const user = account(request, reply);
    if (user === null) return reply;
    deleteAvatar(db, user.id);
    return reply.redirect('/profile', 303);
  });

  // Image d'un compte : réservée aux comptes connectés. Contenu toujours réencodé par le
  // serveur (WebP), servi comme image seule, sans possibilité d'être lu comme une page.
  app.get<{ Params: { id: string } }>('/avatar/:id', (request, reply) => {
    if (request.user === null) return reply.code(403).send({ error: 'Accès refusé' });
    if (!/^[1-9][0-9]{0,9}$/.test(request.params.id)) return reply.code(404).send({ error: 'Introuvable' });
    const image = getAvatar(db, Number(request.params.id));
    if (image === null) return reply.code(404).send({ error: 'Introuvable' });
    return reply
      .header('content-type', 'image/webp')
      .header('cache-control', 'private, max-age=86400')
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; sandbox")
      .header('content-disposition', 'inline; filename="avatar.webp"')
      .send(image);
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
    // Une seule grille : les succès obtenus d'abord (du plus récent), puis les autres, sans séparation.
    const items = listForPlayer(db, user.id, user.locale);
    return views.send(reply, 'web/achievements', {
      titleKey: 'nav.achievements',
      quote: { text: 'quote.achievements.text', author: 'quote.achievements.author' },
      items: items.map((item) => ({ ...item, unlockedText: formatDate(item.unlockedAt) })),
      unlockedCount: items.filter((item) => item.unlockedAt !== null).length,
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
