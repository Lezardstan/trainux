// Défi du jour côté site : éditeur de script à gauche, terminal de test à droite.
// Le joueur est un compte connecté ou un invité. L'état de la page est dans la session, le
// terminal de test en mémoire du service. Seule la validation (script exécuté dans un système
// neuf) peut réussir le défi : ce qui est fait à la main dans le terminal ne compte pas.

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { achievementNames } from '../core/achievements/engine.js';
import { getChallenge, runChallengeScript, SCRIPT_NAME, type StoredChallenge } from '../core/daily-challenges.js';
import {
  challengeOfDay,
  dayOf,
  DRAFT_MAX,
  guestTier,
  isDailyState,
  newDailyState,
  playerTier,
  progressOf,
  recordSuccess,
  terminalKey,
  tiers,
  type DailyState,
} from '../core/daily.js';
import type { Db } from '../core/db.js';
import { checkLabel, MAX_LINE_LENGTH } from '../core/live.js';
import { appendTranscript, terminalLimits, TerminalStore, type Terminal, type TerminalLimits } from '../core/live-terminals.js';
import type { Locale } from '../core/quiz.js';
import { RateLimiter } from '../core/ratelimit.js';
import { reloadSessionData, saveSessionData } from '../core/sessions.js';
import { getSettings, type Settings } from '../core/settings.js';
import type { Views } from '../core/views.js';
import { SCRIPT_COMMANDS } from '../shell/commands/script.js';
import { SCRIPT_SHELL_LIMITS } from '../shell/shell.js';
import { PLAYER } from '../shell/vfs.js';

type Form = Record<string, unknown>;

/** Sortie d'une validation gardée pour l'affichage, en caractères. */
const OUTPUT_KEPT = 8 * 1024;

function text(form: Form, name: string): string {
  const value = form[name];
  return typeof value === 'string' ? value : '';
}

function wantsJson(request: FastifyRequest): boolean {
  return (request.headers.accept ?? '').includes('application/json');
}

/** Limites du mode script : les boucles demandent bien plus d'étapes qu'une ligne du Shell. */
function scriptLimits(settings: Settings): TerminalLimits {
  const base = terminalLimits(settings);
  return {
    ...base,
    shell: { ...SCRIPT_SHELL_LIMITS, maxOutput: base.shell.maxOutput, maxCommands: settings.daily_steps_k * 1000 },
  };
}

/** Arguments affichés comme sur une ligne de commande (entre apostrophes si besoin). */
function quoteArgs(args: readonly string[]): string {
  return args.map((arg) => (/^[A-Za-z0-9_./=:,+-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`)).join(' ');
}

export function registerDailyRoutes(app: FastifyInstance, db: Db, views: Views): TerminalStore {
  const store = new TerminalStore();
  let limiter = { perMinute: 0, limiter: new RateLimiter(1, 60_000) };
  const allow = (key: string, perMinute: number): boolean => {
    if (limiter.perMinute !== perMinute) limiter = { perMinute, limiter: new RateLimiter(perMinute, 60_000, 2000) };
    return limiter.limiter.hit(key).allowed;
  };
  let lineLimiter = { perMinute: 0, limiter: new RateLimiter(1, 60_000) };
  const allowLine = (key: string, perMinute: number): boolean => {
    if (lineLimiter.perMinute !== perMinute) lineLimiter = { perMinute, limiter: new RateLimiter(perMinute, 60_000, 2000) };
    return lineLimiter.limiter.hit(key).allowed;
  };

  const locale = (request: FastifyRequest): Locale => views.locale(request);
  const csrf = (request: FastifyRequest): string => request.session?.data.csrf ?? '';
  const canPlay = (request: FastifyRequest): boolean => request.user !== null || request.session?.kind === 'guest';
  const sessionKey = (request: FastifyRequest): string => request.session?.idHash ?? request.ip;

  const guard = (request: FastifyRequest, reply: FastifyReply): boolean => {
    if (canPlay(request)) return true;
    if (request.method === 'GET') void reply.redirect('/login', 303);
    else void reply.code(403).send({ error: 'Accès refusé' });
    return false;
  };

  const save = (request: FastifyRequest, state: DailyState): void => {
    if (request.session === null) return;
    request.session.data['daily'] = state;
    saveSessionData(db, request.session);
  };

  /**
   * Défi du jour de la session : celui déjà ouvert aujourd'hui, sinon celui du palier du joueur.
   * Un compte qui a déjà réussi le défi du jour (sur un autre appareil) le retrouve réussi.
   */
  const current = (request: FastifyRequest): { state: DailyState; challenge: StoredChallenge } | null => {
    if (request.session === null || !reloadSessionData(db, request.session)) return null;
    const today = dayOf(Date.now());
    const userId = request.user?.id ?? null;
    const stored = request.session.data['daily'];
    const progress = userId === null ? null : progressOf(db, userId, today);
    if (isDailyState(stored) && stored.day === today) {
      const challenge = getChallenge(db, stored.challengeId);
      if (challenge !== null) {
        if (progress?.solvedToday === true && !stored.solved) stored.solved = true;
        return { state: stored, challenge };
      }
    }
    if (isDailyState(stored)) store.close(terminalKey(sessionKey(request), stored));
    let challenge: StoredChallenge | null = null;
    if (progress?.solvedToday === true && progress.todayChallengeId !== null) challenge = getChallenge(db, progress.todayChallengeId);
    if (challenge === null) {
      const tier = userId === null ? guestTier(db) : playerTier(db, userId);
      challenge = tier === null ? null : challengeOfDay(db, today, tier);
    }
    if (challenge === null) return null;
    const state = newDailyState(today, challenge, progress?.solvedToday === true);
    return { state, challenge };
  };

  /** Terminal de test : celui de la session, ou un nouveau à l'état de départ du défi. */
  const terminalOf = (request: FastifyRequest, state: DailyState, challenge: StoredChallenge, settings: Settings): { terminal: Terminal; fresh: boolean } | null => {
    const limits = scriptLimits(settings);
    const key = terminalKey(sessionKey(request), state);
    const nowMs = Date.now();
    const existing = store.get(key, limits, nowMs);
    if (existing !== null) return { terminal: existing, fresh: false };
    try {
      const terminal = store.open(key, challenge.setup, locale(request), limits, nowMs, { commands: SCRIPT_COMMANDS, scripting: true });
      writeScript(terminal, state.draft);
      return { terminal, fresh: true };
    } catch {
      return null;
    }
  };

  /** Copie le script de l'éditeur dans ~/defi.sh (exécutable) du terminal de test. Message d'erreur, ou null. */
  const writeScript = (terminal: Terminal, script: string): string | null => {
    const shell = terminal.shell;
    const actor = shell.actor();
    const home = shell.fs.users.get(PLAYER)?.home ?? '/tmp';
    try {
      shell.fs.writeFile(actor, '/', `${home}/${SCRIPT_NAME}`, script);
      shell.fs.chmod(actor, '/', `${home}/${SCRIPT_NAME}`, 0o755);
      return null;
    } catch (error) {
      return (error as Error).message;
    }
  };

  const labels = (challenge: StoredChallenge, request: FastifyRequest): string[] =>
    challenge.checks.map(
      (check, index) =>
        checkLabel(check, locale(request)) ??
        (challenge.checks.length === 1 ? views.t(request, 'live.check.single') : views.t(request, 'live.check', { n: index + 1 })),
    );

  const readDraft = (body: Form): string => text(body, 'script').replace(/\r\n/g, '\n').slice(0, DRAFT_MAX);

  // --- Page ---

  app.get('/daily-script', (request, reply) => {
    if (!guard(request, reply)) return reply;
    const found = current(request);
    const english = locale(request) === 'en';
    if (found === null) return views.send(reply, 'web/daily-empty', { titleKey: 'daily.title', csrf: csrf(request) });
    const { state, challenge } = found;
    const settings = getSettings(db);
    const access = state.solved ? null : terminalOf(request, state, challenge, settings);
    save(request, state);
    const userId = request.user?.id ?? null;
    const progress = userId === null ? null : progressOf(db, userId, state.day);
    const tier = tiers(db).find((t) => t.rank === challenge.levelRank);
    const passed = state.last?.passed ?? [];
    return views.send(reply, 'web/daily', {
      titleKey: 'daily.title',
      wide: true,
      csrf: csrf(request),
      day: state.day,
      tier: tier === undefined ? '' : english ? tier.nameEn : tier.nameFr,
      guest: userId === null,
      streak: progress?.streak ?? 0,
      bestStreak: progress?.bestStreak ?? 0,
      challengeTitle: english ? challenge.title.en : challenge.title.fr,
      statement: english ? challenge.statement.en : challenge.statement.fr,
      checks: labels(challenge, request).map((label, index) => ({ label, ok: passed[index] === true })),
      command: `bash ${SCRIPT_NAME}${challenge.args.length > 0 ? ` ${quoteArgs(challenge.args)}` : ''}`,
      draft: state.draft,
      draftMax: DRAFT_MAX,
      attempts: state.attempts,
      solved: state.solved,
      reward: state.reward === null ? null : { ...state.reward, unlocked: achievementNames(db, state.reward.unlocked, locale(request)) },
      lastOutput: state.last?.output ?? null,
      lastStatus: state.last?.status ?? null,
      transcript: access?.terminal.transcript ?? '',
      reset: access !== null && access.fresh && state.attempts > 0,
      prompt: access?.terminal.shell.prompt() ?? '',
      maxLine: MAX_LINE_LENGTH,
    });
  });

  // --- Terminal de test ---

  app.post('/daily-script/line', (request, reply) => {
    if (!guard(request, reply)) return reply;
    const json = wantsJson(request);
    const fail = (key: string, status: number, reload: boolean) =>
      json ? reply.code(status).send({ ok: false, error: views.t(request, key), reload }) : reply.redirect('/daily-script', 303);
    const found = current(request);
    if (found === null || found.state.solved) return fail('daily.stale', 409, true);
    const { state, challenge } = found;
    const settings = getSettings(db);
    if (!allowLine(sessionKey(request), settings.live_lines_per_minute)) return fail('live.slow', 429, false);
    const access = terminalOf(request, state, challenge, settings);
    if (access === null) return fail('daily.stale', 409, true);
    const { terminal } = access;
    const typed = text((request.body ?? {}) as Form, 'line').split(/\r?\n/)[0]?.slice(0, MAX_LINE_LENGTH) ?? '';
    const before = terminal.shell.prompt();
    const result = terminal.shell.run(typed);
    const echo = `${before}${typed}\n${result.output}`;
    if (result.clear) terminal.transcript = '';
    else appendTranscript(terminal, echo);
    save(request, state);
    if (!json) return reply.redirect('/daily-script#line', 303);
    return reply.send({ ok: true, reset: access.fresh && state.attempts > 0, echo, prompt: terminal.shell.prompt(), clear: result.clear, exit: result.exit });
  });

  // Exécuter : le script de l'éditeur est copié dans ~/defi.sh puis lancé dans le terminal de test.
  // Rien n'est validé : le terminal garde l'état obtenu, pour que le joueur l'inspecte.
  app.post('/daily-script/try', (request, reply) => {
    if (!guard(request, reply)) return reply;
    const json = wantsJson(request);
    const fail = (key: string, status: number, reload: boolean) =>
      json ? reply.code(status).send({ ok: false, error: views.t(request, key), reload }) : reply.redirect('/daily-script', 303);
    const found = current(request);
    if (found === null || found.state.solved) return fail('daily.stale', 409, true);
    const { state, challenge } = found;
    const settings = getSettings(db);
    state.draft = readDraft((request.body ?? {}) as Form);
    if (!allow(sessionKey(request), settings.daily_runs_per_minute)) {
      save(request, state);
      return fail('daily.slow', 429, false);
    }
    const access = terminalOf(request, state, challenge, settings);
    if (access === null) return fail('daily.stale', 409, true);
    const { terminal } = access;
    const failure = writeScript(terminal, state.draft);
    const line = `bash ~/${SCRIPT_NAME}${challenge.args.length > 0 ? ` ${quoteArgs(challenge.args)}` : ''}`;
    const before = terminal.shell.prompt();
    const output = failure === null ? terminal.shell.run(line).output : `bash: ${SCRIPT_NAME}: ${failure}\n`;
    const echo = `${before}${line}\n${output}`;
    appendTranscript(terminal, echo);
    save(request, state);
    if (!json) return reply.redirect('/daily-script#screen', 303);
    return reply.send({ ok: true, reset: access.fresh && state.attempts > 0, echo, prompt: terminal.shell.prompt(), clear: false, exit: false });
  });

  // Recommencer : le terminal de test revient à l'état de départ du défi.
  app.post('/daily-script/reset', (request, reply) => {
    if (!guard(request, reply)) return reply;
    const found = current(request);
    if (found !== null) {
      const body = (request.body ?? {}) as Form;
      if (typeof body['script'] === 'string') found.state.draft = readDraft(body);
      store.close(terminalKey(sessionKey(request), found.state));
      save(request, found.state);
    }
    return reply.redirect('/daily-script', 303);
  });

  // Valider : le script est exécuté dans un système neuf, puis les objectifs sont contrôlés.
  app.post('/daily-script/check', (request, reply) => {
    if (!guard(request, reply)) return reply;
    const json = wantsJson(request);
    const fail = (key: string, status: number, reload: boolean) =>
      json ? reply.code(status).send({ ok: false, error: views.t(request, key), reload }) : reply.redirect('/daily-script', 303);
    const found = current(request);
    if (found === null) return fail('daily.stale', 409, true);
    const { state, challenge } = found;
    if (state.solved) return fail('daily.already', 409, true);
    const settings = getSettings(db);
    state.draft = readDraft((request.body ?? {}) as Form);
    if (!allow(sessionKey(request), settings.daily_runs_per_minute)) {
      save(request, state);
      return fail('daily.slow', 429, false);
    }
    const limits = scriptLimits(settings);
    let run: ReturnType<typeof runChallengeScript>;
    try {
      run = runChallengeScript(challenge, state.draft, locale(request), limits.shell, limits.fs);
    } catch {
      request.log.warn({ challenge: challenge.slug }, 'défi impossible à ouvrir avec les limites actuelles');
      return fail('daily.stale', 409, true);
    }
    state.attempts += 1;
    const solved = run.passed.length > 0 && run.passed.every((ok) => ok);
    const output = run.result.output.length > OUTPUT_KEPT ? `${run.result.output.slice(0, OUTPUT_KEPT)}\n[…]\n` : run.result.output;
    state.last = { passed: run.passed, output, status: run.result.status };
    let unlocked: string[] = [];
    if (solved) {
      state.solved = true;
      store.close(terminalKey(sessionKey(request), state));
      const userId = request.user?.id ?? null;
      if (userId !== null) {
        const success = recordSuccess(db, settings, userId, state.day, challenge, state.attempts);
        state.reward = { points: success.points, streak: success.streak, unlocked: success.unlocked };
        unlocked = success.unlocked;
      }
    }
    save(request, state);
    if (!json) return reply.redirect(solved ? '/daily-script#solved' : '/daily-script#result', 303);
    return reply.send({
      ok: true,
      passed: run.passed,
      output,
      status: run.result.status,
      attempts: state.attempts,
      solved,
      points: state.reward?.points ?? 0,
      streak: state.reward?.streak ?? 0,
      unlocked: achievementNames(db, unlocked, locale(request)),
    });
  });

  return store;
}
