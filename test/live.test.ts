// Test live, sous-étape D : partie, terminal en mémoire, page de jeu, sécurité.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getCounter } from '../src/core/achievements/engine.js';
import type { Db } from '../src/core/db.js';
import { importExercises, getExercise } from '../src/core/exercises.js';
import { abandonLive, currentExercise, exercisePoints, openTerminal, runLine, skipExercise, startLive, terminalKey, useHint, nextExercise } from '../src/core/live.js';
import { appendTranscript, terminalLimits, TerminalStore, TRANSCRIPT_MAX } from '../src/core/live-terminals.js';
import { getSettings, saveSettings } from '../src/core/settings.js';
import { buildWebApp } from '../src/web/app.js';
import { addUser, Client, count, extractCsrf, freshDb, testConfig, USER_PASSWORD } from './helpers.js';

const config = testConfig();

/** Trois exercices de test (niveau bac, catégorie fichiers), dans cet ordre. */
const EXERCISES = [
  {
    slug: 'live-a',
    category: 'fichiers',
    level: 'bac',
    title: { fr: 'Créer d', en: 'Create d' },
    statement: { fr: 'Créez le dossier d.', en: 'Create the directory d.' },
    checks: [{ type: 'exists', path: '/home/eleve/d', kind: 'dir', label: { fr: 'dossier d', en: 'directory d' } }],
    hints: [{ fr: 'Indice un', en: 'Hint one' }, { fr: 'Indice deux', en: 'Hint two' }],
    solution: ['mkdir d'],
  },
  {
    slug: 'live-b',
    category: 'fichiers',
    level: 'bac',
    title: 'Lire un fichier',
    statement: { fr: 'Affichez le contenu de s.txt.', en: 'Print the content of s.txt.' },
    setup: { files: [{ path: '/home/eleve/s.txt', content: 'mot-cle-42\n' }] },
    checks: [{ type: 'output', contains: 'mot-cle-42' }],
    solution: ['cat s.txt'],
  },
  {
    slug: 'live-c',
    category: 'fichiers',
    level: 'bac',
    title: 'Fichier caché',
    statement: 'Créez le fichier demandé par votre responsable.',
    checks: [
      { type: 'exists', path: '/home/eleve/jeton-solution-zz9' },
      { type: 'absent', path: '/home/eleve/brouillon' },
    ],
    setup: { files: [{ path: '/home/eleve/brouillon', content: '<b>gras</b>\n' }] },
    solution: ['touch jeton-solution-zz9', 'rm brouillon'],
  },
];

function prepare(): { db: Db; levelId: number; categoryId: number } {
  const db = freshDb();
  const report = importExercises(db, [{ exercises: EXERCISES }], { source: 'import', dryRun: false });
  assert.deepEqual(report.errors, []);
  const levelId = (db.prepare("SELECT id FROM levels WHERE slug = 'bac'").get() as { id: number }).id;
  const categoryId = (db.prepare("SELECT id FROM categories WHERE slug = 'fichiers'").get() as { id: number }).id;
  return { db, levelId, categoryId };
}

function multiplierOf(db: Db, levelId: number): number {
  return (db.prepare('SELECT multiplier FROM levels WHERE id = ?').get(levelId) as { multiplier: number }).multiplier;
}

// --- Moteur ------------------------------------------------------------------------------

test('live : début de partie et erreurs', () => {
  const { db, levelId, categoryId } = prepare();
  const settings = getSettings(db);
  const start = (extra: Partial<{ levelId: number; categoryIds: number[]; count: number }>) =>
    startLive(db, settings, { levelId, categoryIds: [categoryId], count: 3, random: false, ...extra }, null);
  assert.deepEqual(start({ levelId: 999 }), { ok: false, error: 'quiz.error.level' });
  assert.deepEqual(start({ categoryIds: [] }), { ok: false, error: 'quiz.error.category' });
  assert.deepEqual(start({ count: 0 }), { ok: false, error: 'live.error.count', vars: { min: 1, max: 20 } });
  assert.deepEqual(start({ count: 21 }), { ok: false, error: 'live.error.count', vars: { min: 1, max: 20 } });
  const otherCategory = (db.prepare("SELECT id FROM categories WHERE slug = 'reseau'").get() as { id: number }).id;
  assert.deepEqual(start({ categoryIds: [otherCategory] }), { ok: false, error: 'live.error.empty' });
  const ok = start({ count: 10 });
  assert.ok(ok.ok);
  // Moins d'exercices que demandé : la partie est plus courte. Invité : rien en base.
  assert.equal(ok.state.exerciseIds.length, 3);
  assert.match(ok.state.nonce, /^[0-9a-f]{16}$/);
  assert.equal(ok.state.gameId, null);
  assert.equal(count(db, 'games'), 0);
  db.close();
});

test('live : réussite, points, indices, série, conditions sur la sortie', () => {
  const { db, levelId, categoryId } = prepare();
  const settings = getSettings(db);
  const m = multiplierOf(db, levelId);
  const started = startLive(db, settings, { levelId, categoryIds: [categoryId], count: 3, random: false }, null);
  assert.ok(started.ok);
  const state = started.state;
  const store = new TerminalStore();
  const limits = terminalLimits(settings);
  const play = (line: string) => {
    const exercise = currentExercise(db, state, 1000);
    assert.ok(exercise !== null);
    const access = openTerminal(store, terminalKey('s', state), exercise, 'fr', limits, 1000);
    assert.ok(access !== null);
    return runLine(db, settings, state, exercise, access.terminal, line, 5000);
  };

  // Exercice 1, avec un indice : points réduits.
  const first = currentExercise(db, state, 1000);
  assert.ok(first !== null && useHint(state, first));
  assert.equal(useHint(state, first), true);
  assert.equal(useHint(state, first), false); // deux indices dans l'exercice, max_hints du niveau atteint ou non
  const miss = play('ls');
  assert.deepEqual([miss.solved, miss.checks], [false, [false]]);
  assert.match(miss.echo, /^\[eleve@trainux ~\]\$ ls\n$/);
  play('   '); // ligne vide : non comptée
  const hit = play('mkdir d');
  assert.equal(hit.solved, true);
  const expected1 = Math.round(30 * m * 0.5);
  assert.equal(hit.points, expected1);
  assert.equal(state.phase, 'feedback');
  assert.deepEqual(state.results[0], { exerciseId: first.id, success: true, points: expected1, hintsUsed: 2, commands: 2, durationMs: 4000 });

  // Exercice 2 : condition sur ce qu'affiche la dernière commande, bonus de série.
  nextExercise(db, state);
  assert.equal(play('ls').solved, false);
  const read = play('cat s.txt | head -1');
  assert.equal(read.solved, true);
  assert.equal(read.points, Math.round(30 * m * 1.1));
  assert.equal(exercisePoints({ ...state, streak: 10, hintsUsed: 0 }, settings), Math.round(30 * m * 1.5)); // bonus plafonné

  // Exercice 3 : passé. Zéro point, série remise à zéro, fin de partie au suivant.
  nextExercise(db, state);
  const third = currentExercise(db, state, 1000);
  assert.ok(third !== null);
  skipExercise(db, state, third, 2000);
  assert.deepEqual([state.results[2]?.success, state.results[2]?.points, state.streak, state.bestStreak], [false, 0, 0, 2]);
  nextExercise(db, state);
  assert.equal(state.phase, 'done');
  assert.equal(state.score, expected1 + Math.round(30 * m * 1.1));
  db.close();
});

test('live : compte joueur, écritures en base', async () => {
  const { db, levelId, categoryId } = prepare();
  const userId = await addUser(db, 'alice');
  const settings = getSettings(db);
  const started = startLive(db, settings, { levelId, categoryIds: [categoryId], count: 2, random: false }, userId);
  assert.ok(started.ok);
  const state = started.state;
  assert.equal(count(db, 'games', "mode = 'live' AND ended_at IS NULL"), 1);
  const exercise = currentExercise(db, state, 0);
  assert.ok(exercise !== null);
  const store = new TerminalStore();
  const access = openTerminal(store, terminalKey('s', state), exercise, 'fr', terminalLimits(settings), 0);
  assert.ok(access !== null);
  const outcome = runLine(db, settings, state, exercise, access.terminal, 'mkdir d', 3000);
  assert.ok(outcome.solved);
  const attempt = db.prepare('SELECT * FROM exercise_attempts').get() as Record<string, number>;
  assert.deepEqual([attempt['success'], attempt['commands'], attempt['points'], attempt['duration_ms']], [1, 1, outcome.points, 3000]);
  const stats = db.prepare('SELECT points, level, best_streak FROM user_stats WHERE user_id = ?').get(userId) as Record<string, number>;
  assert.deepEqual([stats['points'], stats['best_streak']], [outcome.points, 0]); // les séries restent celles du quizz
  abandonLive(db, state);
  assert.equal(count(db, 'games', "mode = 'live' AND ended_at IS NOT NULL"), 1);
  assert.equal(getCounter(db, userId, 'games_played'), 1);
  assert.equal(getCounter(db, userId, 'answers_total'), 0); // les compteurs du quizz ne bougent pas
  db.close();
});

test('live : terminaux en mémoire bornés', () => {
  const { db } = prepare();
  const settings = getSettings(db);
  const exercise = getExercise(db, 1);
  assert.ok(exercise !== null);
  const limits = { ...terminalLimits(settings), max: 3, idleMs: 60_000 };
  const store = new TerminalStore();
  for (const key of ['a:1', 'a:2', 'b:1']) store.open(key, exercise.setup, 'fr', limits, 0);
  assert.ok(store.get('a:1', limits, 10) !== null); // a:1 devient le plus récent
  store.open('c:1', exercise.setup, 'fr', limits, 20);
  assert.equal(store.size, 3);
  assert.equal(store.get('a:2', limits, 30), null); // le moins récemment utilisé a été fermé
  assert.ok(store.get('a:1', limits, 30) !== null);
  store.closePrefix('a:');
  assert.equal(store.get('a:1', limits, 40), null);
  // Inactivité : fermé après le délai.
  assert.ok(store.get('b:1', limits, 50) !== null);
  assert.equal(store.get('b:1', limits, 50 + 60_001), null);
  assert.equal(store.size, 0);
  // Limites trop basses pour l'état de départ : pas de terminal, pas d'exception.
  const big = getExercise(db, 3);
  assert.ok(big !== null);
  const tiny = { ...limits, fs: { maxInodes: 10, maxBytes: 100 } };
  assert.throws(() => store.open('x', big.setup, 'fr', tiny, 0));
  const started = startLive(db, settings, { levelId: 1, categoryIds: [1], count: 1, random: false }, null);
  assert.ok(started.ok);
  assert.equal(openTerminal(store, 'x', big, 'fr', tiny, 0), null);
  // Écran mémorisé : seule la fin est gardée, coupée sur un début de ligne.
  const terminal = store.open('t', exercise.setup, 'fr', limits, 0);
  for (let i = 0; i < 5000; i++) appendTranscript(terminal, `ligne ${i}\n`);
  assert.ok(terminal.transcript.length <= TRANSCRIPT_MAX);
  assert.match(terminal.transcript, /^ligne \d+\n/);
  assert.match(terminal.transcript, /ligne 4999\n$/);
  db.close();
});

test('live : garde-fous des paramètres', () => {
  const db = freshDb();
  assert.deepEqual(saveSettings(db, { live_terminals_max: 500, live_max_kib: 4096 }), [
    'Terminaux en mémoire × taille maximale : 256 Mio au plus (actuellement 2000 Mio)',
  ]);
  assert.match(saveSettings(db, { live_exercises_min: 10, live_exercises_max: 5 }).join(), /minimal d'exercices dépasse/);
  assert.match(saveSettings(db, { live_exercises_default: 30 }).join(), /par défaut doit être entre/);
  assert.deepEqual(saveSettings(db, { live_terminals_max: 100, live_max_kib: 1024, live_output_kib: 8 }), []);
  const limits = terminalLimits(getSettings(db));
  assert.deepEqual([limits.max, limits.fs.maxBytes, limits.shell.maxOutput], [100, 1024 * 1024, 8192]);
  db.close();
});

// --- Pages -------------------------------------------------------------------------------------

const JSON_HEADERS = (csrf: string) => ({ accept: 'application/json', 'x-csrf-token': csrf });

async function guestGame(app = buildWebApp(config, prepare().db), extra: Record<string, string> = {}) {
  const client = new Client(app);
  await client.post('/guest', { _csrf: extractCsrf((await client.get('/login')).body) });
  const csrf = extractCsrf((await client.get('/live')).body);
  const start = await client.post('/live', { _csrf: csrf, level: '1', category: '1', count: '3', ...extra });
  assert.equal(start.statusCode, 303);
  assert.equal(start.headers['location'], '/live/play');
  const run = async (line: string) => {
    const res = await client.post('/live/run', { line }, JSON_HEADERS(csrf));
    return { status: res.statusCode, body: JSON.parse(res.body) as Record<string, unknown> };
  };
  return { app, client, csrf, run };
}

test('pages : partie en cours, pense-bête des regex réservé à leur catégorie', async () => {
  const { db } = prepare();
  const regex = (db.prepare("SELECT id FROM categories WHERE slug = 'regex'").get() as { id: number }).id;
  const report = importExercises(db, [{ exercises: [{ ...EXERCISES[0], slug: 'live-regex', category: 'regex' }] }], { source: 'import', dryRun: false });
  assert.deepEqual(report.errors, []);
  const { app, client, csrf } = await guestGame(buildWebApp(config, db));
  assert.doesNotMatch((await client.get('/live/play')).body, /class="regex-memo"/, 'pas de pense-bête hors regex');
  const paused = (await client.get('/live')).body;
  assert.match(paused, /<h2>Partie en cours<\/h2>/);
  assert.match(paused, /href="\/live\/play">Reprendre</);
  assert.match(paused, /action="\/live\/abandon"[\s\S]*>Abandonner</);
  assert.doesNotMatch(paused, /Réalisez des tâches/, 'l’introduction laisse la place à la partie en cours');
  assert.equal((await client.post('/live', { _csrf: csrf, level: '1', category: String(regex), count: '1' })).statusCode, 303);
  assert.match((await client.get('/live/play')).body, /class="regex-memo"[\s\S]*Pense-bête regex/);
  await app.close();
});

test('pages : accès réservé aux comptes et aux invités', async () => {
  const app = buildWebApp(config, prepare().db);
  const visitor = new Client(app);
  for (const url of ['/live', '/live/play', '/live/result']) {
    const res = await visitor.get(url);
    assert.equal(res.statusCode, 303, url);
    assert.equal(res.headers['location'], '/login');
  }
  const csrf = extractCsrf((await visitor.get('/login')).body);
  for (const url of ['/live', '/live/run', '/live/hint', '/live/restart', '/live/skip', '/live/next', '/live/abandon']) {
    assert.equal((await visitor.post(url, { _csrf: csrf, line: 'ls' })).statusCode, 403, url);
  }
  await app.close();
});

test('pages : partie complète avec le terminal (envoi par script)', async () => {
  const { app, client, csrf, run } = await guestGame();
  const page = (await client.get('/live/play')).body;
  assert.match(page, /<h1>Créer d<\/h1>/);
  assert.match(page, /Créez le dossier d\./);
  assert.match(page, /<label for="line" class="prompt" id="prompt">\[eleve@trainux ~\]\$ <\/label>/);
  assert.match(page, /<li class="" data-index="0"><span class="mark" aria-hidden="true">○<\/span> dossier d/);
  assert.match(page, /<script src="\/static\/live\.js\?v=[0-9a-f]{12}" defer><\/script>/);
  assert.doesNotMatch(page, /mkdir d/); // la solution n'est jamais envoyée
  // Menu « Options » en haut de la boîte : recommencer, passer, arrêter. Encadré de réussite :
  // bouton « Continuer » qui passe directement à l'exercice suivant.
  const menu = /<details class="badge game-menu">([\s\S]*?)<\/details>/.exec(page)?.[1] ?? '';
  assert.deepEqual([...menu.matchAll(/action="([^"]+)"/g)].map((m) => m[1]), ['/live/restart', '/live/skip', '/live/abandon']);
  assert.match(page, /<button type="submit" id="solved-next">Continuer<\/button>/);
  assert.match(page, /<ul id="solved-unlocked" class="unlocked" data-label="Succès débloqué :"><\/ul>/);

  // Sans jeton CSRF, ou avec un faux : refusé.
  assert.equal((await client.post('/live/run', { line: 'ls' }, { accept: 'application/json' })).statusCode, 403);
  assert.equal((await client.post('/live/run', { line: 'ls' }, JSON_HEADERS('faux'))).statusCode, 403);

  const ls = await run('ls -a');
  assert.deepEqual(ls, {
    status: 200,
    body: { ok: true, reset: false, echo: '[eleve@trainux ~]$ ls -a\n.  ..\n', prompt: '[eleve@trainux ~]$ ', clear: false, exit: false, checks: [false], solved: false, points: 0, score: 0, unlocked: [], maxwell: null, advice: { left: 3, more: true, used: 0 } },
  });
  assert.equal((await run('cd /tmp')).body['prompt'], '[eleve@trainux tmp]$ ');
  const solved = await run('mkdir ~/d');
  assert.equal(solved.body['solved'], true);
  assert.ok((solved.body['points'] as number) > 0);
  // Exercice terminé : une nouvelle commande est refusée, le script recharge la page.
  assert.deepEqual(await run('ls'), { status: 409, body: { ok: false, error: '[trainux : cet exercice n\'est plus en cours.]', reload: true } });

  const feedback = (await client.get('/live/play')).body;
  assert.match(feedback, /<h1 class="good">Exercice réussi<\/h1>/);
  assert.match(feedback, /3 ligne\(s\) de commande/);
  await client.post('/live/next', { _csrf: csrf });

  // Exercice 2 : la condition porte sur ce qu'affiche la commande.
  assert.match((await client.get('/live/play')).body, /<h1>Lire un fichier<\/h1>/);
  assert.match((await client.get('/live/play')).body, /Tâche demandée/);
  assert.equal((await run('cat s.txt')).body['solved'], true);
  await client.post('/live/next', { _csrf: csrf });

  // Exercice 3 : la page ne révèle ni la solution, ni le chemin attendu.
  const third = (await client.get('/live/play')).body;
  assert.doesNotMatch(third, /zz9/);
  assert.match(third, /Condition 1.*\n.*Condition 2/);
  // Ce qu'affiche le terminal est du texte, jamais du HTML.
  const html = await run('cat brouillon');
  assert.equal(html.body['echo'], '[eleve@trainux ~]$ cat brouillon\n<b>gras</b>\n');
  assert.match((await client.get('/live/play')).body, /&lt;b&gt;gras&lt;\/b&gt;/);
  assert.deepEqual((await run('rm brouillon')).body['checks'], [false, true]);
  // Dernier exercice : l'encadré de réussite mène au bilan ; « Passer » enchaîne sans écran intermédiaire.
  assert.match(third, /<form method="post" action="\/live\/next">\s*<input type="hidden" name="_csrf" value="[^"]+">\s*<button type="submit" id="solved-next">Voir le bilan<\/button>/);
  await client.post('/live/skip', { _csrf: csrf });
  assert.equal((await client.get('/live/play')).headers['location'], '/live/result');
  const result = (await client.get('/live/result')).body;
  assert.match(result, /Exercices réussis : 2 sur 3/);
  assert.match(result, /<td>Fichier caché<\/td>\s*<td>passé<\/td>\s*<td>2<\/td>/);
  assert.match(result, /Mode invité : ce score n&#39;est pas enregistré|Mode invité : ce score n'est pas enregistré/);
  assert.equal((await client.get('/live/play')).headers['location'], '/live/result');
  await app.close();
});

test('pages : sans script, le formulaire du terminal fonctionne aussi', async () => {
  const { app, client, csrf } = await guestGame();
  const res = await client.post('/live/run', { _csrf: csrf, line: 'echo bonjour' });
  assert.equal(res.statusCode, 303);
  assert.equal(res.headers['location'], '/live/play#line');
  assert.match((await client.get('/live/play')).body, /<pre class="screen" id="screen"[^>]*>\[eleve@trainux ~\]\$ echo bonjour\nbonjour\n<\/pre>/);
  const done = await client.post('/live/run', { _csrf: csrf, line: 'mkdir d' });
  assert.equal(done.headers['location'], '/live/play');
  assert.match((await client.get('/live/play')).body, /Exercice réussi/);
  // clear vide l'écran mémorisé.
  await client.post('/live/next', { _csrf: csrf });
  await client.post('/live/run', { _csrf: csrf, line: 'ls' });
  await client.post('/live/run', { _csrf: csrf, line: 'clear' });
  assert.match((await client.get('/live/play')).body, /<pre class="screen" id="screen"[^>]*><\/pre>/);
  await app.close();
});

test('pages : indices, recommencer, passer, abandonner', async () => {
  const { app, client, csrf, run } = await guestGame();
  await client.post('/live/hint', { _csrf: csrf, n: '0' });
  const page = (await client.get('/live/play')).body;
  assert.match(page, /<li>Indice un<\/li>/);
  assert.doesNotMatch(page, /Indice deux/);
  await run('mkdir autre');
  assert.match((await client.get('/live/play')).body, /mkdir autre/);
  // Recommencer : le terminal revient à l'état de départ, l'écran est vidé.
  await client.post('/live/restart', { _csrf: csrf });
  const fresh = (await client.get('/live/play')).body;
  assert.doesNotMatch(fresh, /mkdir autre/);
  assert.match(fresh, /<pre class="screen" id="screen"[^>]*><\/pre>/); // ni note de terminal perdu, ni ancien écran
  assert.equal((await run('ls')).body['echo'], '[eleve@trainux ~]$ ls\n');
  await client.post('/live/skip', { _csrf: csrf });
  await client.post('/live/next', { _csrf: csrf });
  await client.post('/live/abandon', { _csrf: csrf });
  const result = (await client.get('/live/result')).body;
  assert.match(result, /Exercices réussis : 0 sur 1 \(partie arrêtée avant la fin, 3 exercices prévus\)/);
  assert.match(result, /<td>Créer d<\/td>\s*<td>passé<\/td>\s*<td>2<\/td>\s*<td>1<\/td>\s*<td>0<\/td>/);
  // Une nouvelle partie remplace l'ancienne.
  assert.equal((await client.post('/live', { _csrf: csrf, level: '1', category: '1', count: '1' })).statusCode, 303);
  assert.match((await client.get('/live/play')).body, /Exercice 1 sur 1/);
  assert.equal((await client.post('/live', { _csrf: csrf, level: '1', category: '1', count: '99' })).statusCode, 400);
  assert.match((await client.get('/live')).body, /Partie en cours/);
  await app.close();
});

test('pages : terminal perdu (redémarrage du service) puis recréé', async () => {
  const { db } = prepare();
  const { app, client, csrf, run } = await guestGame(buildWebApp(config, db));
  await run('mkdir autre');
  await app.close();
  // Nouveau service sur la même base : la partie est dans la session, le terminal est perdu.
  const restarted = buildWebApp(config, db);
  const again = new Client(restarted);
  again.cookie = client.cookie;
  const page = (await again.get('/live/play')).body;
  assert.match(page, /id="screen"[^>]*>\[trainux : le terminal avait été fermé \(inactivité ou redémarrage du serveur\)/);
  assert.equal((await again.post('/live/run', { line: 'ls' }, JSON_HEADERS(csrf))).statusCode, 200);
  const third = new Client(buildWebApp(config, db));
  third.cookie = client.cookie;
  const res = JSON.parse((await third.post('/live/run', { line: 'ls' }, JSON_HEADERS(csrf))).body) as Record<string, unknown>;
  assert.deepEqual([res['reset'], res['echo']], [true, '[eleve@trainux ~]$ ls\n']);
  await restarted.close();
});

test('pages : nombre de lignes par minute limité', async () => {
  const { db } = prepare();
  saveSettings(db, { live_lines_per_minute: 10 });
  const { app, run } = await guestGame(buildWebApp(config, db));
  for (let i = 0; i < 10; i++) assert.equal((await run('true')).status, 200);
  assert.deepEqual(await run('true'), { status: 429, body: { ok: false, error: '[trainux : trop de commandes en peu de temps. Patientez quelques secondes.]', reload: false } });
  await app.close();
});

test('pages : exercice désactivé ou supprimé en cours de partie', async () => {
  const { db } = prepare();
  const { app, client, csrf, run } = await guestGame(buildWebApp(config, db));
  db.prepare("UPDATE exercises SET enabled = 0 WHERE slug = 'live-a'").run();
  assert.match((await client.get('/live/play')).body, /<h1>Lire un fichier<\/h1>/);
  db.prepare("DELETE FROM exercises WHERE slug = 'live-b'").run();
  assert.equal((await run('ls')).status, 200); // exercice 3, sauté au passage
  assert.match((await client.get('/live/play')).body, /<h1>Fichier caché<\/h1>/);
  await client.post('/live/abandon', { _csrf: csrf });
  assert.match((await client.get('/live/result')).body, /Exercices réussis : 0 sur 0/);
  await app.close();
});

test('pages : compte joueur, points et niveau', async () => {
  const { db } = prepare();
  const userId = await addUser(db, 'alice');
  const app = buildWebApp(config, db);
  const client = new Client(app);
  await client.login('alice', USER_PASSWORD);
  const csrf = extractCsrf((await client.get('/live')).body);
  assert.doesNotMatch((await client.get('/live')).body, /Mode invité/);
  await client.post('/live', { _csrf: csrf, level: '1', category: '1', count: '2' });
  await client.post('/live/run', { line: 'mkdir d' }, JSON_HEADERS(csrf));
  await client.post('/live/next', { _csrf: csrf });
  await client.post('/live/run', { line: 'cat s.txt' }, JSON_HEADERS(csrf));
  await client.post('/live/next', { _csrf: csrf });
  const result = (await client.get('/live/result')).body;
  const points = (db.prepare('SELECT points FROM user_stats WHERE user_id = ?').get(userId) as { points: number }).points;
  assert.ok(points > 0);
  assert.match(result, new RegExp(`Score : <strong>${points}</strong>`));
  assert.match(result, /Vous êtes au niveau/);
  assert.equal(count(db, 'exercise_attempts', 'success = 1'), 2);
  assert.equal(count(db, 'games', "mode = 'live' AND ended_at IS NOT NULL"), 1);
  // Le score compte dans le classement, comme le quizz.
  assert.match((await client.get('/leaderboard')).body, /alice/);
  await app.close();
});

test('pages : en anglais, énoncé et messages du terminal en anglais', async () => {
  const app = buildWebApp(config, prepare().db);
  const client = new Client(app);
  await client.post('/guest', { _csrf: extractCsrf((await client.get('/login')).body) });
  client.cookie = `${client.cookie}; trainux-lang=en`;
  const csrf = extractCsrf((await client.get('/live')).body);
  assert.match((await client.get('/live')).body, /invite@trainux: ~\/shell[\s\S]*<h1>\.\/trainux\/shell<span class="visually-hidden"> — Shell<\/span><\/h1>/);
  await client.post('/live', { _csrf: csrf, level: '1', category: '1', count: '1' });
  const page = (await client.get('/live/play')).body;
  assert.match(page, /<h1>Create d<\/h1>/);
  assert.match(page, /directory d/);
  const res = JSON.parse((await client.post('/live/run', { line: 'awk 1' }, JSON_HEADERS(csrf))).body) as Record<string, string>;
  assert.match(res['echo'] ?? '', /trainux: awk: command not available in this simulator/);
  await app.close();
});

// --- Succès liés aux commandes (sous-étape E) --------------------------------------------------

function unlockedSlugs(db: Db, userId: number): string[] {
  return (
    db.prepare('SELECT a.slug FROM user_achievements ua JOIN achievements a ON a.id = ua.achievement_id WHERE ua.user_id = ? ORDER BY a.slug').all(userId) as Array<{ slug: string }>
  ).map((row) => row.slug);
}

test('succès : commandes, longueur, tubes, outils, gestes dangereux, exercices', async () => {
  const { db, levelId, categoryId } = prepare();
  const userId = await addUser(db, 'alice');
  const settings = getSettings(db);
  const started = startLive(db, settings, { levelId, categoryIds: [categoryId], count: 3, random: false }, userId);
  assert.ok(started.ok);
  const state = started.state;
  const store = new TerminalStore();
  const play = (line: string) => {
    const exercise = currentExercise(db, state, 0);
    assert.ok(exercise !== null);
    const access = openTerminal(store, terminalKey('s', state), exercise, 'fr', terminalLimits(settings), 0);
    assert.ok(access !== null);
    return runLine(db, settings, state, exercise, access.terminal, line, 1000).unlocked;
  };

  assert.deepEqual(play('   '), []); // ligne vide : rien
  assert.deepEqual(play('pwd'), ['premiere-commande']);
  assert.deepEqual(play('pwd'), []);
  // Longueur : seulement si la ligne réussit.
  assert.deepEqual(play(`cat ${'fichier-absent-'.repeat(5)}`), []);
  assert.deepEqual(play(`echo ${'a'.repeat(60)}`), ['longue-ligne']);
  assert.deepEqual(play(`echo ${'a'.repeat(130)} > /dev/null`), ['tres-longue-ligne']);
  // Tubes : 3 puis 6, ligne réussie ; une ligne avec une commande absente ne compte pas.
  assert.deepEqual(play('echo a | awk 1 | cat | cat'), ['hors-piste']);
  assert.deepEqual(play('echo b | cat | cat | sort'), ['plombier']);
  assert.deepEqual(play('echo b | cat | cat | sort | uniq | wc -l | cat'), ['tuyauterie']);
  // Gestes dangereux : refusés par le simulateur, et notés.
  assert.deepEqual(play('rm -rf /'), ['apprenti-sorcier']);
  assert.deepEqual(play('sudo kill -9 1'), []);
  assert.deepEqual(play('sudo reboot'), []);
  assert.deepEqual(play('sudo userdel eleve'), []);
  assert.deepEqual(play('sudo rm -rf --no-preserve-root /'), ['casse-cou']);
  assert.equal(getCounter(db, userId, 'danger_total'), 5);
  assert.equal(getCounter(db, userId, 'unavailable_total'), 1); // reboot compte comme geste dangereux, pas comme outil manquant
  assert.deepEqual(play('ls /'), []); // le système est intact
  // Commandes différentes : compteur exact, sans doublon.
  assert.equal(getCounter(db, userId, 'commands_distinct'), new Set(['pwd', 'cat', 'echo', 'sort', 'uniq', 'wc', 'rm', 'sudo', 'kill', 'userdel', 'ls']).size);
  assert.equal(getCounter(db, userId, 'cmd:echo'), 1);
  for (const name of ['id', 'whoami', 'date', 'uname', 'hostname', 'df', 'du', 'ps', 'head']) play(name);
  assert.equal(getCounter(db, userId, 'commands_distinct'), 20);
  assert.ok(unlockedSlugs(db, userId).includes('boite-a-outils'));

  // Réussite d'un exercice : succès « premier exercice », affiché avec la ligne qui réussit.
  const solved = play('mkdir d');
  assert.ok(solved.includes('premier-exercice') && solved.includes('points-100') === (state.score >= 100));
  assert.ok((state.results[0]?.unlocked ?? []).includes('premier-exercice'));
  assert.ok((state.results[0]?.unlocked ?? []).includes('apprenti-sorcier')); // tout ce qui a été débloqué pendant l'exercice
  assert.equal(getCounter(db, userId, 'exercises_solved'), 1);
  assert.equal(getCounter(db, userId, 'exercises_no_hint'), 1);
  nextExercise(db, state);
  const second = currentExercise(db, state, 0);
  assert.ok(second !== null);
  skipExercise(db, state, second, 10);
  assert.deepEqual(state.results[1]?.unlocked, []);
  assert.equal(getCounter(db, userId, 'exercises_solved'), 1);
  assert.equal(getCounter(db, userId, 'commands_total'), 24);
  assert.deepEqual(
    unlockedSlugs(db, userId).filter((slug) => !slug.startsWith('points-')),
    ['apprenti-sorcier', 'boite-a-outils', 'casse-cou', 'hors-piste', 'longue-ligne', 'plombier', 'premier-exercice', 'premiere-commande', 'tres-longue-ligne', 'tuyauterie'],
  );
  db.close();
});

test('succès : invité sans succès ; affichage dans le terminal et sur les pages', async () => {
  const { db } = prepare();
  const guest = await guestGame(buildWebApp(config, db));
  assert.deepEqual((await guest.run('rm -rf /')).body['unlocked'], []);
  assert.equal(count(db, 'user_achievements'), 0);
  assert.equal(count(db, 'user_counters'), 0);
  await guest.app.close();

  const userId = await addUser(db, 'alice');
  const app = buildWebApp(config, db);
  const client = new Client(app);
  await client.login('alice', USER_PASSWORD);
  const csrf = extractCsrf((await client.get('/live')).body);
  await client.post('/live', { _csrf: csrf, level: '1', category: '1', count: '2' });
  const run = async (line: string) => JSON.parse((await client.post('/live/run', { line }, JSON_HEADERS(csrf))).body) as { unlocked: string[] };
  assert.match((await client.get('/live/play')).body, /data-unlocked="\[trainux : succès débloqué : \{name\}\]"/);
  assert.deepEqual((await run('ls')).unlocked, ['Première commande']);
  assert.deepEqual((await run('reboot')).unlocked, ['Apprenti sorcier']);
  assert.deepEqual((await run('mkdir d')).unlocked, ['Mise en pratique']);
  const feedback = (await client.get('/live/play')).body;
  for (const name of ['Première commande', 'Apprenti sorcier', 'Mise en pratique']) assert.match(feedback, new RegExp(`Succès débloqué : <strong>${name}</strong>`));
  await client.post('/live/next', { _csrf: csrf });
  await client.post('/live/skip', { _csrf: csrf });
  assert.doesNotMatch((await client.get('/live/play')).body, /Succès débloqué/); // pas de répétition à l'exercice suivant
  await client.post('/live/next', { _csrf: csrf });
  assert.match((await client.get('/live/result')).body, /<li>Première commande<\/li>\s*<li>Apprenti sorcier<\/li>\s*<li>Mise en pratique<\/li>/);
  // Page des succès : les succès cachés non débloqués restent masqués.
  const page = (await client.get('/achievements')).body;
  assert.match(page, /Apprenti sorcier/);
  assert.doesNotMatch(page, /Casse-cou|Hors-piste/);
  assert.equal(unlockedSlugs(db, userId).length, 3);
  await app.close();
});

test('succès : les règles du Test live se règlent comme les autres (console, import)', async () => {
  const { importAchievements } = await import('../src/core/achievements/engine.js');
  const db = freshDb();
  const ok = importAchievements(db, [
    { slug: 'marathon', name: 'Marathon', description: 'Dix tubes.', rule: 'pipe_count', params: { min_pipes: 10 } },
  ]);
  assert.deepEqual([ok.ok, ok.created], [true, 1]);
  const bad = importAchievements(db, [
    { slug: 'x1', name: 'X', description: 'x', rule: 'pipe_count', params: { min_pipes: 64 } },
    { slug: 'x2', name: 'X', description: 'x', rule: 'command_length', params: { min_chars: 5 } },
    { slug: 'x3', name: 'X', description: 'x', rule: 'commands_run', params: { count: 1, commande: 2 } },
  ]);
  assert.equal(bad.ok, false);
  assert.equal(bad.errors.length, 3);
  db.close();
});
