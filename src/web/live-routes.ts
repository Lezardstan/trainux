// Test live côté site : réglages, terminal, indices, résultat, bilan.
// Le joueur est un compte connecté ou un invité. L'état de la partie est dans la session,
// le terminal en mémoire du service (voir core/live-terminals.ts).

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { achievementNames } from '../core/achievements/engine.js';
import { listCategories } from '../core/content.js';
import { setupChoices } from './setup-data.js';
import type { Db } from '../core/db.js';
import {
  abandonLive,
  checkLabel,
  currentChecks,
  currentExercise,
  dropExercise,
  finishedExercise,
  hintsLeft,
  isLiveState,
  MAX_LINE_LENGTH,
  nextExercise,
  openTerminal,
  runLine,
  skipExercise,
  startLive,
  terminalKey,
  useHint,
  type LiveState,
} from '../core/live.js';
import { terminalLimits, TerminalStore } from '../core/live-terminals.js';
import { getExercise, type StoredExercise } from '../core/exercises.js';
import { pointsForLevel, type Locale } from '../core/quiz.js';
import { RateLimiter } from '../core/ratelimit.js';
import { reloadSessionData, saveSessionData } from '../core/sessions.js';
import { getSettings } from '../core/settings.js';
import type { Views } from '../core/views.js';

type Form = Record<string, unknown>;
const ID = /^[1-9][0-9]{0,8}$/;

function text(form: Form, name: string): string {
  const value = form[name];
  return typeof value === 'string' ? value : '';
}

function idList(form: Form, name: string): number[] {
  const value = form[name];
  const items = Array.isArray(value) ? value : value === undefined ? [] : [value];
  return items
    .filter((item): item is string => typeof item === 'string' && ID.test(item))
    .slice(0, 100)
    .map(Number);
}

/** Vrai si le navigateur attend du JSON (envoi par live.js) plutôt qu'une page. */
function wantsJson(request: FastifyRequest): boolean {
  return (request.headers.accept ?? '').includes('application/json');
}

export function registerLiveRoutes(app: FastifyInstance, db: Db, views: Views): TerminalStore {
  const store = new TerminalStore();
  // Limiteur propre au terminal, par session ; recréé si l'admin change la limite.
  let limiter = { perMinute: 0, limiter: new RateLimiter(1, 60_000) };
  const allowLine = (key: string, perMinute: number): boolean => {
    if (limiter.perMinute !== perMinute) limiter = { perMinute, limiter: new RateLimiter(perMinute, 60_000, 2000) };
    return limiter.limiter.hit(key).allowed;
  };

  const locale = (request: FastifyRequest): Locale => views.locale(request);
  const csrf = (request: FastifyRequest): string => request.session?.data.csrf ?? '';
  const canPlay = (request: FastifyRequest): boolean => request.user !== null || request.session?.kind === 'guest';

  // Même règle que le quizz : l'état est relu en base au début de chaque traitement, et
  // les traitements sont synchrones, donc aucune autre requête ne s'intercale.
  const getState = (request: FastifyRequest): LiveState | null => {
    if (request.session === null || !reloadSessionData(db, request.session)) return null;
    const value = request.session.data['live'];
    return isLiveState(value) ? value : null;
  };

  const save = (request: FastifyRequest, state: LiveState): void => {
    if (request.session === null) return;
    request.session.data['live'] = state;
    saveSessionData(db, request.session);
  };

  const guard = (request: FastifyRequest, reply: FastifyReply): boolean => {
    if (canPlay(request)) return true;
    if (request.method === 'GET') void reply.redirect('/login', 303);
    else void reply.code(403).send({ error: 'Accès refusé' });
    return false;
  };

  const keyOf = (request: FastifyRequest, state: LiveState): string => terminalKey(request.session?.idHash ?? '', state);

  const checklist = (exercise: StoredExercise, passed: readonly boolean[], request: FastifyRequest) =>
    exercise.checks.map((check, index) => ({
      label:
        checkLabel(check, locale(request)) ??
        (exercise.checks.length === 1 ? views.t(request, 'live.check.single') : views.t(request, 'live.check', { n: index + 1 })),
      ok: passed[index] === true,
    }));

  // --- Réglages et début de partie ---

  const setupPage = (request: FastifyRequest, error: string | null) => {
    const state = getState(request);
    const english = locale(request) === 'en';
    const liveSettings = getSettings(db);
    return {
      titleKey: 'live.title',
      csrf: csrf(request),
      error,
      ...setupChoices(db, request.user?.id ?? null, english, {
        min: liveSettings.live_exercises_min,
        max: liveSettings.live_exercises_max,
        value: liveSettings.live_exercises_default,
      }),
      levelsCss: true,
      categories: listCategories(db).map((category) => ({ ...category, name: english ? category.name_en : category.name_fr })),
      settings: getSettings(db),
      inProgress: state !== null && state.phase !== 'done',
      guest: request.user === null,
    };
  };

  app.get('/live', (request, reply) => {
    if (!guard(request, reply)) return reply;
    return views.send(reply, 'web/live-setup', setupPage(request, null));
  });

  app.post('/live', (request, reply) => {
    if (!guard(request, reply)) return reply;
    const body = (request.body ?? {}) as Form;
    const previous = getState(request);
    const result = startLive(
      db,
      getSettings(db),
      {
        levelId: ID.test(text(body, 'level')) ? Number(text(body, 'level')) : 0,
        categoryIds: idList(body, 'category'),
        count: /^[0-9]{1,3}$/.test(text(body, 'count')) ? Number(text(body, 'count')) : 0,
        random: text(body, 'random') === '1',
      },
      request.user?.id ?? null,
    );
    if (!result.ok) {
      return views.send(reply.code(400), 'web/live-setup', setupPage(request, views.t(request, result.error, result.vars)));
    }
    // Une seule partie à la fois : l'ancienne est arrêtée et ses terminaux fermés.
    if (previous !== null) {
      abandonLive(db, previous);
      store.closePrefix(`${request.session?.idHash ?? ''}:`);
    }
    save(request, result.state);
    return reply.redirect('/live/play', 303);
  });

  // --- Partie ---

  app.get('/live/play', (request, reply) => {
    if (!guard(request, reply)) return reply;
    const state = getState(request);
    if (state === null) return reply.redirect('/live', 303);
    const nowMs = Date.now();
    const english = locale(request) === 'en';

    if (state.phase === 'feedback') {
      const result = state.results.at(-1);
      const exercise = finishedExercise(db, state);
      return views.send(reply, 'web/live-feedback', {
        titleKey: 'live.feedback.title',
        csrf: csrf(request),
        number: state.index + 1,
        total: state.exerciseIds.length,
        last: state.index + 1 >= state.exerciseIds.length,
        score: state.score,
        result,
        exerciseTitle: exercise === null ? views.t(request, 'live.removed') : english ? exercise.title.en : exercise.title.fr,
        seconds: Math.round((result?.durationMs ?? 0) / 1000),
        unlocked: achievementNames(db, result?.unlocked ?? [], locale(request)),
      });
    }

    const exercise = currentExercise(db, state, nowMs);
    if (exercise === null) {
      save(request, state);
      return reply.redirect('/live/result', 303);
    }
    const access = openTerminal(store, keyOf(request, state), exercise, locale(request), terminalLimits(getSettings(db)), nowMs);
    if (access === null) {
      // État de départ trop gros pour les limites actuelles : exercice sauté, sans le compter.
      request.log.warn({ exercise: exercise.slug }, 'exercice impossible à ouvrir avec les limites actuelles');
      dropExercise(db, state);
      save(request, state);
      return reply.redirect('/live/play', 303);
    }
    save(request, state);
    const { terminal, fresh } = access;
    return views.send(reply, 'web/live-play', {
      titleKey: 'live.title',
      csrf: csrf(request),
      number: state.index + 1,
      total: state.exerciseIds.length,
      last: state.index + 1 >= state.exerciseIds.length,
      score: state.score,
      streak: state.streak,
      level: english ? state.levelNameEn : state.levelName,
      exerciseTitle: english ? exercise.title.en : exercise.title.fr,
      statement: english ? exercise.statement.en : exercise.statement.fr,
      hints: exercise.hints.slice(0, state.hintsUsed).map((hint) => (english ? hint.en : hint.fr)),
      hintsLeft: hintsLeft(state, exercise),
      checks: checklist(exercise, currentChecks(exercise, terminal), request),
      // Terminal recréé alors que des commandes avaient déjà été tapées : on le dit.
      reset: fresh && state.commands > 0,
      transcript: terminal.transcript,
      prompt: terminal.shell.prompt(),
      maxLine: MAX_LINE_LENGTH,
    });
  });

  app.post('/live/run', (request, reply) => {
    if (!guard(request, reply)) return reply;
    const json = wantsJson(request);
    const fail = (key: string, status: number, reload: boolean) =>
      json ? reply.code(status).send({ ok: false, error: views.t(request, key), reload }) : reply.redirect('/live/play', 303);
    const state = getState(request);
    if (state === null || state.phase !== 'exercise') return fail('live.stale', 409, true);
    const settings = getSettings(db);
    if (!allowLine(request.session?.idHash ?? request.ip, settings.live_lines_per_minute)) return fail('live.slow', 429, false);

    const nowMs = Date.now();
    const exercise = currentExercise(db, state, nowMs);
    if (exercise === null) {
      save(request, state);
      return fail('live.stale', 409, true);
    }
    const access = openTerminal(store, keyOf(request, state), exercise, locale(request), terminalLimits(settings), nowMs);
    if (access === null) {
      dropExercise(db, state);
      save(request, state);
      return fail('live.stale', 409, true);
    }
    const reset = access.fresh && state.commands > 0;
    const outcome = runLine(db, settings, state, exercise, access.terminal, text((request.body ?? {}) as Form, 'line'), nowMs);
    save(request, state);
    // Exercice réussi : son terminal ne sert plus.
    if (outcome.solved) store.close(keyOf(request, state));
    if (!json) return reply.redirect(outcome.solved ? '/live/play' : '/live/play#line', 303);
    return reply.send({
      ok: true,
      reset,
      echo: outcome.echo,
      prompt: outcome.prompt,
      clear: outcome.clear,
      exit: outcome.exit,
      checks: outcome.checks,
      solved: outcome.solved,
      points: outcome.points,
      score: state.score,
      unlocked: achievementNames(db, outcome.unlocked, locale(request)),
    });
  });

  /** Actions sur l'exercice en cours : indice, recommencer, passer. */
  const action = (path: string, act: (state: LiveState, exercise: StoredExercise, request: FastifyRequest) => void): void => {
    app.post(path, (request, reply) => {
      if (!guard(request, reply)) return reply;
      const state = getState(request);
      if (state === null) return reply.redirect('/live', 303);
      const exercise = currentExercise(db, state, Date.now());
      if (exercise !== null) act(state, exercise, request);
      save(request, state);
      return reply.redirect('/live/play', 303);
    });
  };

  action('/live/hint', (state, exercise) => {
    useHint(state, exercise);
  });

  // Recommencer : le terminal revient à l'état de départ. Les commandes déjà tapées restent comptées.
  // Il est rouvert tout de suite, pour que la page n'annonce pas un terminal perdu.
  action('/live/restart', (state, exercise, request) => {
    store.close(keyOf(request, state));
    const access = openTerminal(store, keyOf(request, state), exercise, locale(request), terminalLimits(getSettings(db)), Date.now());
    if (access === null) dropExercise(db, state);
  });

  // Passer : l'exercice compte comme non réussi et l'on enchaîne directement sur le suivant.
  action('/live/skip', (state, exercise, request) => {
    skipExercise(db, state, exercise, Date.now());
    store.close(keyOf(request, state));
    nextExercise(db, state);
  });

  app.post('/live/next', (request, reply) => {
    if (!guard(request, reply)) return reply;
    const state = getState(request);
    if (state === null) return reply.redirect('/live', 303);
    nextExercise(db, state);
    save(request, state);
    return reply.redirect('/live/play', 303);
  });

  app.post('/live/abandon', (request, reply) => {
    if (!guard(request, reply)) return reply;
    const state = getState(request);
    if (state === null) return reply.redirect('/live', 303);
    abandonLive(db, state);
    store.closePrefix(`${request.session?.idHash ?? ''}:${state.nonce}:`);
    save(request, state);
    return reply.redirect('/live/result', 303);
  });

  app.get('/live/result', (request, reply) => {
    if (!guard(request, reply)) return reply;
    const state = getState(request);
    if (state === null) return reply.redirect('/live', 303);
    if (state.phase !== 'done') return reply.redirect('/live/play', 303);
    const english = locale(request) === 'en';
    const rows = state.results.map((result, index) => {
      const exercise = getExercise(db, result.exerciseId);
      return {
        number: index + 1,
        exerciseTitle: exercise === null ? views.t(request, 'live.removed') : english ? exercise.title.en : exercise.title.fr,
        success: result.success,
        commands: result.commands,
        hintsUsed: result.hintsUsed,
        points: result.points,
      };
    });
    const levelUp = state.levelBefore !== null && state.levelAfter !== null && state.levelAfter > state.levelBefore;
    return views.send(reply, 'web/live-result', {
      titleKey: 'result.title',
      rows,
      score: state.score,
      done: state.results.length,
      total: state.exerciseIds.length,
      solved: state.results.filter((result) => result.success).length,
      bestStreak: state.bestStreak,
      guest: request.user === null,
      unlocked: achievementNames(db, state.unlocked, locale(request)),
      level: state.levelAfter,
      levelUp,
      nextLevelAt: state.levelAfter === null ? null : pointsForLevel(state.levelAfter + 1),
    });
  });

  return store;
}
