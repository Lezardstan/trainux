// Quizz côté site : réglages, questions, indices, correction, bilan.
// Le joueur est un compte connecté ou un invité. L'état de la partie est dans la session.

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { achievementNames } from '../core/achievements/engine.js';
import { listCategories } from '../core/content.js';
import { setupChoices } from './setup-data.js';
import type { Db } from '../core/db.js';
import {
  abandonGame,
  currentQuestion,
  isGameState,
  loadQuestion,
  nextQuestion,
  pointsForLevel,
  remainingSeconds,
  startGame,
  submitAnswer,
  useHint,
  type GameState,
  type Locale,
} from '../core/quiz.js';
import { reloadSessionData, saveSessionData } from '../core/sessions.js';
import { getSettings } from '../core/settings.js';
import type { Views } from '../core/views.js';
import { quizAdviceStatus, quizAdviceText } from '../core/maxwell/advice.js';
import { gameSummary, maxwellOn, reactToAnswer } from '../core/maxwell/game.js';
import { memoryOf } from '../core/maxwell/types.js';
import { wantsReactions, widget } from './maxwell-routes.js';

type Form = Record<string, unknown>;
const ID = /^[1-9][0-9]{0,8}$/;
const COUNT = /^[0-9]{1,2}$/;

/** Vrai si le navigateur attend du JSON plutôt qu'une page. */
function wantsJson(request: FastifyRequest): boolean {
  return (request.headers.accept ?? '').includes('application/json');
}

function text(form: Form, name: string): string {
  const value = form[name];
  return typeof value === 'string' ? value : '';
}

/** Liste d'identifiants envoyés par des cases à cocher (une valeur ou plusieurs). */
function idList(form: Form, name: string): number[] {
  const value = form[name];
  const items = Array.isArray(value) ? value : value === undefined ? [] : [value];
  return items
    .filter((item): item is string => typeof item === 'string' && ID.test(item))
    .slice(0, 100)
    .map(Number);
}

export function registerQuizRoutes(app: FastifyInstance, db: Db, views: Views): void {
  const locale = (request: FastifyRequest): Locale => views.locale(request);
  const csrf = (request: FastifyRequest): string => request.session?.data.csrf ?? '';

  /** Vrai si la requête vient d'un compte connecté ou d'un invité. */
  const canPlay = (request: FastifyRequest): boolean =>
    request.user !== null || request.session?.kind === 'guest';

  // L'état est relu en base à chaque traitement. Les traitements ci-dessous sont
  // synchrones : entre cette lecture et l'enregistrement, aucune autre requête ne s'intercale.
  const getState = (request: FastifyRequest): GameState | null => {
    if (request.session === null || !reloadSessionData(db, request.session)) return null;
    const value = request.session.data['quiz'];
    return isGameState(value) ? value : null;
  };

  const save = (request: FastifyRequest, state: GameState): void => {
    if (request.session === null) return;
    request.session.data['quiz'] = state;
    saveSessionData(db, request.session);
  };

  /** Renvoie vers la connexion si le visiteur n'est ni connecté ni invité. */
  const guard = (request: FastifyRequest, reply: FastifyReply): boolean => {
    if (canPlay(request)) return true;
    if (request.method === 'GET') void reply.redirect('/login', 303);
    else void reply.code(403).send({ error: 'Accès refusé' });
    return false;
  };

  const setupPage = (request: FastifyRequest, error: string | null) => {
    const settings = getSettings(db);
    const state = getState(request);
    const english = locale(request) === 'en';
    return {
      titleKey: 'quiz.title',
      csrf: csrf(request),
      error,
      ...setupChoices(db, request.user?.id ?? null, english, {
        min: settings.quiz_questions_min,
        max: settings.quiz_questions_max,
        value: settings.quiz_questions_default,
      }),
      timerMode: settings.quiz_timer_mode,
      levelsCss: true,
      categories: listCategories(db).map((category) => ({
        ...category,
        name: english ? category.name_en : category.name_fr,
      })),
      settings,
      inProgress: state !== null && state.phase !== 'done',
      guest: request.user === null,
    };
  };

  app.get('/quiz', (request, reply) => {
    if (!guard(request, reply)) return reply;
    return views.send(reply, 'web/quiz-setup', setupPage(request, null));
  });

  app.post('/quiz', (request, reply) => {
    if (!guard(request, reply)) return reply;
    const body = (request.body ?? {}) as Form;
    const previous = getState(request);
    const result = startGame(
      db,
      getSettings(db),
      {
        levelId: ID.test(text(body, 'level')) ? Number(text(body, 'level')) : 0,
        categoryIds: idList(body, 'category'),
        count: /^[0-9]{1,3}$/.test(text(body, 'count')) ? Number(text(body, 'count')) : 0,
        timed: text(body, 'timed') === '1',
        random: text(body, 'random') === '1',
      },
      request.user?.id ?? null,
    );
    if (!result.ok) {
      const message = views.t(request, result.error, result.vars);
      return views.send(reply.code(400), 'web/quiz-setup', setupPage(request, message));
    }
    // Une seule partie à la fois : l'ancienne, si elle était en cours, est arrêtée.
    if (previous !== null) abandonGame(db, previous);
    save(request, result.state);
    return reply.redirect('/quiz/play', 303);
  });

  app.get('/quiz/play', (request, reply) => {
    if (!guard(request, reply)) return reply;
    const state = getState(request);
    if (state === null) return reply.redirect('/quiz', 303);
    const nowMs = Date.now();

    if (state.phase === 'feedback') {
      const record = state.answers[state.answers.length - 1];
      const question = record === undefined ? null : loadQuestion(db, record.questionId, locale(request));
      const chosen = new Set(record?.selected ?? []);
      return views.send(reply, 'web/quiz-feedback', {
        titleKey: 'feedback.title',
        csrf: csrf(request),
        mx: widget(getSettings(db), 'quiz', memoryOf(state)),
        number: state.index + 1,
        total: state.questionIds.length,
        last: state.index + 1 >= state.questionIds.length,
        score: state.score,
        record,
        unlocked: achievementNames(db, record?.unlocked ?? [], locale(request)),
        question:
          question === null
            ? null
            : {
                text: question.text,
                type: question.type,
                explanation: question.explanation,
                answer: question.answer,
                // Après la réponse seulement : on montre lesquelles étaient justes.
                choices: state.choiceOrder
                  .map((id) => question.choices.find((choice) => choice.id === id))
                  .filter((choice) => choice !== undefined)
                  .map((choice) => ({ text: choice.text, correct: choice.correct, chosen: chosen.has(choice.id) })),
              },
      });
    }

    const question = currentQuestion(db, state, locale(request), nowMs);
    save(request, state);
    if (question === null) return reply.redirect('/quiz/result', 303);
    const settings = getSettings(db);
    const memory = memoryOf(state);
    const translate = (key: string, vars?: Record<string, string | number>) => views.t(request, key, vars);
    const status = quizAdviceStatus(state.maxHints, state.hintsUsed, question, memory);
    return views.send(reply, 'web/quiz-question', {
      titleKey: 'quiz.title',
      csrf: csrf(request),
      number: state.index + 1,
      total: state.questionIds.length,
      score: state.score,
      streak: state.streak,
      level: locale(request) === 'en' ? (state.levelNameEn ?? state.levelName) : state.levelName,
      remaining: remainingSeconds(state, nowMs),
      // Conseils déjà demandés seulement : rien de plus n'est envoyé au navigateur.
      advice: memory.advice.map((item) => quizAdviceText(item, question, translate)),
      adv: { ...status, used: state.hintsUsed, penalty: settings.score_hint_penalty_percent, maxwell: maxwellOn(settings, 'quiz') },
      mx: widget(settings, 'quiz', memory),
      // Ne contient volontairement ni les bonnes réponses ni la réponse attendue.
      question: {
        id: question.id,
        type: question.type,
        category: question.category,
        text: question.text,
        multiple: question.multiple,
        choices: state.choiceOrder
          .map((id) => question.choices.find((choice) => choice.id === id))
          .filter((choice) => choice !== undefined)
          .map((choice) => ({ id: choice.id, text: choice.text, removed: memory.removed.includes(choice.id) })),
      },
    });
  });

  app.post('/quiz/answer', (request, reply) => {
    if (!guard(request, reply)) return reply;
    const state = getState(request);
    if (state === null) return reply.redirect('/quiz', 303);
    const body = (request.body ?? {}) as Form;
    const settings = getSettings(db);
    const given = text(body, 'answer').slice(0, 1000);
    const record = submitAnswer(
      db,
      state,
      settings,
      {
        questionId: ID.test(text(body, 'q')) ? Number(text(body, 'q')) : 0,
        selected: idList(body, 'choice'),
        text: given,
      },
      request.user?.id ?? null,
      Date.now(),
    );
    let maxwell = null;
    if (record !== null) {
      // Réaction de Maxwell : après la correction seulement, jamais avant.
      const question = loadQuestion(db, record.questionId, locale(request));
      memoryOf(state).last = null;
      if (question !== null && maxwellOn(settings, 'quiz') && wantsReactions(db, request)) {
        maxwell = reactToAnswer(db, settings, state, record, question, given, locale(request));
      }
      save(request, state);
    }
    if (wantsJson(request)) {
      return reply.send({ ok: record !== null, maxwell: maxwell === null ? null : { kind: maxwell.kind, tone: maxwell.tone, text: maxwell.text } });
    }
    return reply.redirect('/quiz/play', 303);
  });

  // Conseil de Maxwell (adresse inchangée). « n » : nombre de conseils affichés par la page,
  // « q » : la question ; une demande répétée ou périmée ne compte pas.
  app.post('/quiz/hint', (request, reply) => {
    if (!guard(request, reply)) return reply;
    const state = getState(request);
    if (state === null) return reply.redirect('/quiz', 303);
    const body = (request.body ?? {}) as Form;
    const question = currentQuestion(db, state, locale(request), Date.now());
    let advice: string | null = null;
    if (
      question !== null &&
      COUNT.test(text(body, 'n')) &&
      text(body, 'q') === String(question.id) &&
      useHint(state, question, Number(text(body, 'n')))
    ) {
      const memory = memoryOf(state);
      const item = memory.advice.at(-1);
      advice = item === undefined ? null : quizAdviceText(item, question, (key, vars) => views.t(request, key, vars));
      if (advice !== null) memory.last = { kind: 'advice', tone: 'pedagogic', text: advice };
    }
    save(request, state);
    if (wantsJson(request)) {
      const status = question === null ? null : quizAdviceStatus(state.maxHints, state.hintsUsed, question, memoryOf(state));
      return reply.send({ ok: advice !== null, advice, used: state.hintsUsed, left: status?.left ?? 0, more: status?.more ?? false });
    }
    return reply.redirect('/quiz/play', 303);
  });

  app.post('/quiz/next', (request, reply) => {
    if (!guard(request, reply)) return reply;
    const state = getState(request);
    if (state === null) return reply.redirect('/quiz', 303);
    nextQuestion(db, state);
    save(request, state);
    return reply.redirect('/quiz/play', 303);
  });

  app.post('/quiz/abandon', (request, reply) => {
    if (!guard(request, reply)) return reply;
    const state = getState(request);
    if (state === null) return reply.redirect('/quiz', 303);
    abandonGame(db, state);
    save(request, state);
    return reply.redirect('/quiz/result', 303);
  });

  app.get('/quiz/result', (request, reply) => {
    if (!guard(request, reply)) return reply;
    const state = getState(request);
    if (state === null) return reply.redirect('/quiz', 303);
    if (state.phase !== 'done') return reply.redirect('/quiz/play', 303);
    const rows = state.answers.map((record, index) => ({
      number: index + 1,
      text: loadQuestion(db, record.questionId, locale(request))?.text ?? views.t(request, 'result.removed'),
      correctness: record.correctness,
      points: record.points,
      hintsUsed: record.hintsUsed,
      timedOut: record.timedOut,
    }));
    const levelUp =
      state.levelBefore !== null && state.levelAfter !== null && state.levelAfter > state.levelBefore;
    const settings = getSettings(db);
    const summary = gameSummary(db, settings, 'quiz', state, locale(request), maxwellOn(settings, 'quiz') && wantsReactions(db, request));
    save(request, state);
    return views.send(reply, 'web/quiz-result', {
      titleKey: 'result.title',
      csrf: csrf(request),
      mx: summary === null ? null : widget(settings, 'quiz', memoryOf(state), summary),
      rows,
      score: state.score,
      answered: state.answers.length,
      total: state.questionIds.length,
      correct: state.answers.filter((record) => record.correctness === 1).length,
      bestStreak: state.bestStreak,
      guest: request.user === null,
      unlocked: achievementNames(db, state.unlocked ?? [], locale(request)),
      level: state.levelAfter,
      levelUp,
      nextLevelAt: state.levelAfter === null ? null : pointsForLevel(state.levelAfter + 1),
    });
  });
}
