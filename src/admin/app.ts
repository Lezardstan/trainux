// Console d'administration. Service séparé du site public.

import type { FastifyInstance } from 'fastify';
import { ipInCidrs } from '../core/cidr.js';
import type { Config } from '../core/config.js';
import type { Db } from '../core/db.js';
import { createBaseApp } from '../core/http.js';

export function buildAdminApp(config: Config, db: Db): FastifyInstance {
  const app = createBaseApp({ config, bodyLimit: 64 * 1024 });

  // Troisième barrière après firewalld et nginx : toute adresse hors du réseau local
  // autorisé est refusée avant le moindre traitement.
  app.addHook('onRequest', async (request, reply) => {
    if (!ipInCidrs(request.ip, config.adminAllowedCidrs)) {
      request.log.warn({ ip: request.ip }, 'accès admin refusé : adresse hors plage');
      return reply.code(403).send({ error: 'Accès refusé' });
    }
  });

  const ping = db.prepare('SELECT 1 AS ok');

  app.get('/healthz', () => {
    ping.get();
    return { status: 'ok' };
  });

  return app;
}
