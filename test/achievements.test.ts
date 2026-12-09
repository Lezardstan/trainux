// Étape 6 : succès, profil, classement.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildAdminApp } from '../src/admin/app.js';
import {
  exportAchievements,
  getCounter,
  importAchievements,
  listAchievements,
  listForPlayer,
  parseParamsText,
  processEvent,
  saveAchievement,
  validateParams,
} from '../src/core/achievements/engine.js';
import { RULES } from '../src/core/achievements/registry.js';
import type { GameEvent } from '../src/core/achievements/types.js';
import { importDocuments } from '../src/core/content.js';
import type { Db } from '../src/core/db.js';
import { getProfile, leaderboard, rankOf } from '../src/core/profile.js';
import { currentQuestion, nextQuestion, startGame, submitAnswer } from '../src/core/quiz.js';
import { getSettings } from '../src/core/settings.js';
import { buildWebApp } from '../src/web/app.js';
import { addUser, ADMIN_PASSWORD, Client, count, extractCsrf, freshDb, LAN_IP, testConfig, USER_PASSWORD } from './helpers.js';

const config = testConfig();
const DAY = 86_400;
const T0 = 20_000 * DAY;

const answer = (extra: Partial<Extract<GameEvent, { type: 'answer' }>> = {}): GameEvent => ({
  type: 'answer',
  correctness: 1,
  hintsUsed: 0,
  durationMs: 20_000,
  streak: 1,
  categoryId: 1,
  ...extra,
});
const gameEnd = (extra: Partial<Extract<GameEvent, { type: 'game_end' }>> = {}): GameEvent => ({
  type: 'game_end',
  answered: 10,
  total: 10,
  correct: 7,
  score: 70,
  abandoned: false,
  ...extra,
});

async function player(db: Db, name = 'alice', points = 0, level = 1): Promise<number> {
  const id = await addUser(db, name);
  db.prepare('INSERT INTO user_stats (user_id, points, level) VALUES (?, ?, ?)').run(id, points, level);
  return id;
}

const unlockedSlugs = (db: Db, userId: number) =>
  (
    db
      .prepare(
        `SELECT a.slug FROM user_achievements ua JOIN achievements a ON a.id = ua.achievement_id
         WHERE ua.user_id = ? ORDER BY a.slug`,
      )
      .all(userId) as Array<{ slug: string }>
  ).map((row) => row.slug);

function questions(db: Db, n = 3): void {
  const list = Array.from({ length: n }, (_, i) => ({ level: 'bac', type: 'free', text: `q${i + 1}`, answer: `r${i + 1}` }));
  const report = importDocuments(db, [{ category: { slug: 'fichiers' }, questions: list }], { source: 'import', dryRun: false });
  assert.ok(report.ok);
}

// --- Règles et paramètres ---

test('registre : dix règles, toutes décrites', () => {
  assert.equal(RULES.size, 18);
  for (const [name, rule] of RULES) {
    assert.equal(rule.name, name);
    assert.match(name, /^[a-z_]+$/);
    assert.ok(rule.label.length > 0 && rule.events.length > 0);
  }
  assert.equal(count(freshDb(), 'achievements'), 36, 'succès de départ');
  assert.ok(listAchievements(freshDb()).every((item) => item.valid), 'tous les succès de départ sont valides');
});

test('paramètres : exactement les clés attendues, entiers bornés', () => {
  const rule = RULES.get('streak');
  assert.ok(rule);
  assert.deepEqual(validateParams(rule, { min: 5 }), { ok: true, params: { min: 5 } });
  for (const bad of [{}, { min: 1 }, { min: 5.5 }, { min: '5' }, { min: 1e9 }, { min: 5, autre: 1 }, null, [5], 'min=5', JSON.parse('{"min":5,"__proto__":{"x":1}}')]) {
    assert.equal(validateParams(rule, bad).ok, false, JSON.stringify(bad));
  }
  const none = RULES.get('all_categories');
  assert.ok(none);
  assert.deepEqual(validateParams(none, {}), { ok: true, params: {} });
});

test('paramètres saisis en texte', () => {
  assert.deepEqual({ ...parseParamsText('min=500') }, { min: 500 });
  assert.deepEqual({ ...parseParamsText(' a=1, b=2 ; c=3 ') }, { a: 1, b: 2, c: 3 });
  assert.deepEqual({ ...parseParamsText('') }, {});
  for (const bad of ['min=abc', 'MIN=1', 'min', 'min=1=2', 'min=-1', 'min=1.5', '__proto__=1', 'min=9999999999']) {
    assert.equal(parseParamsText(bad), null, bad);
  }
});

// --- Déblocage ---

test('bonnes réponses, série, sans indice : compteurs et succès', async () => {
  const db = freshDb();
  const id = await player(db);
  assert.deepEqual(processEvent(db, id, answer({ correctness: 0 }), T0), []);
  assert.deepEqual(processEvent(db, id, answer(), T0), ['premier-pas']);
  assert.deepEqual(processEvent(db, id, answer(), T0), [], 'un succès ne se débloque qu’une fois');
  assert.deepEqual(processEvent(db, id, answer({ streak: 5 }), T0), ['serie-5']);
  assert.deepEqual(processEvent(db, id, answer({ streak: 26 }), T0), ['serie-10', 'serie-25']);
  for (let i = 0; i < 30; i++) processEvent(db, id, answer({ hintsUsed: i < 10 ? 1 : 0 }), T0);
  assert.deepEqual([getCounter(db, id, 'answers_total'), getCounter(db, id, 'correct_total'), getCounter(db, id, 'correct_no_hint')], [35, 34, 24]);
  assert.ok(!unlockedSlugs(db, id).includes('sans-filet'));
  assert.deepEqual(processEvent(db, id, answer(), T0), ['sans-filet']);
});

test('points et niveau', async () => {
  const db = freshDb();
  const id = await player(db, 'alice', 99, 1);
  assert.deepEqual(processEvent(db, id, answer({ correctness: 0 }), T0), []);
  db.prepare('UPDATE user_stats SET points = 1000, level = 5 WHERE user_id = ?').run(id);
  assert.deepEqual(processEvent(db, id, answer({ correctness: 0 }), T0), ['points-100', 'points-1000', 'niveau-5']);
});

test('réponse rapide : succès caché, masqué tant qu’il n’est pas débloqué', async () => {
  const db = freshDb();
  const id = await player(db);
  const hidden = () => listForPlayer(db, id, 'fr').filter((item) => item.name === '???');
  assert.equal(hidden().length, 4); // Éclair et les trois succès cachés du Test live
  assert.ok(!JSON.stringify(listForPlayer(db, id, 'fr')).includes('Éclair'));
  assert.deepEqual(processEvent(db, id, answer({ durationMs: 5001 }), T0), ['premier-pas']);
  assert.deepEqual(processEvent(db, id, answer({ durationMs: 3000, correctness: 0.5 }), T0), []);
  assert.deepEqual(processEvent(db, id, answer({ durationMs: 5000 }), T0), ['eclair']);
  assert.equal(hidden().length, 3);
  const shown = listForPlayer(db, id, 'en').find((item) => item.name === 'Lightning');
  assert.equal(shown?.unlockedAt, T0);
});

test('toutes les catégories', async () => {
  const db = freshDb();
  const id = await player(db);
  importDocuments(
    db,
    [
      { category: { slug: 'fichiers' }, questions: [{ level: 'bac', type: 'free', text: 'a', answer: 'a' }] },
      { category: { slug: 'reseau' }, questions: [{ level: 'bac', type: 'free', text: 'b', answer: 'b' }, { level: 'bac', type: 'free', text: 'c', answer: 'c', enabled: false }] },
      { category: { slug: 'securite' }, questions: [{ level: 'bac', type: 'free', text: 'd', answer: 'd', enabled: false }] },
    ],
    { source: 'import', dryRun: false },
  );
  assert.ok(!processEvent(db, id, answer({ categoryId: 1 }), T0).includes('touche-a-tout'));
  assert.ok(!processEvent(db, id, answer({ categoryId: 4, correctness: 0.5 }), T0).includes('touche-a-tout'));
  assert.ok(processEvent(db, id, answer({ categoryId: 4 }), T0).includes('touche-a-tout'), 'catégorie sans question active ignorée');

  const empty = freshDb();
  const other = await player(empty);
  assert.ok(!processEvent(empty, other, answer(), T0).includes('touche-a-tout'), 'aucune question : pas de succès');
});

test('fin de partie : sans faute, parties jouées, jours de suite', async () => {
  const db = freshDb();
  const id = await player(db);
  assert.deepEqual(processEvent(db, id, gameEnd({ correct: 9 }), T0), []);
  assert.deepEqual(processEvent(db, id, gameEnd({ correct: 5, total: 5, answered: 5 }), T0), [], 'trop courte');
  assert.deepEqual(processEvent(db, id, gameEnd({ correct: 10, abandoned: true }), T0), [], 'abandonnée');
  assert.deepEqual(processEvent(db, id, gameEnd({ correct: 10 }), T0), ['sans-faute']);

  assert.deepEqual(processEvent(db, id, gameEnd({ answered: 0, correct: 0, abandoned: true }), T0), []);
  assert.equal(getCounter(db, id, 'games_played'), 4, 'une partie sans réponse ne compte pas');
  for (let i = 0; i < 5; i++) processEvent(db, id, gameEnd(), T0);
  assert.deepEqual(processEvent(db, id, gameEnd(), T0 + 100), ['habitue']);

  assert.equal(getCounter(db, id, 'day_streak'), 1);
  assert.deepEqual(processEvent(db, id, gameEnd(), T0 + DAY), []);
  assert.deepEqual(processEvent(db, id, gameEnd(), T0 + 2 * DAY + 500), ['assidu-3']);
  processEvent(db, id, gameEnd(), T0 + 4 * DAY);
  assert.equal(getCounter(db, id, 'day_streak'), 1, 'un jour sauté remet la série à 1');
});

test('succès désactivé ou mal configuré : ignoré, sans erreur', async () => {
  const db = freshDb();
  const id = await player(db);
  db.prepare("UPDATE achievements SET enabled = 0 WHERE slug = 'premier-pas'").run();
  db.prepare("UPDATE achievements SET rule_type = 'regle_disparue' WHERE slug = 'serie-5'").run();
  db.prepare("UPDATE achievements SET rule_params = '{\"min\":\"x\"}' WHERE slug = 'serie-10'").run();
  // La base elle-même refuse des paramètres qui ne sont pas du JSON.
  assert.throws(() => db.prepare("UPDATE achievements SET rule_params = 'pas du json' WHERE slug = 'serie-25'").run(), /CHECK/);
  assert.deepEqual(processEvent(db, id, answer({ streak: 30 }), T0), ['serie-25']);
  assert.equal(listAchievements(db).filter((item) => !item.valid).length, 2);
});

test('nouveau succès sur une règle existante : aucun code à écrire', async () => {
  const db = freshDb();
  const id = await player(db);
  const raw = { slug: 'serie-3', name: 'Trois de suite', description: { fr: '3 bonnes réponses de suite.', en: '3 in a row.' }, rule: 'streak', params: { min: 3 } };
  assert.deepEqual(saveAchievement(db, raw, null), { ok: true });
  assert.deepEqual(saveAchievement(db, raw, null), { ok: false, errors: ['identifiant déjà utilisé'] });
  assert.ok(processEvent(db, id, answer({ streak: 3 }), T0).includes('serie-3'));
});

test('succès invalide refusé', () => {
  const db = freshDb();
  const base = { slug: 'ok', name: 'Nom', description: 'Texte', rule: 'streak', params: { min: 3 } };
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ slug: 'Pas Bon' }, /identifiant invalide/],
    [{ name: '' }, /name/],
    [{ name: 'x'.repeat(81) }, /name/],
    [{ description: { en: 'only' } }, /description\.fr/],
    [{ rule: 'eval' }, /règle inconnue/],
    [{ rule: 'constructor' }, /règle inconnue/],
    [{ params: { min: 1 } }, /entre 2 et 10000/],
    [{ params: { min: 3, code: 1 } }, /paramètre inconnu « code »/],
    [{ params: 'process.exit()' }, /paramètres/],
    [{ hidden: 'oui' }, /hidden/],
    [{ script: 'x' }, /champ inconnu « script »/],
  ];
  for (const [extra, expected] of cases) {
    const result = saveAchievement(db, { ...base, ...extra }, null);
    assert.ok(!result.ok && expected.test(result.errors.join('\n')), JSON.stringify(extra));
  }
  assert.equal(count(db, 'achievements'), 36);
});

test('import et export des succès : tout ou rien, mise à jour, aller-retour', () => {
  const db = freshDb();
  const exported = exportAchievements(db);
  assert.equal(exported.achievements.length, 36);
  const copy = freshDb();
  copy.prepare('DELETE FROM achievements').run();
  assert.deepEqual(importAchievements(copy, exported.achievements), { ok: true, errors: [], created: 36, updated: 0 });
  assert.deepEqual(exportAchievements(copy), exported);
  assert.deepEqual(importAchievements(copy, exported.achievements), { ok: true, errors: [], created: 0, updated: 36 });

  const plombier = { slug: 'bricoleur', name: 'Plombier', description: 'x', rule: 'streak', params: { min: 4 } };
  const bad = importAchievements(db, [plombier, { ...plombier, slug: 'autre', rule: 'inconnue' }]);
  assert.equal(bad.ok, false);
  assert.equal(count(db, 'achievements', "slug = 'bricoleur'"), 0, 'rien n’est enregistré');
  assert.equal(importAchievements(db, [plombier, plombier]).ok, false, 'identifiant en double');
  for (const list of [undefined, 'x', [], {}]) assert.equal(importAchievements(db, list).ok, false);
});

// --- Avec le quizz ---

test('quizz : succès débloqués pour un compte, jamais pour un invité', async () => {
  const db = freshDb();
  questions(db, 5);
  const userId = await addUser(db, 'alice');
  for (const who of [userId, null]) {
    const started = startGame(db, getSettings(db), { levelId: 1, categoryIds: [1], count: 5, timed: false, random: false }, who);
    assert.ok(started.ok);
    const state = started.state;
    const names: string[][] = [];
    for (let i = 1; i <= 5; i++) {
      const question = currentQuestion(db, state, 'fr', 1_000_000);
      assert.ok(question);
      const record = submitAnswer(db, state, getSettings(db), { questionId: question.id, selected: [], text: `r${i}` }, who, 1_020_000);
      names.push(record?.unlocked ?? []);
      nextQuestion(db, state);
    }
    if (who === null) {
      assert.deepEqual(names.flat(), []);
      assert.deepEqual(state.unlocked, []);
    } else {
      // Une seule catégorie a des questions : « Touche-à-tout » tombe dès la première bonne réponse.
      assert.deepEqual(names[0], ['premier-pas', 'touche-a-tout']);
      assert.deepEqual(names[4], ['serie-5']);
      assert.deepEqual(state.unlocked, ['premier-pas', 'touche-a-tout', 'serie-5']);
    }
  }
  assert.deepEqual(unlockedSlugs(db, userId), ['premier-pas', 'serie-5', 'touche-a-tout']);
  assert.equal(count(db, 'user_achievements'), 3);
  assert.equal(count(db, 'user_counters', `user_id != ${userId}`), 0);
});

// --- Profil et classement ---

test('profil et classement', async () => {
  const db = freshDb();
  questions(db, 3);
  const alice = await addUser(db, 'alice');
  const started = startGame(db, getSettings(db), { levelId: 1, categoryIds: [1], count: 3, timed: false, random: false }, alice);
  assert.ok(started.ok);
  for (const text of ['r1', 'faux', 'r3']) {
    const question = currentQuestion(db, started.state, 'fr', 1_000_000);
    assert.ok(question);
    submitAnswer(db, started.state, getSettings(db), { questionId: question.id, selected: [], text }, alice, 1_020_000);
    nextQuestion(db, started.state);
  }
  const profile = getProfile(db, alice);
  assert.deepEqual(
    [profile.points, profile.level, profile.nextLevelAt, profile.bestStreak, profile.games, profile.answers, profile.correct, profile.rank],
    [20, 1, 100, 1, 1, 3, 2, 1],
  );
  assert.deepEqual([profile.recent[0]?.score, profile.recent[0]?.finished], [20, true]);

  const bob = await player(db, 'bob', 500, 3);
  const carol = await player(db, 'carol', 20, 1);
  await player(db, 'zero', 0, 1);
  const off = await player(db, 'off', 9000, 9);
  db.prepare('UPDATE users SET disabled = 1 WHERE id = ?').run(off);
  const admin = await addUser(db, 'root1', 'admin');
  db.prepare('INSERT INTO user_stats (user_id, points) VALUES (?, 99999)').run(admin);

  assert.deepEqual(
    leaderboard(db).map((row) => [row.rank, row.username, row.points]),
    [[1, 'bob', 500], [2, 'alice', 20], [2, 'carol', 20]],
  );
  assert.deepEqual([rankOf(db, bob), rankOf(db, alice), rankOf(db, carol), rankOf(db, off), rankOf(db, admin), rankOf(db, 424242)], [1, 2, 2, null, null, null]);
  assert.equal(getProfile(db, 424242).points, 0, 'compte sans statistiques');
});

// --- Site ---

test('site : profil, succès et classement réservés aux comptes', async () => {
  const db = freshDb();
  await addUser(db, 'alice');
  const app = buildWebApp(config, db);
  const visitor = new Client(app);
  const guest = new Client(app);
  await guest.post('/guest', { _csrf: await guest.csrf() });
  for (const client of [visitor, guest]) {
    for (const url of ['/profile', '/achievements', '/leaderboard']) {
      const res = await client.get(url);
      assert.deepEqual([res.statusCode, res.headers.location], [303, '/login'], url);
    }
  }
  const token = extractCsrf((await guest.get('/quiz')).body);
  assert.equal((await guest.post('/profile/prefs', { _csrf: token, locale: 'en' })).statusCode, 403);

  const user = new Client(app);
  await user.login('alice', USER_PASSWORD);
  for (const url of ['/profile', '/achievements', '/leaderboard']) assert.equal((await user.get(url)).statusCode, 200, url);
  await app.close();
});

test('site : succès annoncé pendant la partie, listé ensuite, classement à jour', async () => {
  const db = freshDb();
  questions(db, 2);
  await addUser(db, 'alice');
  await player(db, '<b>bob</b>', 5, 1); // pseudo impossible par l'interface : vérifie l'échappement
  const app = buildWebApp(config, db);
  const client = new Client(app);
  await client.login('alice', USER_PASSWORD);
  const csrf = extractCsrf((await client.get('/quiz')).body);
  await client.post('/quiz', { _csrf: csrf, level: '1', category: '1', count: '2' });
  for (const text of ['r1', 'r2']) {
    const page = (await client.get('/quiz/play')).body;
    const q = /name="q" value="([0-9]+)"/.exec(page)?.[1] as string;
    await client.post('/quiz/answer', { _csrf: csrf, q, answer: text });
    const feedback = (await client.get('/quiz/play')).body;
    assert.equal(feedback.includes('Succès débloqué : <strong>Premier pas</strong>'), text === 'r1');
    await client.post('/quiz/next', { _csrf: csrf });
  }
  assert.match((await client.get('/quiz/result')).body, /<h2>Succès débloqués<\/h2>\s*<ul>\s*<li>Premier pas<\/li>/);

  const achievements = (await client.get('/achievements')).body;
  // Premier pas, Touche-à-tout (une seule catégorie a des questions) et Éclair (réponse immédiate).
  assert.match(achievements, /3 débloqués sur 36/);
  assert.match(achievements, /<h1 class="mono">sudo -l<\/h1>/);
  assert.match(achievements, /« Un échec est un succès si on en retient quelque chose\. » <span class="quote-author">— Malcolm Forbes<\/span>/);
  assert.match(achievements, /<li class="achievement unlocked">\s*<strong>Premier pas<\/strong>\s*<span>Donner une première bonne réponse\.<\/span>\s*<span class="when">Débloqué le /);
  // Une seule grille : obtenus d'abord, puis les autres, grisés, sans séparation.
  const states = [...achievements.matchAll(/<li class="achievement (\w+)">/g)].map((m) => m[1]);
  assert.equal(states.length, 36);
  assert.deepEqual(states.slice(0, 3), ['unlocked', 'unlocked', 'unlocked']);
  assert.ok(states.slice(3).every((state) => state === 'locked'));
  assert.equal((achievements.match(/<h2/g) ?? []).length, 0);
  assert.match(achievements, /<strong>Éclair<\/strong>/, 'succès caché affiché une fois débloqué');
  assert.equal(achievements.split('???').length - 1, 3, 'seuls les succès cachés du Test live restent masqués');

  const board = (await client.get('/leaderboard')).body;
  assert.match(board, /Votre rang : 1/);
  assert.match(board, /alice \(vous\)/);
  assert.ok(board.includes('&lt;b&gt;bob&lt;/b&gt;') && !board.includes('<b>bob</b>'));
  assert.match((await client.get('/profile')).body, /<span class="tile-label">Points<\/span><strong class="tile-value">21<\/strong>/);
  await app.close();
});

test('site : langue des questions choisie dans le profil', async () => {
  const db = freshDb();
  importDocuments(
    db,
    [{ category: { slug: 'fichiers' }, questions: [{ level: 'bac', type: 'free', text: { fr: 'Question en français ?', en: 'Question in English?' }, answer: 'x' }] }],
    { source: 'import', dryRun: false },
  );
  await addUser(db, 'alice');
  const app = buildWebApp(config, db);
  const client = new Client(app);
  await client.login('alice', USER_PASSWORD);
  const csrf = extractCsrf((await client.get('/profile')).body);
  for (const locale of ['de', '', 'fr; DROP TABLE users', '<script>']) {
    assert.equal((await client.post('/profile/prefs', { _csrf: csrf, locale })).statusCode, 400, locale);
  }
  assert.equal((await client.post('/profile/prefs', { locale: 'en' })).statusCode, 403, 'sans jeton');
  assert.equal((await client.post('/profile/prefs', { _csrf: csrf, locale: 'en' })).statusCode, 303);
  await client.post('/quiz', { _csrf: csrf, level: '1', category: '1', count: '1' });
  const page = (await client.get('/quiz/play')).body;
  assert.ok(page.includes('Question in English?') && !page.includes('Question en français'));
  assert.equal(count(db, 'users', "locale = 'en'"), 1);
  await app.close();
});

// --- Console admin ---

async function console_() {
  const db = freshDb();
  await addUser(db, 'root1', 'admin');
  const app = buildAdminApp(config, db);
  const client = new Client(app, { 'x-forwarded-for': LAN_IP });
  await client.login('root1', ADMIN_PASSWORD);
  return { db, app, client, csrf: extractCsrf((await client.get('/')).body) };
}

const form = (csrf: string, extra: Record<string, string> = {}) => ({
  _csrf: csrf,
  action: 'save',
  slug: 'serie-3',
  name_fr: 'Trois de suite',
  name_en: '',
  description_fr: '3 bonnes réponses de suite.',
  description_en: '',
  rule: 'streak',
  params: 'min=3',
  enabled: '1',
  ...extra,
});

test('console : succès créé, modifié, supprimé', async () => {
  const { db, app, client, csrf } = await console_();
  const list = (await client.get('/achievements')).body;
  assert.match(list, /premier-pas/);
  assert.match(list, /min \(longueur de la série, 2 à 10000\)/, 'aide sur les paramètres de chaque règle');

  assert.equal((await client.post('/achievements', form(csrf))).statusCode, 303);
  assert.equal(count(db, 'achievements', `slug = 'serie-3' AND rule_params = '{"min":3}' AND enabled = 1 AND hidden = 0`), 1);
  const id = (db.prepare("SELECT id FROM achievements WHERE slug = 'serie-3'").get() as { id: number }).id;

  for (const extra of [{}, { slug: 's2', rule: 'eval' }, { slug: 's2', params: 'min=abc' }, { slug: 's2', params: 'min=1' }, { slug: 's2', params: '' }, { slug: 's2', params: 'min=3, x=1' }, { slug: 'S 2' }, { slug: 's2', name_fr: '' }]) {
    assert.equal((await client.post('/achievements', form(csrf, extra))).statusCode, 400, JSON.stringify(extra));
  }
  assert.equal(count(db, 'achievements'), 37);

  const edited = await client.post(`/achievements/${id}`, form(csrf, { slug: 'ignoré', params: 'min=4', hidden: '1', enabled: '' }));
  assert.equal(edited.statusCode, 303);
  assert.equal(count(db, 'achievements', `slug = 'serie-3' AND rule_params = '{"min":4}' AND hidden = 1 AND enabled = 0`), 1);
  assert.equal((await client.post(`/achievements/${id}`, form(csrf, { rule: 'points_total', params: 'min=4' }))).statusCode, 303);
  assert.equal((await client.post(`/achievements/${id}`, form(csrf, { rule: 'points_total', params: 'level=4' }))).statusCode, 400);

  assert.equal((await client.post(`/achievements/${id}`, { _csrf: csrf, action: 'delete' })).statusCode, 303);
  assert.equal(count(db, 'achievements'), 36);
  assert.equal((await client.get(`/achievements/${id}`)).statusCode, 404);
  assert.equal((await client.get('/achievements/abc')).statusCode, 400);
  assert.equal(count(db, 'audit_log', "action LIKE 'achievement_%'"), 4);
  await app.close();
});

test('console : import et export des succès', async () => {
  const { db, app, client, csrf } = await console_();
  const exported = await client.get('/achievements/export');
  assert.equal(exported.headers['content-disposition'], 'attachment; filename="trainux-succes.json"');
  assert.equal((JSON.parse(exported.body) as { achievements: unknown[] }).achievements.length, 36);

  const yaml = 'achievements:\n  - slug: bricoleur\n    name: { fr: Plombier, en: Plumber }\n    description: Cinq de suite.\n    rule: streak\n    params: { min: 5 }\n';
  const file = (content: string) => ({ field: 'file', filename: 'succes.yaml', content });
  const ok = await client.upload('/achievements/import', { _csrf: csrf }, file(yaml));
  assert.equal(ok.statusCode, 200);
  assert.match(ok.body, /Import terminé : 1 créé\(s\), 0 mis à jour/);
  assert.equal((await client.upload('/achievements/import', { _csrf: csrf }, file(exported.body))).statusCode, 200);
  assert.equal(count(db, 'achievements'), 37);

  for (const content of ['achievements: []', 'questions: []', 'a: [', yaml.replace('streak', '<script>alert(1)</script>'), `${yaml}---\n${yaml}`]) {
    const res = await client.upload('/achievements/import', { _csrf: csrf }, file(content));
    assert.equal(res.statusCode, 400, content.slice(0, 30));
    assert.ok(!res.body.includes('<script>alert'));
  }
  assert.equal((await client.upload('/achievements/import', {}, file(yaml))).statusCode, 403, 'sans jeton');
  assert.equal(count(db, 'achievements'), 37);
  await app.close();
});

test('console : succès réservés à l’admin ; fiche d’un compte avec sa progression', async () => {
  const { db, app, client } = await console_();
  const visitor = new Client(app, { 'x-forwarded-for': LAN_IP });
  const token = await visitor.csrf();
  for (const url of ['/achievements', '/achievements/1', '/achievements/export']) {
    assert.equal((await visitor.get(url)).headers.location, '/login', url);
  }
  for (const url of ['/achievements', '/achievements/1', '/achievements/import']) {
    assert.equal((await visitor.post(url, form(token, { action: 'delete' }))).statusCode, 403, url);
  }
  assert.equal(count(db, 'achievements'), 36);

  const alice = await player(db, 'alice', 120, 2);
  processEvent(db, alice, answer(), T0);
  const page = (await client.get(`/users/${alice}`)).body;
  assert.match(page, /Points : 120 · Niveau : 2 · Rang : 1/);
  assert.match(page, /Premier pas \(/);
  assert.ok(!(await client.get('/users/1')).body.includes('Progression'), 'pas de progression pour un compte admin');
  await app.close();
});
