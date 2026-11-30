// Protections appliquées à chaque requête : limitation de débit, contrôle d'origine,
// chargement de la session, jeton CSRF.

import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { loadSessionUser, type AuthUser } from './auth.js';
import type { Config } from './config.js';
import type { Db } from './db.js';
import { RateLimiter } from './ratelimit.js';
import {
  createSession,
  destroySession,
  findSession,
  LIFETIMES,
  type Scope,
  type Session,
  type SessionKind,
} from './sessions.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** Session en cours, ou null. */
    session: Session | null;
    /** Compte connecté, ou null (visiteur ou invité). */
    user: AuthUser | null;
  }
}

export interface RateSetting {
  readonly limit: number;
  readonly windowMs: number;
}

export interface SecurityOptions {
  readonly config: Config;
  readonly db: Db;
  readonly scope: Scope;
  /** Toutes requêtes confondues, par adresse IP. */
  readonly globalRate?: RateSetting;
  /** Tentatives de connexion, par adresse IP. */
  readonly loginRate?: RateSetting;
  /** Vrai : toute page hors publicPaths exige un compte connecté (console admin). */
  readonly requireUser?: boolean;
  /** Routes accessibles sans compte quand requireUser est vrai. */
  readonly publicPaths?: readonly string[];
}

export interface Security {
  /** Retourne la session en cours, ou en crée une anonyme (nécessaire pour un formulaire). */
  ensureSession(request: FastifyRequest, reply: FastifyReply): Session;
  /** Remplace la session en cours par une nouvelle (nouveau jeton : pas de fixation de session). */
  startSession(
    request: FastifyRequest,
    reply: FastifyReply,
    kind: SessionKind,
    userId: number | null,
  ): Session;
  endSession(request: FastifyRequest, reply: FastifyReply): void;
  /** Vrai si une nouvelle tentative de connexion est autorisée pour cette adresse. */
  allowLoginAttempt(request: FastifyRequest, reply: FastifyReply): boolean;
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
// Seules pages permises tant qu'un mot de passe provisoire n'a pas été changé.
const PASSWORD_PATHS = new Set(['/password', '/logout', '/healthz', '/static/:name']);

/**
 * Vrai si le navigateur voit ce service en https : cookies Secure et préfixe __Host-, HSTS.
 * Site public sans adresse imposée : décidé pour chaque requête, d'après la connexion ou
 * l'en-tête X-Forwarded-Proto d'un reverse proxy cru (TRAINUX_TRUSTED_PROXIES).
 */
export function isSecure(config: Config, scope: Scope, request: FastifyRequest): boolean {
  if (config.env !== 'production') return false;
  if (scope === 'admin') return config.adminSecure;
  return config.webSecure ?? request.protocol === 'https';
}

export function cookieName(scope: Scope, secure: boolean): string {
  const base = scope === 'admin' ? 'trainux-admin' : 'trainux';
  // Préfixe __Host- : le navigateur n'accepte le cookie que s'il est Secure, sans domaine,
  // avec Path=/. Un sous-domaine ne peut donc pas l'écraser.
  return secure ? `__Host-${base}` : base;
}

/**
 * Vrai si l'en-tête Origin désigne le service lui-même : une des adresses imposées, ou à
 * défaut le même hôte (nom et port) que celui par lequel la requête est arrivée.
 */
export function isOwnOrigin(origin: string, allowed: ReadonlySet<string> | null, request: FastifyRequest): boolean {
  if (allowed !== null) return allowed.has(origin);
  try {
    const url = new URL(origin);
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.host === request.host;
  } catch {
    return false;
  }
}

/** Lit un cookie dans l'en-tête Cookie. Retourne null s'il est absent. */
export function readCookie(header: string | undefined, name: string): string | null {
  if (header === undefined || header.length > 4096) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function registerSecurity(app: FastifyInstance, options: SecurityOptions): Security {
  const { config, db, scope } = options;
  const imposed = scope === 'admin' ? config.adminOrigins : config.publicOrigin === null ? null : [config.publicOrigin];
  const allowedOrigins = imposed === null ? null : new Set(imposed);
  const globalRate = options.globalRate ?? { limit: 240, windowMs: 60_000 };
  const loginRate = options.loginRate ?? { limit: 10, windowMs: 60_000 };
  const globalLimiter = new RateLimiter(globalRate.limit, globalRate.windowMs);
  const loginLimiter = new RateLimiter(loginRate.limit, loginRate.windowMs);

  const setCookie = (reply: FastifyReply, token: string, maxAge: number): void => {
    const secure = isSecure(config, scope, reply.request);
    const attributes = [`${cookieName(scope, secure)}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${maxAge}`];
    if (secure) attributes.push('Secure');
    reply.header('Set-Cookie', attributes.join('; '));
  };

  const tooMany = (reply: FastifyReply, retryAfter: number): FastifyReply =>
    reply.code(429).header('Retry-After', String(retryAfter)).send({ error: 'Trop de requêtes' });

  app.decorateRequest('session', null);
  app.decorateRequest('user', null);

  // 1. Limitation de débit globale.
  app.addHook('onRequest', async (request, reply) => {
    const decision = globalLimiter.hit(request.ip);
    if (!decision.allowed) return tooMany(reply, decision.retryAfter);
  });

  // 2. Contrôle d'origine : une requête qui modifie quelque chose doit venir du site lui-même.
  app.addHook('onRequest', async (request, reply) => {
    if (SAFE_METHODS.has(request.method)) return;
    const fetchSite = request.headers['sec-fetch-site'];
    const origin = request.headers.origin;
    // Sec-Fetch-Site est posé par le navigateur et ne peut pas être modifié par une page.
    const badFetchSite =
      fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none';
    // Certains réglages du navigateur masquent l'origine (« null ») : on ne l'accepte que
    // si le navigateur certifie par ailleurs que la requête vient du site lui-même.
    const badOrigin =
      origin !== undefined &&
      (origin === 'null' ? fetchSite !== 'same-origin' : !isOwnOrigin(origin, allowedOrigins, request));
    if (badFetchSite || badOrigin) {
      request.log.warn({ ip: request.ip, origin, fetchSite }, 'requête refusée : origine externe');
      return reply.code(403).send({ error: 'Accès refusé' });
    }
  });

  // 3. Chargement de la session et du compte.
  app.addHook('onRequest', async (request, reply) => {
    const token = readCookie(request.headers.cookie, cookieName(scope, isSecure(config, scope, request)));
    if (token === null) return;
    const session = findSession(db, scope, token);
    if (session === null) {
      setCookie(reply, '', 0);
      return;
    }
    if (session.userId !== null) {
      const user = loadSessionUser(db, scope, session.userId);
      if (user === null) {
        // Compte supprimé ou désactivé : la session tombe immédiatement.
        destroySession(db, session.idHash);
        setCookie(reply, '', 0);
        return;
      }
      request.user = user;
    }
    request.session = session;
  });

  // 4. Contrôle d'accès général.
  const requireUser = options.requireUser === true;
  const publicPaths = new Set(options.publicPaths ?? []);
  app.addHook('onRequest', async (request, reply) => {
    const path = request.routeOptions.url ?? '';
    const safe = SAFE_METHODS.has(request.method);
    const deny = (target: string): FastifyReply =>
      safe ? reply.redirect(target, 303) : reply.code(403).send({ error: 'Accès refusé' });
    if (request.user === null) {
      if (requireUser && !publicPaths.has(path)) return deny('/login');
      return;
    }
    // Mot de passe provisoire : rien d'autre n'est accessible avant de l'avoir changé.
    if (request.user.mustChangePassword && !PASSWORD_PATHS.has(path)) return deny('/password');
  });

  // 5. Jeton CSRF : exigé pour toute requête qui modifie quelque chose.
  app.addHook('preValidation', async (request, reply) => {
    if (SAFE_METHODS.has(request.method)) return;
    const body = request.body as Record<string, unknown> | null | undefined;
    const fromBody = body !== null && typeof body === 'object' ? body['_csrf'] : undefined;
    const fromHeader = request.headers['x-csrf-token'];
    const sent = typeof fromBody === 'string' ? fromBody : fromHeader;
    const expected = request.session?.data.csrf;
    if (typeof sent !== 'string' || expected === undefined || !safeEqual(sent, expected)) {
      request.log.warn({ ip: request.ip }, 'requête refusée : jeton CSRF absent ou invalide');
      return reply.code(403).send({ error: 'Accès refusé' });
    }
  });

  const startSession: Security['startSession'] = (request, reply, kind, userId) => {
    if (request.session !== null) destroySession(db, request.session.idHash);
    const { token, session } = createSession(db, scope, kind, userId);
    setCookie(reply, token, LIFETIMES[kind].absolute);
    request.session = session;
    return session;
  };

  return {
    ensureSession: (request, reply) =>
      request.session ?? startSession(request, reply, 'anonymous', null),
    startSession,
    endSession: (request, reply) => {
      if (request.session !== null) destroySession(db, request.session.idHash);
      request.session = null;
      request.user = null;
      setCookie(reply, '', 0);
    },
    allowLoginAttempt: (request, reply) => {
      const decision = loginLimiter.hit(request.ip);
      if (!decision.allowed) reply.header('Retry-After', String(decision.retryAfter));
      return decision.allowed;
    },
  };
}
