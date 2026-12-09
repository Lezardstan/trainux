// Rendu des pages HTML avec Eta. Toute valeur affichée avec <%= %> est échappée.
//
// Chaque page reçoit, en plus de ses données :
//   t        fonction de traduction dans la langue du visiteur
//   locale   « fr » ou « en »
//   session  ce qu'il faut au bandeau : pseudo, niveau et rang, mode invité, jeton CSRF
//   v        empreinte des fichiers statiques, à ajouter à leurs adresses

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Eta } from 'eta';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Config } from './config.js';
import { isLocale, loadCatalogs, translator, type Locale, type Translate, type Vars } from './i18n.js';
import { readCookie } from './security.js';
import type { Scope } from './sessions.js';
import { loadStatic } from './static.js';


/** Version de Trainux, lue une fois dans package.json (affichée sur la page de connexion). */
const APP_VERSION: string = (() => {
  try {
    const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../package.json');
    const version = (JSON.parse(fs.readFileSync(file, 'utf8')) as { version?: unknown }).version;
    return typeof version === 'string' && /^[0-9]+\.[0-9]+\.[0-9]+$/.test(version) ? version : '';
  } catch {
    return '';
  }
})();

export type ViewData = Record<string, unknown>;

export const LANG_COOKIE = 'trainux-lang';

/** Ce qu'affiche le cartouche du joueur connecté. */
export interface Badge {
  readonly level: number;
  /** Null si le joueur n'est pas encore classé. */
  readonly rank: number | null;
  /** Date de la photo de profil (sert de version dans l'adresse), ou null s'il n'y en a pas. */
  readonly avatar: number | null;
}

export interface ViewOptions {
  /** Niveau et rang du joueur connecté (site public). */
  readonly badge?: (request: FastifyRequest) => Badge | null;
  /** Réactions de Maxwell voulues par le joueur (menu du bandeau), ou null hors partie possible. */
  readonly maxwell?: (request: FastifyRequest) => boolean | null;
  readonly dir?: string;
}

export interface Views {
  /** Rend la page dans le gabarit commun et l'envoie. titleKey est une clé de traduction. */
  send(reply: FastifyReply, name: string, data: ViewData): FastifyReply;
  /** Langue d'affichage pour cette requête. */
  locale(request: FastifyRequest): Locale;
  /** Traduit un texte dans la langue de la requête. */
  t(request: FastifyRequest, key: string, vars?: Vars): string;
}

/** Dossier views/ à la racine du projet (depuis dist/src/core/). */
export function defaultViewsDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../views');
}

export function createViews(config: Config, scope: Scope, options: ViewOptions = {}): Views {
  const dir = options.dir ?? defaultViewsDir();
  const eta = new Eta({
    views: dir,
    autoEscape: true,
    cache: config.env === 'production',
  });
  const catalogs = loadCatalogs();
  const translators: Record<Locale, Translate> = {
    fr: translator(catalogs, 'fr'),
    en: translator(catalogs, 'en'),
  };
  const layout = scope === 'admin' ? 'admin/layout' : 'layout';
  const version = loadStatic().version;

  // Compte : langue du profil. Visiteur ou invité : cookie posé par le sélecteur de langue.
  // La console admin est en français.
  const locale = (request: FastifyRequest): Locale => {
    if (scope === 'admin') return 'fr';
    if (request.user !== null) return request.user.locale;
    const chosen = readCookie(request.headers.cookie, LANG_COOKIE);
    return isLocale(chosen) ? chosen : 'fr';
  };

  return {
    locale,
    t: (request, key, vars) => translators[locale(request)](key, vars),
    send(reply, name, data) {
      const request = reply.request;
      const current = locale(request);
      const t = translators[current];
      // Partie du site où l'on se trouve : sert au bandeau (boutons des modes, lien en cours).
      const pathname = (request.url.split('?')[0] ?? '/').toLowerCase();
      const under = (prefix: string): boolean => pathname === prefix || pathname.startsWith(`${prefix}/`);
      const common = {
        t,
        locale: current,
        pathname,
        section: under('/quiz') ? 'quiz' : under('/live') ? 'live' : under('/daily-script') ? 'daily' : null,
        // Empreinte des fichiers statiques, ajoutée à leurs adresses (voir static.ts).
        v: version,
        appVersion: APP_VERSION,
        session: {
          username: request.user?.username ?? null,
          userId: request.user?.id ?? null,
          guest: request.session?.kind === 'guest',
          csrf: request.session?.data.csrf ?? null,
          badge: request.user !== null && options.badge ? options.badge(request) : null,
          maxwell: options.maxwell ? options.maxwell(request) : null,
          // Page où revenir après le réglage de Maxwell (le serveur n'accepte qu'une liste fermée).
          back: pathname,
        },
      };
      const title = typeof data['titleKey'] === 'string' ? t(data['titleKey']) : (data['title'] ?? 'Trainux');
      const body = eta.render(name, { ...common, ...data, title });
      const html = eta.render(layout, { ...common, ...data, title, body });
      return reply.type('text/html; charset=utf-8').send(html);
    },
  };
}
