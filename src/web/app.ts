// Serveur public. Ne contient aucune route d'administration.

import type { FastifyInstance } from 'fastify';
import type { Config } from '../core/config.js';
import type { Db } from '../core/db.js';
import { createBaseApp } from '../core/http.js';

export function buildWebApp(config: Config, db: Db): FastifyInstance {
  const app = createBaseApp({ config, bodyLimit: 64 * 1024 });

  const ping = db.prepare('SELECT 1 AS ok');

  // Contrôle de bon fonctionnement : ne révèle rien d'autre que "ok".
  app.get('/healthz', () => {
    ping.get();
    return { status: 'ok' };
  });

  return app;
}
