// Base commune aux deux serveurs (site public et console admin).

import Fastify, { type FastifyInstance } from 'fastify';
import type { Config } from './config.js';

export interface BaseAppOptions {
  readonly config: Config;
  /** Taille maximale d'un corps de requête, en octets. */
  readonly bodyLimit: number;
}

export function createBaseApp({ config, bodyLimit }: BaseAppOptions): FastifyInstance {
  const app = Fastify({
    logger: config.env === 'test' ? false : { level: 'info' },
    // nginx tourne sur la même machine : on ne fait confiance à l'en-tête
    // X-Forwarded-For que s'il vient d'une adresse locale.
    trustProxy: ['127.0.0.1', '::1'],
    bodyLimit,
    // Limites contre les requêtes lentes ou démesurées.
    connectionTimeout: 10_000,
    requestTimeout: 15_000,
    keepAliveTimeout: 5_000,
    maxParamLength: 100,
    routerOptions: { ignoreTrailingSlash: true },
  });

  // Ne jamais renvoyer le détail d'une erreur interne au client.
  app.setErrorHandler((error, request, reply) => {
    const status =
      typeof (error as { statusCode?: unknown }).statusCode === 'number'
        ? (error as { statusCode: number }).statusCode
        : 500;
    if (status >= 500) {
      request.log.error({ err: error }, 'erreur interne');
      return reply.code(500).send({ error: 'Erreur interne' });
    }
    return reply.code(status).send({ error: 'Requête invalide' });
  });

  app.setNotFoundHandler((_request, reply) => {
    return reply.code(404).send({ error: 'Page introuvable' });
  });

  return app;
}
