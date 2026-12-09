// Console d'administration. Service séparé du site public.

import fs from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { registerAuthRoutes } from '../core/auth-routes.js';
import { ipInCidrs } from '../core/cidr.js';
import type { Config } from '../core/config.js';
import type { Db } from '../core/db.js';
import { createBaseApp } from '../core/http.js';
import { parseMultipart } from '../core/multipart.js';
import { registerSecurity, type RateSetting } from '../core/security.js';
import { registerStatic, STATIC_ROUTE } from '../core/static.js';
import { createViews } from '../core/views.js';
import { registerAchievementRoutes } from './achievements-routes.js';
import { registerMaxwellAdminRoutes } from './maxwell-routes.js';
import { registerBackupRoutes } from './backup-routes.js';
import { registerContentRoutes } from './content-routes.js';
import { registerDailyAdminRoutes } from './daily-routes.js';
import { registerExerciseRoutes } from './exercise-routes.js';
import { registerAdminRoutes } from './routes.js';
import { registerSettingsRoutes } from './settings-routes.js';

export interface AppOverrides {
  readonly globalRate?: RateSetting;
  readonly loginRate?: RateSetting;
  readonly logger?: boolean;
}

export function buildAdminApp(config: Config, db: Db, overrides: AppOverrides = {}): FastifyInstance {
  // Console servie en HTTPS par le service lui-même quand un certificat est configuré.
  let https: { cert: Buffer; key: Buffer } | undefined;
  if (config.adminTls !== null) {
    try {
      https = { cert: fs.readFileSync(config.adminTls.certPath), key: fs.readFileSync(config.adminTls.keyPath) };
    } catch (err) {
      throw new Error(`certificat de la console illisible (${(err as NodeJS.ErrnoException).code ?? 'erreur'}) : vérifier TRAINUX_ADMIN_TLS_CERT et TRAINUX_ADMIN_TLS_KEY`);
    }
  }
  const app = createBaseApp({ config, bodyLimit: 64 * 1024, logger: overrides.logger, secure: () => config.env === 'production' && config.adminSecure, https });

  // Deuxième barrière après firewalld : toute adresse hors du réseau local autorisé est
  // refusée avant le moindre traitement.
  app.addHook('onRequest', async (request, reply) => {
    if (!ipInCidrs(request.ip, config.adminAllowedCidrs)) {
      request.log.warn({ ip: request.ip }, 'accès admin refusé : adresse hors plage');
      return reply.code(403).send({ error: 'Accès refusé' });
    }
  });

  const security = registerSecurity(app, {
    config,
    db,
    scope: 'admin',
    // Toute la console exige un compte admin connecté, sauf la page de connexion.
    requireUser: true,
    publicPaths: ['/login', '/healthz', STATIC_ROUTE],
    ...(overrides.globalRate ? { globalRate: overrides.globalRate } : {}),
    ...(overrides.loginRate ? { loginRate: overrides.loginRate } : {}),
  });
  const views = createViews(config, 'admin');

  // Formulaires avec fichier (import de questions). Lus en mémoire, jamais écrits sur disque.
  // Le contrôle d'accès a déjà eu lieu : un visiteur non connecté n'arrive pas jusqu'ici.
  app.addContentTypeParser('multipart/form-data', { parseAs: 'buffer' }, (request, body, done) => {
    try {
      done(null, parseMultipart(body as Buffer, request.headers['content-type'] ?? ''));
    } catch (err) {
      done(err as Error);
    }
  });

  const ping = db.prepare('SELECT 1 AS ok');

  app.get('/healthz', () => {
    ping.get();
    return { status: 'ok' };
  });

  registerAuthRoutes(app, { db, scope: 'admin', security, views, allowGuest: false });

  // Accueil : un état rapide ; la navigation se fait par le menu latéral.
  const totals = db.prepare(
    `SELECT (SELECT COUNT(*) FROM users WHERE role = 'user') AS players,
            (SELECT COUNT(*) FROM questions) AS questions,
            (SELECT COUNT(*) FROM exercises) AS exercises,
            (SELECT COUNT(*) FROM daily_challenges) AS daily,
            (SELECT COUNT(*) FROM achievements) AS achievements`,
  );
  app.get('/', (request, reply) => {
    return views.send(reply, 'admin/home', {
      title: 'Console admin',
      username: request.user?.username ?? '',
      csrf: request.session?.data.csrf ?? '',
      totals: totals.get(),
    });
  });

  registerAdminRoutes(app, db, views);
  registerContentRoutes(app, db, views);
  registerExerciseRoutes(app, db, views);
  registerDailyAdminRoutes(app, db, views);
  registerSettingsRoutes(app, db, views);
  registerAchievementRoutes(app, db, views);
  registerMaxwellAdminRoutes(app, db, views);
  registerBackupRoutes(app, db, views, config.backupDir);
  registerStatic(app);

  return app;
}
