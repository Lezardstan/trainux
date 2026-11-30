// Maxwell côté site : bulle des pages de jeu, préférences du joueur, présentation.
// Tous les formulaires marchent sans script ; maxwell.js les envoie sans recharger la page.

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Db } from '../core/db.js';
import { isLiveState, type LiveState } from '../core/live.js';
import { accountPrefs, maxwellOn, setAccountPref } from '../core/maxwell/game.js';
import { introBubbles } from '../core/maxwell/engine.js';
import { memoryOf, type Bubble, type MaxwellState } from '../core/maxwell/types.js';
import { isGameState, type GameState } from '../core/quiz.js';
import { reloadSessionData, saveSessionData } from '../core/sessions.js';
import { getSettings, type Settings } from '../core/settings.js';

/** Clés de la session d'un invité. */
const GUEST_QUIET = 'maxwellQuiet';
const GUEST_INTRO = 'maxwellIntroSeen';

/** Pages où l'on peut revenir après un formulaire de Maxwell (liste fermée : aucune redirection ouverte). */
const BACK = new Set(['/', '/profile', '/achievements', '/leaderboard', '/quiz', '/quiz/play', '/quiz/result', '/live', '/live/play', '/live/result']);

/** Vrai si le joueur veut les réactions spontanées (compte : profil ; invité : session). */
export function wantsReactions(db: Db, request: FastifyRequest): boolean {
  if (request.user !== null) return accountPrefs(db, request.user.id).reactions;
  return request.session?.data[GUEST_QUIET] !== true;
}

/** Présentation encore à montrer (compte ou invité qui ne l'a pas refermée). */
export function introPending(db: Db, request: FastifyRequest): boolean {
  if (request.user !== null) return !accountPrefs(db, request.user.id).introSeen;
  return request.session?.kind === 'guest' && request.session.data[GUEST_INTRO] !== true;
}

/** Données du personnage et de sa bulle pour une page de jeu. */
export interface Widget {
  /** Maxwell est actif dans ce mode (réglage de l'admin). */
  readonly on: boolean;
  readonly mode: 'quiz' | 'live';
  readonly bubble: Bubble | null;
  readonly muted: boolean;
  /** Texte grisé dans le terminal (Shell) : préfixe « maxwell: ». */
  readonly terminal: boolean;
}

export function widget(settings: Settings, mode: 'quiz' | 'live', memory: MaxwellState, bubble: Bubble | null = memory.last): Widget {
  const on = maxwellOn(settings, mode === 'quiz' ? 'quiz' : 'shell');
  return { on, mode, bubble: on ? bubble : null, muted: memory.muted, terminal: mode === 'live' };
}

function wantsJson(request: FastifyRequest): boolean {
  return (request.headers.accept ?? '').includes('application/json');
}

export function registerMaxwellRoutes(app: FastifyInstance, db: Db): void {
  const canPlay = (request: FastifyRequest): boolean => request.user !== null || request.session?.kind === 'guest';

  const refuse = (reply: FastifyReply) => reply.code(403).send({ error: 'Accès refusé' });

  /** Partie en cours du mode demandé, relue en base (même règle que les pages de jeu). */
  const gameOf = (request: FastifyRequest, mode: string): GameState | LiveState | null => {
    if (request.session === null || !reloadSessionData(db, request.session)) return null;
    const value = request.session.data[mode === 'live' ? 'live' : 'quiz'];
    if (mode === 'live') return isLiveState(value) ? value : null;
    return isGameState(value) ? value : null;
  };

  const done = (request: FastifyRequest, reply: FastifyReply, back: string) =>
    wantsJson(request) ? reply.send({ ok: true }) : reply.redirect(back, 303);

  /** Fermer la bulle (×) ou faire taire Maxwell pour la partie. */
  for (const [path, mute] of [
    ['/maxwell/dismiss', false],
    ['/maxwell/mute', true],
  ] as const) {
    app.post(path, (request, reply) => {
      if (!canPlay(request)) return refuse(reply);
      const body = (request.body ?? {}) as Record<string, unknown>;
      const mode = body['mode'] === 'live' ? 'live' : 'quiz';
      const state = gameOf(request, mode);
      if (state !== null && request.session !== null) {
        const memory = memoryOf(state);
        memory.last = null;
        if (mute) memory.muted = true;
        request.session.data[mode] = state;
        saveSessionData(db, request.session);
      }
      return done(request, reply, `/${mode}/play`);
    });
  }

  /** Réactions activées ou non (préférence durable : profil d'un compte, session d'un invité). */
  app.post('/maxwell/prefs', (request, reply) => {
    if (!canPlay(request)) return refuse(reply);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const on = body['reactions'] === '1';
    if (request.user !== null) setAccountPref(db, request.user.id, 'reactions', on);
    else if (request.session !== null && reloadSessionData(db, request.session)) {
      request.session.data[GUEST_QUIET] = !on;
      saveSessionData(db, request.session);
    }
    const back = typeof body['back'] === 'string' && BACK.has(body['back']) ? body['back'] : '/';
    return done(request, reply, back);
  });

  /** Présentation refermée : elle ne revient plus. */
  app.post('/maxwell/intro', (request, reply) => {
    if (!canPlay(request)) return refuse(reply);
    if (request.user !== null) setAccountPref(db, request.user.id, 'introSeen', true);
    else if (request.session !== null && reloadSessionData(db, request.session)) {
      request.session.data[GUEST_INTRO] = true;
      saveSessionData(db, request.session);
    }
    return done(request, reply, '/');
  });
}

/** Bulles de la présentation pour l'accueil, ou liste vide. */
export function introFor(db: Db, request: FastifyRequest, locale: 'fr' | 'en'): string[] {
  const settings = getSettings(db);
  if (settings.maxwell_quiz === 0 && settings.maxwell_shell === 0) return [];
  return introPending(db, request) ? introBubbles(db, locale) : [];
}
