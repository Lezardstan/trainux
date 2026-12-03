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
  adviceStatus,
  checkLabel,
  currentChecks,
  currentExercise,
  dropExercise,
  finishedExercise,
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
import { shellAdviceText } from '../core/maxwell/advice.js';
import { gameSummary, maxwellOn } from '../core/maxwell/game.js';
import { memoryOf } from '../core/maxwell/types.js';
import { wantsReactions, widget } from './maxwell-routes.js';

type Form = Record<string, unknown>;
const ID = /^[1-9][0-9]{0,8}$/;
const COUNT = /^[0-9]{1,2}$/;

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

  /** Libellés des objectifs, tels que le joueur les voit (jamais le détail des conditions). */
  const labels = (exercise: StoredExercise, request: FastifyRequest): string[] =>
    exercise.checks.map(
      (check, index) =>
        checkLabel(check, locale(request)) ??
        (exercise.checks.length === 1 ? views.t(request, 'live.check.single') : views.t(request, 'live.check', { n: index + 1 })),
    );

  const checklist = (exercise: StoredExercise, passed: readonly boolean[], request: FastifyRequest) =>
    labels(exercise, request).map((label, index) => ({ label, ok: passed[index] === true }));

  /** Textes des conseils déjà donnés pour l'exercice en cours. */
  const adviceTexts = (state: LiveState, exercise: StoredExercise, request: FastifyRequest): string[] => {
    const names = labels(exercise, request);
    return memoryOf(state).advice.map((item) =>
      shellAdviceText(item, exercise, names, locale(request), (key, vars) => views.t(request, key, vars)),
    );
  };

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
        mx: widget(getSettings(db), 'live', memoryOf(state)),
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
    const settings = getSettings(db);
    const passed = currentChecks(exercise, terminal);
    const status = adviceStatus(state, exercise, passed);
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
      // Exercices d'expressions régulières : pense-bête à droite du bloc central.
      memo: exercise.category === 'regex',
      advice: adviceTexts(state, exercise, request),
      adv: { ...status, used: state.hintsUsed, penalty: settings.score_hint_penalty_percent, maxwell: maxwellOn(settings, 'shell') },
      mx: widget(settings, 'live', memoryOf(state)),
      checks: checklist(exercise, passed, request),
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
    const outcome = runLine(db, settings, state, exercise, access.terminal, text((request.body ?? {}) as Form, 'line'), nowMs, {
      locale: locale(request),
      reactions: maxwellOn(settings, 'shell') && wantsReactions(db, request),
    });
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
      maxwell: outcome.maxwell === null ? null : { kind: outcome.maxwell.kind, tone: outcome.maxwell.tone, text: outcome.maxwell.text },
      advice: { left: outcome.advice.left, more: outcome.advice.more, used: state.hintsUsed },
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

  // Conseil de Maxwell (adresse inchangée). « n » : nombre de conseils affichés par la page ;
  // une demande répétée ou périmée ne compte pas. Les objectifs sont lus dans le terminal.
  app.post('/live/hint', (request, reply) => {
    if (!guard(request, reply)) return reply;
    const state = getState(request);
    if (state === null) return reply.redirect('/live', 303);
    const nowMs = Date.now();
    const exercise = currentExercise(db, state, nowMs);
    const body = (request.body ?? {}) as Form;
    let advice: string | null = null;
    let passed: boolean[] = [];
    if (exercise !== null) {
      const access = openTerminal(store, keyOf(request, state), exercise, locale(request), terminalLimits(getSettings(db)), nowMs);
      passed = access === null ? [] : currentChecks(exercise, access.terminal);
      if (COUNT.test(text(body, 'n')) && useHint(state, exercise, passed, Number(text(body, 'n')))) {
        advice = adviceTexts(state, exercise, request).at(-1) ?? null;
        if (advice !== null) memoryOf(state).last = { kind: 'advice', tone: 'pedagogic', text: advice };
      }
    }
    save(request, state);
    if (wantsJson(request)) {
      const status = exercise === null ? null : adviceStatus(state, exercise, passed);
      return reply.send({ ok: advice !== null, advice, used: state.hintsUsed, left: status?.left ?? 0, more: status?.more ?? false });
    }
    return reply.redirect('/live/play', 303);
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
    const settings = getSettings(db);
    const summary = gameSummary(db, settings, 'shell', state, locale(request), maxwellOn(settings, 'shell') && wantsReactions(db, request));
    save(request, state);
    return views.send(reply, 'web/live-result', {
      titleKey: 'result.title',
      csrf: csrf(request),
      mx: summary === null ? null : widget(settings, 'live', memoryOf(state), summary),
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
