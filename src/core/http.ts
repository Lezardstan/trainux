// Base commune aux deux serveurs (site public et console admin).

import Fastify, { type FastifyInstance, type FastifyRequest, type FastifyServerOptions } from 'fastify';
import type { Config } from './config.js';

export interface BaseAppOptions {
  readonly config: Config;
  /** Taille maximale d'un corps de requête, en octets. */
  readonly bodyLimit: number;
  /** Faux pour couper le journal (tests). */
  readonly logger?: boolean | undefined;
  /** Vrai si le navigateur voit ce service en https pour cette requête (en-tête HSTS). */
  readonly secure: (request: FastifyRequest) => boolean;
  /** Certificat et clé : le service sert lui-même le HTTPS (console admin). */
  readonly https?: { readonly cert: Buffer; readonly key: Buffer } | undefined;
}

// Politique de contenu : rien n'est autorisé par défaut. Seuls les fichiers servis par le
// site lui-même sont acceptés. Aucun script ni style en ligne, aucune source externe.
const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "font-src 'self'",
  "connect-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

const MAX_FORM_FIELDS = 200;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export type FormBody = Record<string, string | string[]>;

/** Analyse un corps de formulaire (application/x-www-form-urlencoded). */
export function parseForm(raw: string): FormBody {
  const result = Object.create(null) as FormBody;
  let count = 0;
  for (const [key, value] of new URLSearchParams(raw)) {
    count += 1;
    if (count > MAX_FORM_FIELDS) throw new Error('Formulaire : trop de champs');
    if (key.length === 0 || key.length > 100 || FORBIDDEN_KEYS.has(key)) {
      throw new Error('Formulaire : nom de champ refusé');
    }
    const existing = result[key];
    if (existing === undefined) result[key] = value;
    else if (Array.isArray(existing)) existing.push(value);
    else result[key] = [existing, value];
  }
  return result;
}

export function createBaseApp({ config, bodyLimit, logger, secure, https }: BaseAppOptions): FastifyInstance {
  const options: FastifyServerOptions = {
    logger:
      config.env === 'test' || logger === false
        ? false
        : {
            level: 'info',
            // Ne jamais écrire de cookie ni d'en-tête d'authentification dans les journaux.
            redact: ['req.headers.cookie', 'req.headers.authorization'],
          },
    // L'en-tête X-Forwarded-For n'est cru que s'il vient d'un reverse proxy déclaré
    // (TRAINUX_TRUSTED_PROXIES). Envoyé par n'importe qui d'autre, il est ignoré.
    trustProxy: [...config.trustedProxies],
    bodyLimit,
    // Limites contre les requêtes lentes ou démesurées.
    connectionTimeout: 10_000,
    requestTimeout: 15_000,
    keepAliveTimeout: 5_000,
    routerOptions: { ignoreTrailingSlash: true, maxParamLength: 100 },
  };
  // Avec un certificat, Fastify ouvre un serveur HTTPS (TLS 1.2 au minimum, réglage de Node).
  const app = (
    https === undefined ? Fastify(options) : Fastify({ ...options, https: { cert: https.cert, key: https.key, minVersion: 'TLSv1.2' } } as never)
  ) as FastifyInstance;

  // En-têtes de sécurité posés dès l'arrivée de la requête : ils figurent donc aussi
  // sur les réponses d'erreur (403, 404, 429, 500).
  app.addHook('onRequest', async (request, reply) => {
    reply.header('Content-Security-Policy', CSP);
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    // same-origin : rien n'est envoyé aux autres sites. Ne pas mettre no-referrer : le
    // navigateur enverrait alors « Origin: null » sur nos propres formulaires.
    reply.header('Referrer-Policy', 'same-origin');
    reply.header('Cross-Origin-Opener-Policy', 'same-origin');
    reply.header('Cross-Origin-Resource-Policy', 'same-origin');
    reply.header('Permissions-Policy', 'camera=(), geolocation=(), microphone=()');
    // Pages dynamiques : jamais gardées en cache par le navigateur ou un proxy.
    reply.header('Cache-Control', 'no-store');
    if (secure(request) && config.env === 'production') {
      reply.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
  });

  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string' },
    (_request, body, done) => {
      try {
        done(null, parseForm(body as string));
      } catch (err) {
        done(Object.assign(err as Error, { statusCode: 400 }));
      }
    },
  );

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
