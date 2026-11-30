// Étape 5 : moteur de quizz, score, niveaux, paramètres.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildAdminApp } from '../src/admin/app.js';
import { importDocuments } from '../src/core/content.js';
import type { Db } from '../src/core/db.js';
import {
  abandonGame,
  computePoints,
  currentQuestion,
  gradeChoices,
  gradeText,
  hintsLeft,
  levelForPoints,
  nextQuestion,
  pointsForLevel,
  startGame,
  submitAnswer,
  useHint,
  type GameState,
} from '../src/core/quiz.js';
import { getSettings, saveSettings } from '../src/core/settings.js';
import { buildWebApp } from '../src/web/app.js';
import { openLevelIds, textColorOn } from '../src/core/levels.js';
import { startLive } from '../src/core/live.js';
import { addUser, ADMIN_PASSWORD, Client, count, extractCsrf, freshDb, LAN_IP, testConfig, USER_PASSWORD, openAllLevels } from './helpers.js';

const config = testConfig();
const T0 = 1_800_000_000_000;

/** Base avec des questions : n réponses libres « q1 »…« qn » (réponse « r1 »…), plus 2 QCM. */
function seeded(freeCount = 6): Db {
  const db = openAllLevels(freshDb());
  const questions: unknown[] = Array.from({ length: freeCount }, (_, i) => ({
    level: 'bac',
    type: 'free',
    text: `q${i + 1}`,
    answer: `r${i + 1}`,
    hints: ['indice A', 'indice B', 'indice C', 'indice D'],
    explanation: `explication ${i + 1}`,
  }));
  questions.push(
    { level: 'expert', type: 'qcm', text: 'unique', choices: [{ text: 'bonne', correct: true }, { text: 'm1' }, { text: 'm2' }] },
    { level: 'expert', type: 'qcm', text: 'multiple', choices: [{ text: 'b1', correct: true }, { text: 'b2', correct: true }, { text: 'm1' }, { text: 'm2' }] },
    { level: 'bac', type: 'free', text: 'désactivée', answer: 'x', enabled: false },
  );
  const report = importDocuments(
    db,
    [
      { category: { slug: 'fichiers' }, questions },
      { category: { slug: 'reseau' }, questions: [{ level: 'bac', type: 'free', text: 'réseau', answer: 'ip' }] },
    ],
    { source: 'import', dryRun: false },
  );
  assert.equal(report.ok, true, report.errors.join('\n'));
  return db;
}

const options = (extra: Record<string, unknown> = {}) => ({
  levelId: 1,
  categoryIds: [1],
  count: 6,
  timed: false,
  random: false,
  ...extra,
});

function begin(db: Db, userId: number | null, extra: Record<string, unknown> = {}): GameState {
  const result = startGame(db, getSettings(db), options(extra), userId);
  assert.ok(result.ok, result.ok ? '' : result.error);
  return result.state;
}

/** Compte joueur créé directement en base (pour les parties à un niveau réservé aux comptes). */
function member(db: Db): number {
  const n = count(db, 'users') + 1;
  return Number(
    db
      .prepare("INSERT INTO users (username, password_hash, role, created_at) VALUES (?, 'x', 'user', 0)")
      .run(`joueur${n}`).lastInsertRowid,
  );
}

/** Affiche la question en cours puis y répond. */
function answer(db: Db, state: GameState, userId: number | null, text: string, at = T0, selected: number[] = []) {
  const question = currentQuestion(db, state, 'fr', at);
  assert.ok(question);
  return submitAnswer(db, state, getSettings(db), { questionId: question.id, selected, text }, userId, at + 1000);
}

const choiceIds = (db: Db, questionText: string, correct: number) =>
  (
    db
      .prepare(
        `SELECT c.id FROM choices c JOIN questions q ON q.id = c.question_id
         WHERE q.text_fr = ? AND c.is_correct = ? ORDER BY c.position`,
      )
      .all(questionText, correct) as Array<{ id: number }>
  ).map((row) => row.id);

// --- Fonctions pures ---

test('niveaux : seuils progressifs (100 × (n − 1)^1,5)', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 10].map(pointsForLevel), [0, 100, 283, 520, 800, 2700]);
  assert.deepEqual([0, 99, 100, 282, 283, 519, 520, 2699, 2700].map(levelForPoints), [1, 1, 2, 2, 3, 3, 4, 9, 10]);
  assert.equal(levelForPoints(1e12), 1000, 'borné');
});

test('score : base, multiplicateur, série plafonnée, malus d’indices', () => {
  const s = getSettings(freshDb());
  const points = (correctness: number, multiplier: number, streak: number, hintsUsed: number) =>
    computePoints({ correctness, multiplier, streak, hintsUsed }, s);
  assert.equal(points(1, 1, 0, 0), 10);
  assert.equal(points(1, 4, 0, 0), 40);
  assert.equal(points(1, 1, 1, 0), 11);
  assert.equal(points(1, 1, 5, 0), 15);
  assert.equal(points(1, 1, 50, 0), 15, 'bonus plafonné à +50 %');
  assert.equal(points(1, 1, 0, 1), 8, '10 × 0,75 arrondi');
  assert.equal(points(1, 2, 0, 2), 10);
  assert.equal(points(1, 1, 0, 4), 0, 'quatre indices : plus de points');
  assert.equal(points(1, 1, 0, 9), 0, 'jamais négatif');
  assert.equal(points(0.5, 2, 0, 0), 10);
  assert.equal(points(0, 4, 5, 0), 0);
  assert.equal(points(-1, 4, 5, 0), 0);
});

test('QCM : justesse partielle', () => {
  assert.equal(gradeChoices([1], [1]), 1);
  assert.equal(gradeChoices([2], [1]), 0);
  assert.equal(gradeChoices([], [1]), 0);
  assert.equal(gradeChoices([1, 2], [1, 2]), 1);
  assert.equal(gradeChoices([1], [1, 2]), 0.5);
  assert.equal(gradeChoices([1, 3], [1, 2]), 0, 'une bonne et une mauvaise s’annulent');
  assert.equal(gradeChoices([1, 2, 3], [1, 2]), 0.5);
  assert.equal(gradeChoices([1, 2, 3, 4], [1, 2]), 0, 'tout cocher ne rapporte rien');
  assert.equal(gradeChoices([1, 1, 1], [1, 2]), 0.5, 'doublons ignorés');
});

test('réponse libre : exacte, espaces de bord ignorés, casse respectée', () => {
  assert.equal(gradeText('  ls -l  ', 'ls -l'), 1);
  assert.equal(gradeText('LS -l', 'ls -l'), 0);
  assert.equal(gradeText('ls  -l', 'ls -l'), 0);
  assert.equal(gradeText('', 'ls'), 0);
});

// --- Démarrage ---

test('démarrage : réglages contrôlés', () => {
  const db = seeded();
  const start = (extra: Record<string, unknown>) => startGame(db, getSettings(db), options(extra), null);
  assert.deepEqual(start({ levelId: 99 }), { ok: false, error: 'quiz.error.level' });
  assert.deepEqual(start({ count: 0 }), { ok: false, error: 'quiz.error.count', vars: { min: 1, max: 50 } });
  assert.equal(start({ categoryIds: [] }).ok, false);
  assert.equal(start({ count: 0 }).ok, false);
  assert.equal(start({ count: 51 }).ok, false);
  assert.equal(start({ count: 2.5 }).ok, false);
  assert.equal(start({ levelId: 2 }).ok, false, 'aucune question à ce niveau');
  assert.equal(start({ categoryIds: [3] }).ok, false, 'aucune question dans cette catégorie');
});

test('démarrage : tirage des questions', () => {
  const db = seeded();
  const ordered = begin(db, null, { count: 4 });
  assert.equal(ordered.questionIds.length, 4);
  assert.deepEqual(ordered.questionIds, [...ordered.questionIds].sort((a, b) => a - b));

  const all = begin(db, null, { count: 50, categoryIds: [1, 4] });
  assert.equal(all.questionIds.length, 7, 'moins de questions que demandé : partie plus courte');
  assert.equal(count(db, 'questions', `id IN (${all.questionIds.join(',')}) AND enabled = 0`), 0);

  const orders = new Set<string>();
  for (let i = 0; i < 20; i++) orders.add(begin(db, null, { random: true }).questionIds.join(','));
  assert.ok(orders.size > 1, 'ordre aléatoire');
});

test('démarrage : le chrono suit la règle de l’admin', () => {
  const db = seeded();
  assert.equal(begin(db, null, { timed: true }).timed, true);
  assert.equal(begin(db, null, { timed: false }).timed, false);
  saveSettings(db, { quiz_timer_mode: 2 });
  assert.equal(begin(db, null, { timed: false }).timed, true, 'imposé');
  saveSettings(db, { quiz_timer_mode: 0 });
  assert.equal(begin(db, null, { timed: true }).timed, false, 'interdit');
});

// --- Déroulement ---

test('partie d’un compte : réponses, série, points et niveau enregistrés', async () => {
  const db = seeded(12);
  const userId = await addUser(db, 'alice');
  const state = begin(db, userId, { count: 12 });
  const given = ['r1', 'r2', 'faux', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9', 'r10', 'r11', 'r12'];
  const points: number[] = [];
  for (const text of given) {
    const record = answer(db, state, userId, text);
    assert.ok(record);
    points.push(record.points);
    nextQuestion(db, state);
  }
  assert.deepEqual(points, [10, 11, 0, 10, 11, 12, 13, 14, 15, 15, 15, 15]);
  assert.equal(state.phase, 'done');
  assert.equal(state.score, 141);
  assert.equal(state.bestStreak, 9);
  assert.deepEqual([state.levelBefore, state.levelAfter], [1, 2]);

  assert.equal(count(db, 'game_answers', `game_id = ${state.gameId}`), 12);
  const game = db.prepare('SELECT score, ended_at, mode FROM games WHERE id = ?').get(state.gameId) as Record<string, unknown>;
  assert.equal(game['score'], 141);
  assert.notEqual(game['ended_at'], null);
  assert.deepEqual(db.prepare('SELECT points, level, best_streak FROM user_stats WHERE user_id = ?').get(userId), {
    points: 141,
    level: 2,
    best_streak: 9,
  });
});

test('partie d’un invité : rien n’est écrit en base', () => {
  const db = seeded();
  const state = begin(db, null);
  for (let i = 1; i <= 6; i++) {
    assert.ok(answer(db, state, null, `r${i}`));
    nextQuestion(db, state);
  }
  assert.equal(state.phase, 'done');
  assert.equal(state.score, 10 + 11 + 12 + 13 + 14 + 15);
  assert.equal(state.levelAfter, null);
  for (const table of ['games', 'game_answers', 'user_stats']) assert.equal(count(db, table), 0, table);
});

test('une réponse ne compte qu’une fois, et seulement pour la question en cours', async () => {
  const db = seeded();
  const userId = await addUser(db, 'alice');
  const state = begin(db, userId);
  const settings = getSettings(db);
  const first = currentQuestion(db, state, 'fr', T0);
  assert.ok(first);
  const send = (questionId: number, text: string) =>
    submitAnswer(db, state, settings, { questionId, selected: [], text }, userId, T0 + 500);

  assert.equal(send(state.questionIds[1] as number, 'r2'), null, 'pas la question en cours');
  assert.equal(send(999999, 'r1'), null);
  assert.ok(send(first.id, 'r1'));
  assert.equal(send(first.id, 'r1'), null, 'second envoi ignoré');
  assert.equal(count(db, 'game_answers'), 1);
  assert.equal(state.score, 10);

  // Pas encore affichée : on ne peut pas répondre à la suivante sans l'avoir vue.
  nextQuestion(db, state);
  assert.equal(send(state.questionIds[1] as number, 'r2'), null);
});

test('niveaux : verrouillés selon les points du compte, trois premiers pour un invité', () => {
  const db = freshDb(); // seuils de départ : 0, 200, 500, 800, 1000 points
  const ids = (db.prepare('SELECT id FROM levels ORDER BY rank').all() as Array<{ id: number }>).map((row) => row.id);
  assert.deepEqual([...openLevelIds(db, null)], ids.slice(0, 3), 'invité : les trois premiers, sans points');
  const userId = member(db);
  assert.deepEqual([...openLevelIds(db, userId)], ids.slice(0, 1), 'compte sans points : le premier seulement');
  db.prepare('INSERT INTO user_stats (user_id, points, level, best_streak) VALUES (?, 799, 1, 0)').run(userId);
  assert.deepEqual([...openLevelIds(db, userId)], ids.slice(0, 3));
  db.prepare('UPDATE user_stats SET points = 1000 WHERE user_id = ?').run(userId);
  assert.deepEqual([...openLevelIds(db, userId)], ids, '1000 points : tout est ouvert');
  // Le serveur refuse un niveau verrouillé, quoi qu'envoie la page.
  const guest = startGame(db, getSettings(db), options({ levelId: ids[3] }), null);
  assert.deepEqual(guest, { ok: false, error: 'quiz.error.locked' });
  const newcomer = member(db);
  assert.deepEqual(startGame(db, getSettings(db), options({ levelId: ids[1] }), newcomer), { ok: false, error: 'quiz.error.locked' });
  assert.deepEqual(startLive(db, getSettings(db), { levelId: ids[1] as number, categoryIds: [1], count: 1, random: false }, newcomer), {
    ok: false,
    error: 'quiz.error.locked',
  });
  // Couleur de texte lisible sur chaque couleur de niveau.
  assert.deepEqual(['#FEB8B8', '#FE8B8B', '#FD5D5D', '#FC0303', '#740101'].map(textColorOn), ['#1A0000', '#1A0000', '#1A0000', '#1A0000', '#FFFFFF']);
});

test('indices : limités par le niveau et par la question, et pénalisants', () => {
  const db = seeded();
  const state = begin(db, null);
  const question = currentQuestion(db, state, 'fr', T0);
  assert.ok(question);
  assert.equal(hintsLeft(state, question), 3, 'niveau BAC : 3 indices, la question en a 4');
  assert.deepEqual([useHint(state, question), useHint(state, question), useHint(state, question)], [true, true, true]);
  assert.equal(useHint(state, question), false);
  assert.equal(state.hintsUsed, 3);
  const record = answer(db, state, null, 'r1');
  assert.equal(record?.points, 3, '10 × (1 − 75 %) arrondi');
  assert.equal(useHint(state, question), false, 'pas d’indice après la réponse');
  nextQuestion(db, state);
  assert.equal(state.hintsUsed, 0, 'compteur remis à zéro');

  const expert = begin(db, member(db), { levelId: 5 });
  const hard = currentQuestion(db, expert, 'fr', T0);
  assert.ok(hard);
  assert.equal(useHint(expert, hard), false, 'niveau Expert : aucun indice');
});

test('chrono : hors délai = zéro point et série perdue', () => {
  const db = seeded();
  const state = begin(db, null, { timed: true });
  const settings = getSettings(db);
  const send = (text: string, shownAt: number, at: number) => {
    const question = currentQuestion(db, state, 'fr', shownAt);
    assert.ok(question);
    const record = submitAnswer(db, state, settings, { questionId: question.id, selected: [], text }, null, at);
    nextQuestion(db, state);
    return record;
  };
  assert.equal(send('r1', T0, T0 + 59_000)?.points, 10);
  assert.equal(send('r2', T0, T0 + 61_500)?.points, 11, 'dans la marge de 2 s');
  const late = send('r3', T0, T0 + 62_001);
  assert.deepEqual([late?.timedOut, late?.points, late?.correctness], [true, 0, 0]);
  assert.equal(state.streak, 0);

  // Recharger la page ne relance pas le chrono.
  const question = currentQuestion(db, state, 'fr', T0);
  currentQuestion(db, state, 'fr', T0 + 30_000);
  assert.equal(state.shownAt, T0);
  assert.ok(question);
});

test('QCM : points partiels, réponses étrangères ignorées, triche sur question unique', () => {
  const db = seeded();
  const good = choiceIds(db, 'multiple', 1);
  const bad = choiceIds(db, 'multiple', 0);
  const single = choiceIds(db, 'unique', 1);
  const singleBad = choiceIds(db, 'unique', 0);

  const play = (text: string, selected: number[]) => {
    const state = begin(db, member(db), { levelId: 5, count: 2 });
    for (;;) {
      const question = currentQuestion(db, state, 'fr', T0);
      assert.ok(question);
      const record = submitAnswer(db, state, getSettings(db), { questionId: question.id, selected: question.text === text ? selected : [], text: '' }, null, T0);
      if (question.text === text) return record;
      nextQuestion(db, state);
    }
  };
  assert.deepEqual([play('multiple', good)?.correctness, play('multiple', good)?.points], [1, 40]);
  assert.deepEqual([play('multiple', [good[0] as number])?.correctness, play('multiple', [good[0] as number])?.points], [0.5, 20]);
  assert.equal(play('multiple', [...good, ...bad])?.correctness, 0);
  assert.equal(play('multiple', [...good, ...single, 999999])?.correctness, 1, 'identifiants d’une autre question ignorés');
  assert.equal(play('unique', single)?.correctness, 1);
  assert.equal(play('unique', [...single, singleBad[0] as number])?.correctness, 0, 'deux cases sur une question à réponse unique');
  assert.equal(play('unique', [])?.correctness, 0);
});

test('question retirée en cours de partie : sautée', () => {
  const db = seeded();
  const state = begin(db, null);
  db.prepare('UPDATE questions SET enabled = 0 WHERE id = ?').run(state.questionIds[0]);
  db.prepare('DELETE FROM questions WHERE id = ?').run(state.questionIds[1]);
  const question = currentQuestion(db, state, 'fr', T0);
  assert.equal(question?.id, state.questionIds[2]);
  assert.equal(state.index, 2);
});

test('abandon : la partie s’arrête, les points acquis restent', async () => {
  const db = seeded();
  const userId = await addUser(db, 'alice');
  const state = begin(db, userId);
  answer(db, state, userId, 'r1');
  abandonGame(db, state);
  assert.equal(state.phase, 'done');
  assert.equal(count(db, 'games', 'ended_at IS NOT NULL AND score = 10'), 1);
  assert.equal(count(db, 'user_stats', 'points = 10'), 1);
  assert.equal(currentQuestion(db, state, 'fr', T0), null);
});

// --- Paramètres ---

test('paramètres : valeurs par défaut, enregistrement, bornes', () => {
  const db = freshDb();
  const defaults = getSettings(db);
  assert.deepEqual(
    [defaults.quiz_questions_default, defaults.quiz_timer_mode, defaults.score_base_points, defaults.score_hint_penalty_percent],
    [10, 1, 10, 25],
  );
  assert.deepEqual(saveSettings(db, { score_base_points: 20, quiz_questions_max: 30 }), []);
  assert.equal(getSettings(db).score_base_points, 20);
  assert.equal(computePoints({ correctness: 1, multiplier: 1, streak: 0, hintsUsed: 0 }, getSettings(db)), 20);

  assert.equal(saveSettings(db, { score_base_points: 0 }).length, 1);
  assert.equal(saveSettings(db, { score_base_points: 1.5 }).length, 1);
  assert.equal(saveSettings(db, { score_base_points: Number.NaN }).length, 1);
  assert.equal(saveSettings(db, { quiz_timer_mode: 3 }).length, 1);
  assert.equal(saveSettings(db, { quiz_questions_min: 40 }).length, 2, 'min > max et défaut hors bornes');
  assert.equal(getSettings(db).score_base_points, 20, 'rien n’a changé après un refus');

  // Valeur corrompue en base : on retombe sur la valeur par défaut.
  db.prepare("UPDATE settings SET value = '\"x\"' WHERE key = 'score_base_points'").run();
  assert.equal(getSettings(db).score_base_points, 10);
});

// --- Parcours sur le site ---

async function site(freeCount = 3) {
  const db = seeded(freeCount);
  await addUser(db, 'alice');
  const app = buildWebApp(config, db);
  return { db, app };
}

async function asUser(app: ReturnType<typeof buildWebApp>) {
  const client = new Client(app);
  await client.login('alice', USER_PASSWORD);
  return { client, csrf: extractCsrf((await client.get('/quiz')).body) };
}

async function asGuest(app: ReturnType<typeof buildWebApp>) {
  const client = new Client(app);
  await client.post('/guest', { _csrf: await client.csrf() });
  return { client, csrf: extractCsrf((await client.get('/quiz')).body) };
}

const setup = (csrf: string, extra: Record<string, string> = {}) => ({ _csrf: csrf, level: '1', category: '1', count: '3', ...extra });

/** Lit le numéro de la question affichée. */
function questionId(html: string): string {
  const match = /name="q" value="([0-9]+)"/.exec(html);
  assert.ok(match, 'page de question attendue');
  return match[1] as string;
}

test('site : partie complète d’un compte', async () => {
  const { db, app } = await site();
  const { client, csrf } = await asUser(app);
  const started = await client.post('/quiz', setup(csrf));
  assert.equal(started.headers.location, '/quiz/play');

  for (const [index, given] of ['r1', 'mauvais', 'r3'].entries()) {
    const page = (await client.get('/quiz/play')).body;
    assert.match(page, new RegExp(`Question ${index + 1} sur 3`));
    const sent = await client.post('/quiz/answer', { _csrf: csrf, q: questionId(page), answer: given });
    assert.equal(sent.headers.location, '/quiz/play');
    const feedback = (await client.get('/quiz/play')).body;
    assert.match(feedback, given === 'mauvais' ? /Mauvaise réponse/ : /Bonne réponse/);
    assert.match(feedback, new RegExp(`Réponse attendue : <code>r${index + 1}</code>`));
    assert.match(feedback, new RegExp(`explication ${index + 1}`));
    await client.post('/quiz/next', { _csrf: csrf });
  }
  assert.equal((await client.get('/quiz/play')).headers.location, '/quiz/result');
  const result = (await client.get('/quiz/result')).body;
  assert.match(result, /Score : <strong>20<\/strong>/);
  assert.match(result, /Bonnes réponses : 2 sur 3/);
  assert.match(result, /niveau <strong>1<\/strong>/);
  assert.equal(count(db, 'game_answers'), 3);
  assert.equal(count(db, 'user_stats', 'points = 20'), 1);
  await app.close();
});

test('site : partie d’un invité, sans trace en base', async () => {
  const { db, app } = await site();
  const { client, csrf } = await asGuest(app);
  await client.post('/quiz', setup(csrf, { count: '2' }));
  for (const given of ['r1', 'r2']) {
    const page = (await client.get('/quiz/play')).body;
    await client.post('/quiz/answer', { _csrf: csrf, q: questionId(page), answer: given });
    await client.post('/quiz/next', { _csrf: csrf });
  }
  const result = (await client.get('/quiz/result')).body;
  assert.match(result, /Score : <strong>21<\/strong>/);
  // L'apostrophe est échappée dans la page (&#39;), comme tout texte affiché.
  assert.match(result, /ce score n&#39;est pas enregistré/);
  for (const table of ['games', 'game_answers', 'user_stats']) assert.equal(count(db, table), 0, table);
  await app.close();
});

test('site : la page de question ne contient jamais la réponse', async () => {
  const { db, app } = await site();
  const { client, csrf } = await asUser(app);
  await client.post('/quiz', setup(csrf));
  // Les jetons CSRF sont aléatoires : on les retire, ils pourraient contenir « r1 » par hasard.
  const withoutTokens = (html: string) => html.replace(/name="_csrf" value="[^"]*"/g, '');
  const free = withoutTokens((await client.get('/quiz/play')).body);
  assert.ok(!/r1|explication/.test(free), 'ni la réponse attendue ni l’explication');
  assert.ok(!free.includes('indice A'), 'aucun indice avant de le demander');

  await client.post('/quiz', setup(csrf, { level: '5', count: '2' }));
  for (let i = 0; i < 2; i++) {
    const page = (await client.get('/quiz/play')).body;
    assert.ok(!/juste|fausse|correct/i.test(withoutTokens(page).replace('Plusieurs réponses sont justes.', '')), 'aucune marque de bonne réponse');
    assert.match(page, /type="(radio|checkbox)" name="choice"/);
    await client.post('/quiz/answer', { _csrf: csrf, q: questionId(page) });
    await client.post('/quiz/next', { _csrf: csrf });
  }
  assert.equal(count(db, 'game_answers'), 2);
  await app.close();
});

test('site : double envoi simultané de la même bonne réponse, compté une seule fois', async () => {
  const { db, app } = await site();
  const { client, csrf } = await asUser(app);
  await client.post('/quiz', setup(csrf));
  const q = questionId((await client.get('/quiz/play')).body);
  await Promise.all(Array.from({ length: 10 }, () => client.post('/quiz/answer', { _csrf: csrf, q, answer: 'r1' })));
  assert.equal(count(db, 'game_answers'), 1);
  assert.equal(count(db, 'user_stats', 'points = 10'), 1);

  // Rejouer la requête après coup ne rapporte rien non plus.
  await client.post('/quiz/answer', { _csrf: csrf, q, answer: 'r1' });
  await client.post('/quiz/next', { _csrf: csrf });
  await client.post('/quiz/answer', { _csrf: csrf, q, answer: 'r1' });
  assert.equal(count(db, 'user_stats', 'points = 10'), 1);
  await app.close();
});

test('site : indices demandés, affichés un par un et limités', async () => {
  const { app } = await site();
  const { client, csrf } = await asGuest(app);
  await client.post('/quiz', setup(csrf));
  let page = (await client.get('/quiz/play')).body;
  assert.match(page, /<form method="post" action="\/quiz\/hint" class="hint-corner" id="hint-form">/);
  assert.match(page, /<button type="submit" class="hint" id="hint-button" title="3 conseil\(s\) restant\(s\)\. Chaque conseil retire 25 % des points de la question\."[^>]*>Demander à Maxwell \(3\)<\/button>/);
  // Menu « Options » : arrêter la partie.
  assert.match(page, /<details class="badge game-menu">[\s\S]*action="\/quiz\/abandon"[\s\S]*Arrêter la partie[\s\S]*<\/details>/);
  const q = questionId(page);
  // Sans le nombre de conseils déjà vus, ou pour une autre question : rien n'est donné.
  await client.post('/quiz/hint', { _csrf: csrf });
  await client.post('/quiz/hint', { _csrf: csrf, n: '0', q: '999999' });
  assert.ok(!(await client.get('/quiz/play')).body.includes('indice A'));
  // Huit demandes identiques envoyées en même temps : un seul conseil, compté une fois.
  await Promise.all(Array.from({ length: 8 }, () => client.post('/quiz/hint', { _csrf: csrf, n: '0', q })));
  page = (await client.get('/quiz/play')).body;
  assert.ok(page.includes('indice A') && !page.includes('indice B'));
  assert.match(page, /Demander à Maxwell \(2\)/);
  for (const n of ['1', '2', '3']) await client.post('/quiz/hint', { _csrf: csrf, n, q });
  page = (await client.get('/quiz/play')).body;
  assert.ok(page.includes('indice A') && page.includes('indice C') && !page.includes('indice D'));
  assert.ok(!page.includes('action="/quiz/hint"'), 'plus de conseil disponible : bouton retiré');
  await client.post('/quiz/answer', { _csrf: csrf, q, answer: 'r1' });
  assert.match((await client.get('/quiz/play')).body, /Points gagnés : <strong>3<\/strong> \(conseils utilisés : 3\)/);
  await app.close();
});

test('site : chrono affiché, script servi, temps écoulé sanctionné', async () => {
  const { db, app } = await site();
  const { client, csrf } = await asGuest(app);
  await client.post('/quiz', setup(csrf, { timed: '1' }));
  const page = (await client.get('/quiz/play')).body;
  assert.match(page, /id="timer" data-remaining="60"/);
  assert.match(page, /<script src="\/static\/quiz\.js\?v=[0-9a-f]{12}" defer><\/script>/);
  assert.ok(!/<script(?![^>]*\ssrc=)/.test(page), 'aucun script en ligne');

  // On recule l'heure d'affichage en base pour simuler une réponse tardive.
  const row = db.prepare('SELECT id_hash, data FROM sessions').get() as { id_hash: string; data: string };
  const data = JSON.parse(row.data) as { quiz: GameState };
  data.quiz.shownAt = Date.now() - 120_000;
  db.prepare('UPDATE sessions SET data = ? WHERE id_hash = ?').run(JSON.stringify(data), row.id_hash);
  await client.post('/quiz/answer', { _csrf: csrf, q: questionId(page), answer: 'r1' });
  const feedback = (await client.get('/quiz/play')).body;
  assert.match(feedback, /Temps écoulé/);
  assert.match(feedback, /Points gagnés : <strong>0<\/strong>/);

  const untimed = await asGuest(app);
  await untimed.client.post('/quiz', setup(untimed.csrf));
  assert.ok(!(await untimed.client.get('/quiz/play')).body.includes('quiz.js'), 'pas de compte à rebours sans chrono');
  await app.close();
});

test('site : fichiers statiques limités à la liste connue', async () => {
  const { app } = await site();
  const client = new Client(app);
  const script = await client.get('/static/quiz.js');
  assert.equal(script.statusCode, 200);
  assert.match(script.headers['content-type'] as string, /^text\/javascript/);
  assert.equal(script.headers['x-content-type-options'], 'nosniff');
  assert.ok(!script.body.includes('eval(') && !script.body.includes('innerHTML'));
  for (const name of ['absent.js', '..%2Fpackage.json', '%2e%2e%2f%2e%2e%2fpackage.json', 'quiz.js%00.css', '.env', 'QUIZ.JS']) {
    assert.equal((await client.get(`/static/${name}`)).statusCode, 404, name);
  }
  assert.equal((await client.get('/static/../package.json')).statusCode, 404);
  // « /static/.. » est ramené à « / » par la normalisation des adresses : c'est la page d'accueil.
  assert.ok(!(await client.get('/static/..')).body.includes('dependencies'));
  await app.close();
});

test('site : réglages invalides refusés, bornes de l’admin appliquées', async () => {
  const { db, app } = await site();
  const { client, csrf } = await asGuest(app);
  for (const extra of [{ level: '99' }, { level: 'x' }, { category: '999' }, { count: '0' }, { count: '51' }, { count: '-3' }, { count: '1e1' }, { level: '2' }]) {
    assert.equal((await client.post('/quiz', setup(csrf, extra))).statusCode, 400, JSON.stringify(extra));
  }
  const noCategory = await client.post('/quiz', { _csrf: csrf, level: '1', count: '3' });
  assert.equal(noCategory.statusCode, 400);
  assert.match(noCategory.body, /au moins une catégorie/);

  saveSettings(db, { quiz_questions_max: 2, quiz_questions_default: 2 });
  assert.equal((await client.post('/quiz', setup(csrf, { count: '3' }))).statusCode, 400);
  assert.equal((await client.post('/quiz', setup(csrf, { count: '2' }))).statusCode, 303);
  await app.close();
});

test('site : le quizz exige un compte ou le mode invité, et un jeton CSRF', async () => {
  const { app } = await site();
  const visitor = new Client(app);
  for (const url of ['/quiz', '/quiz/play', '/quiz/result']) {
    const res = await visitor.get(url);
    assert.deepEqual([res.statusCode, res.headers.location], [303, '/login'], url);
  }
  const token = await visitor.csrf(); // session anonyme
  for (const url of ['/quiz', '/quiz/answer', '/quiz/hint', '/quiz/next', '/quiz/abandon']) {
    assert.equal((await visitor.post(url, { _csrf: token, level: '1', category: '1', count: '3' })).statusCode, 403, url);
  }
  const { client } = await asGuest(app);
  for (const url of ['/quiz', '/quiz/answer', '/quiz/hint', '/quiz/next', '/quiz/abandon']) {
    assert.equal((await client.post(url, { level: '1', category: '1', count: '3' })).statusCode, 403, `${url} sans jeton`);
  }
  await app.close();
});

test('site : sans partie, les pages renvoient aux réglages ; arrêt et reprise', async () => {
  const { app } = await site();
  const { client, csrf } = await asGuest(app);
  for (const url of ['/quiz/play', '/quiz/result']) assert.equal((await client.get(url)).headers.location, '/quiz', url);
  for (const url of ['/quiz/answer', '/quiz/hint', '/quiz/next', '/quiz/abandon']) {
    assert.equal((await client.post(url, { _csrf: csrf })).headers.location, '/quiz', url);
  }
  await client.post('/quiz', setup(csrf));
  assert.equal((await client.get('/quiz/result')).headers.location, '/quiz/play', 'pas de bilan avant la fin');
  assert.match((await client.get('/quiz')).body, /Une partie est en cours/);
  const page = (await client.get('/quiz/play')).body;
  await client.post('/quiz/answer', { _csrf: csrf, q: questionId(page), answer: 'r1' });
  assert.equal((await client.post('/quiz/abandon', { _csrf: csrf })).headers.location, '/quiz/result');
  assert.match((await client.get('/quiz/result')).body, /partie arrêtée avant la fin, 3 questions prévues/);
  await app.close();
});

test('site : le texte des questions est échappé', async () => {
  const db = freshDb();
  const evil = '<script>alert(1)</script> cat < a > b';
  importDocuments(
    db,
    [{ category: { slug: 'fichiers' }, questions: [{ level: 'bac', type: 'qcm', text: evil, choices: [{ text: `${evil} 1`, correct: true }, { text: `${evil} 2` }], hints: [evil], explanation: evil }] }],
    { source: 'import', dryRun: false },
  );
  const app = buildWebApp(config, db);
  const { client, csrf } = await asGuest(app);
  await client.post('/quiz', setup(csrf, { count: '1' }));
  await client.post('/quiz/hint', { _csrf: csrf, n: '0', q: questionId((await client.get('/quiz/play')).body) });
  const page = (await client.get('/quiz/play')).body;
  assert.match(page, /<li>&lt;script&gt;alert\(1\)&lt;\/script&gt; cat &lt; a &gt; b<\/li>/, 'conseil (indice écrit) échappé');
  await client.post('/quiz/answer', { _csrf: csrf, q: questionId(page) });
  const feedback = (await client.get('/quiz/play')).body;
  await client.post('/quiz/next', { _csrf: csrf });
  const result = (await client.get('/quiz/result')).body;
  for (const html of [page, feedback, result]) {
    assert.ok(!html.includes('<script>alert'));
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt; cat &lt; a &gt; b'));
  }
  await app.close();
});

// --- Console admin : paramètres ---

test('console : page des paramètres', async () => {
  const db = freshDb();
  await addUser(db, 'root1', 'admin');
  const app = buildAdminApp(config, db);
  const client = new Client(app, { 'x-forwarded-for': LAN_IP });
  assert.equal((await client.get('/settings')).headers.location, '/login');
  await client.login('root1', ADMIN_PASSWORD);
  const page = await client.get('/settings');
  const csrf = extractCsrf(page.body);
  const form: Record<string, string> = { _csrf: csrf };
  for (const [key, value] of Object.entries(getSettings(db))) form[key] = String(value);

  const saved = await client.post('/settings', { ...form, score_base_points: '25', quiz_timer_mode: '2' });
  assert.equal(saved.statusCode, 200);
  assert.match(saved.body, /Paramètres enregistrés/);
  assert.deepEqual([getSettings(db).score_base_points, getSettings(db).quiz_timer_mode], [25, 2]);
  assert.equal(count(db, 'audit_log', "action = 'settings_updated' AND actor_name = 'root1'"), 1);

  for (const extra of [{ score_base_points: '0' }, { score_base_points: 'abc' }, { score_base_points: '-5' }, { quiz_timer_mode: '7' }, { quiz_questions_min: '60' }, { score_base_points: '' }]) {
    assert.equal((await client.post('/settings', { ...form, ...extra })).statusCode, 400, JSON.stringify(extra));
  }
  const partial = await client.post('/settings', { _csrf: csrf, score_base_points: '30' });
  assert.equal(partial.statusCode, 400, 'formulaire incomplet');
  assert.equal(getSettings(db).score_base_points, 25);
  await app.close();
});
