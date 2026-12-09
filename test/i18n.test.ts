// Étape 7 : traductions, sélecteur de langue, mise en forme.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { buildAdminApp } from '../src/admin/app.js';
import { importDocuments, parseContent } from '../src/core/content.js';
import { importExercises, starterFile } from '../src/core/exercises.js';
import type { Db } from '../src/core/db.js';
import { loadCatalogs, translator } from '../src/core/i18n.js';
import { buildWebApp } from '../src/web/app.js';
import { addUser, ADMIN_PASSWORD, Client, extractCsrf, freshDb, LAN_IP, ORIGIN, testConfig, USER_PASSWORD, openAllLevels } from './helpers.js';

const config = testConfig();
const ROOT = path.resolve(import.meta.dirname, '../..');
const catalogs = loadCatalogs();

function filesUnder(dir: string, extension: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return filesUnder(full, extension);
    return entry.name.endsWith(extension) ? [full] : [];
  });
}

function seed(db: Db): void {
  const report = importDocuments(
    db,
    [
      {
        category: { slug: 'fichiers' },
        questions: [
          { level: 'bac', type: 'free', text: { fr: 'Question en français ?', en: 'Question in English?' }, answer: 'x', explanation: { fr: 'Explication.', en: 'Explanation.' } },
          { level: 'bac+2', type: 'qcm', text: 'multi', choices: [{ text: 'b1', correct: true }, { text: 'b2', correct: true }, { text: 'm1' }] },
        ],
      },
    ],
    { source: 'import', dryRun: false },
  );
  assert.ok(report.ok);
}

// --- Fichiers de langue ---

test('langues : mêmes clés, mêmes variables, aucun texte vide', () => {
  const fr = catalogs.fr;
  const en = catalogs.en;
  assert.deepEqual([...fr.keys()].sort(), [...en.keys()].sort());
  const variables = (text: string) => (text.match(/\{[a-z]+\}/g) ?? []).sort().join(',');
  for (const [key, text] of fr) {
    const other = en.get(key) as string;
    assert.ok(text.trim() !== '' && other.trim() !== '', key);
    assert.equal(variables(text), variables(other), `variables de ${key}`);
  }
});

test('langues : toute clé utilisée existe, toute clé existante est utilisée', () => {
  const sources = [...filesUnder(path.join(ROOT, 'views'), '.eta'), ...filesUnder(path.join(ROOT, 'src'), '.ts')];
  const used = new Set<string>();
  for (const file of sources) {
    for (const match of fs.readFileSync(file, 'utf8').matchAll(/'([a-z]+(?:\.[a-z_]+)+)'/g)) used.add(match[1] as string);
  }
  const prefixes = new Set([...catalogs.fr.keys()].map((key) => key.split('.')[0]));
  // Toute chaîne « préfixe.suite » dont le préfixe est celui d'un groupe de traductions doit exister.
  const missing = [...used].filter((key) => prefixes.has(key.split('.')[0]) && !catalogs.fr.has(key));
  assert.deepEqual(missing, [], 'clés utilisées mais absentes des fichiers de langue');
  const unused = [...catalogs.fr.keys()].filter((key) => !used.has(key));
  assert.deepEqual(unused, [], 'clés jamais utilisées');
});

test('traduction : variables, clé absente, repli sur le français', () => {
  const fr = translator(catalogs, 'fr');
  const en = translator(catalogs, 'en');
  assert.equal(fr('question.progress', { n: 2, total: 5 }), 'Question 2 sur 5');
  assert.equal(en('question.progress', { n: 2, total: 5 }), 'Question 2 of 5');
  assert.equal(fr('question.progress', { n: 2 }), 'Question 2 sur {total}', 'variable manquante laissée visible');
  assert.equal(en('cle.absente'), 'cle.absente');
  assert.equal(fr('profile.home', { name: '<b>x</b>' }), '/home/<b>x</b>', 'texte brut : l’échappement est fait par le gabarit');
  const partial = { fr: catalogs.fr, en: new Map([['nav.home', 'Home']]) };
  assert.equal(translator(partial, 'en')('nav.quiz'), 'Quizz');
});

// --- Sélecteur de langue ---

test('visiteur : sélecteur de langue par cookie', async () => {
  const app = buildWebApp(config, freshDb());
  const client = new Client(app);
  const french = (await client.get('/login')).body;
  assert.match(french, /<html lang="fr">/);
  assert.match(french, /<button type="submit" class="wide mono">login<\/button>/);
  assert.match(french, /# progression non enregistrée/);
  // Choix de la langue dans la boîte de connexion, langue en cours marquée.
  assert.match(french, /<a class="button small current" href="\/lang\/fr">LANG=fr<\/a> <a class="button small" href="\/lang\/en">LANG=en<\/a>/);

  const switched = await app.inject({ method: 'GET', url: '/lang/en', headers: { referer: `${ORIGIN}/login` } });
  assert.equal(switched.statusCode, 303);
  assert.equal(switched.headers.location, '/login');
  const cookie = switched.headers['set-cookie'] as string;
  assert.match(cookie, /^trainux-lang=en; Path=\/; HttpOnly; SameSite=Lax; Max-Age=31536000$/);

  const english = await app.inject({ method: 'GET', url: '/login', headers: { cookie: 'trainux-lang=en' } });
  assert.match(english.body, /<html lang="en">/);
  assert.match(english.body, /<h1>Trainux 0\.5\.0 \(tty1\)<\/h1>/);
  assert.match(english.body, /# progress is not saved/);
  assert.match(english.body, /<a class="button small" href="\/lang\/fr">LANG=fr<\/a> <a class="button small current" href="\/lang\/en">LANG=en<\/a>/);
  assert.ok(!english.body.includes('progression'));

  for (const value of ['de', 'EN', '<script>', '../x', '']) {
    const res = await app.inject({ method: 'GET', url: '/login', headers: { cookie: `trainux-lang=${value}` } });
    assert.match(res.body, /<html lang="fr">/, value);
  }
  await app.close();
});

test('sélecteur de langue : code inconnu refusé, pas de redirection vers un autre site', async () => {
  const app = buildWebApp(config, freshDb());
  for (const code of ['de', 'EN', 'fr-FR', 'x']) {
    assert.equal((await app.inject({ method: 'GET', url: `/lang/${code}` })).statusCode, 404, code);
  }
  const targets: Array<[string | undefined, string]> = [
    [undefined, '/'],
    ['https://evil.example/login', '/'],
    [`${ORIGIN}.evil.example/x`, '/'],
    [`${ORIGIN}//evil.example/x`, '/'],
    ['pas une adresse', '/'],
    [`${ORIGIN}/quiz?x=1#y`, '/quiz'],
  ];
  for (const [referer, expected] of targets) {
    const res = await app.inject({ method: 'GET', url: '/lang/en', headers: referer === undefined ? {} : { referer } });
    assert.equal(res.headers.location, expected, String(referer));
  }
  const production = buildWebApp({ ...config, env: 'production', webSecure: true }, freshDb(), { logger: false });
  const secure = await production.inject({ method: 'GET', url: '/lang/fr' });
  assert.match(secure.headers['set-cookie'] as string, /; Secure$/);
  await app.close();
  await production.close();
});

test('visiteur en anglais : messages d’erreur et mode invité traduits', async () => {
  const db = freshDb();
  seed(db);
  const app = buildWebApp(config, db);
  const client = new Client(app, { cookie: 'trainux-lang=en' });
  // Le client de test n'envoie qu'un cookie : on joint celui de langue à celui de session.
  const withLang = () => {
    if (client.cookie && !client.cookie.includes('trainux-lang')) client.cookie = `${client.cookie}; trainux-lang=en`;
  };
  const csrf = await client.csrf();
  withLang();
  const refused = await client.post('/login', { _csrf: csrf, username: 'nobody', password: 'wrong' });
  assert.equal(refused.statusCode, 401);
  assert.match(refused.body, /Wrong username or password\./);

  await client.post('/guest', { _csrf: csrf });
  withLang();
  const home = (await client.get('/')).body;
  assert.match(home, /Guest mode: progress is not saved\./);
  // Accueil : deux gros boutons, et pas de boutons de mode dans le bandeau hors d'une partie.
  assert.match(home, /<a class="mode-box mode-quizz" href="\/quiz"><strong>\.\/trainux\/quizz<\/strong><\/a>/);
  assert.match(home, /<a class="mode-box mode-shell" href="\/live"><strong>\.\/trainux\/shell<\/strong><\/a>/);
  assert.match(home, /<p class="quote">“I hear and I forget\. I see and I remember\. I do and I understand\.” <span class="quote-author">— Confucius<\/span><\/p>/);
  assert.ok(!/<a class="button[^"]*" href="\/quiz">/.test(home));
  const token = extractCsrf((await client.get('/quiz')).body);
  const empty = await client.post('/quiz', { _csrf: token, level: '3', category: '1', count: '3' });
  assert.match(empty.body, /No question for this level and these categories\./);
  const bounds = await client.post('/quiz', { _csrf: token, level: '1', category: '1', count: '99' });
  assert.match(bounds.body, /Number of questions: between 1 and 50\./);

  await client.post('/quiz', { _csrf: token, level: '1', category: '1', count: '1' });
  const page = (await client.get('/quiz/play')).body;
  assert.match(page, /Question 1 of 1 · Level cat premiers_pas\.txt · Score 0 · Streak 0/);
  assert.match(page, /Question in English\?/);
  const q = /name="q" value="([0-9]+)"/.exec(page)?.[1] as string;
  await client.post('/quiz/answer', { _csrf: token, q, answer: 'x' });
  const feedback = (await client.get('/quiz/play')).body;
  assert.match(feedback, /Right answer/);
  assert.match(feedback, /Expected answer: <code>x<\/code>/);
  assert.match(feedback, /Explanation\./);
  await client.post('/quiz/next', { _csrf: token });
  const result = (await client.get('/quiz/result')).body;
  assert.match(result, /Right answers: 1 out of 1/);
  assert.match(result, /Guest mode: this score is not saved\./);
  await app.close();
});

test('compte : langue du profil, prioritaire sur le cookie', async () => {
  const db = freshDb();
  seed(db);
  await addUser(db, 'alice');
  const app = buildWebApp(config, db);
  const client = new Client(app);
  await client.login('alice', USER_PASSWORD);
  const home = (await client.get('/')).body;
  assert.match(home, /aria-label="Connecté : alice"/);
  assert.match(home, /<strong class="who-name">alice<\/strong>\s*<span class="who-stats">Niveau 1 · Rang non classé<\/span>\s*<\/span>\s*<span class="avatar avatar-36" aria-hidden="true">A<\/span>/);
  assert.ok(!home.includes('/lang/en'), 'pas de sélecteur pour un compte : la langue est dans le profil');

  const csrf = extractCsrf(home);
  await client.post('/profile/prefs', { _csrf: csrf, locale: 'en' });
  client.cookie = `${client.cookie}; trainux-lang=fr`;
  const english = (await client.get('/profile')).body;
  assert.match(english, /<html lang="en">/);
  assert.match(english, /aria-label="Signed in: alice"/);
  assert.match(english, /<span class="who-stats">Level 1 · Rank unranked<\/span>/);
  assert.match(english, /<h1 class="mono">\/home\/alice<\/h1>/);
  assert.match(english, /<span class="tile-label">Games<\/span><strong class="tile-value">0<\/strong>/);
  assert.match(english, /Next level at 100 points/);
  for (const [url, expected] of [['/achievements', /0 of 36 unlocked/], ['/leaderboard', /Your rank: unranked \(no points yet\)/], ['/password', /Rule: at least 12 characters\./], ['/quiz', /Up to 3 tip\(s\)/]] as const) {
    assert.match((await client.get(url)).body, expected, url);
  }
  const weak = await client.post('/password', { _csrf: csrf, current: USER_PASSWORD, next: 'short', confirm: 'short' });
  assert.match(weak.body, /New password refused: too short\./);
  await app.close();
});

test('réponses partielles affichées à part', async () => {
  const db = openAllLevels(freshDb());
  seed(db);
  await addUser(db, 'alice');
  const app = buildWebApp(config, db);
  const client = new Client(app);
  await client.login('alice', USER_PASSWORD);
  const csrf = extractCsrf((await client.get('/quiz')).body);
  await client.post('/quiz', { _csrf: csrf, level: '2', category: '1', count: '1' });
  const page = (await client.get('/quiz/play')).body;
  const q = /name="q" value="([0-9]+)"/.exec(page)?.[1] as string;
  const one = /value="([0-9]+)"> b1/.exec(page)?.[1] as string;
  await client.post('/quiz/answer', { _csrf: csrf, q, choice: one });
  assert.match((await client.get('/quiz/play')).body, /Réponse partiellement juste/);
  await client.post('/quiz/next', { _csrf: csrf });
  const profile = (await client.get('/profile')).body;
  assert.match(profile, /<span class="tile-label">Partielles<\/span><strong class="tile-value">1<\/strong>/);
  assert.match(profile, /<strong class="tile-value small">8 pts<\/strong>\s*<span class="tile-text">1 réponse\(s\) · 0 bonne\(s\) · 1 partielle\(s\)<\/span>\s*<span class="tile-note">Terminée<\/span>/);

  await addUser(db, 'root1', 'admin');
  const adminApp = buildAdminApp(config, db);
  const admin = new Client(adminApp, { 'x-forwarded-for': LAN_IP });
  await admin.login('root1', ADMIN_PASSWORD);
  assert.match((await admin.get('/users/1')).body, /Bonnes : 0 · Partielles : 1/);
  await app.close();
  await adminApp.close();
});

test('le texte traduit est échappé comme le reste', async () => {
  const db = freshDb();
  await addUser(db, '<b>x</b>'); // pseudo impossible par l'interface
  const app = buildWebApp(config, db);
  const client = new Client(app);
  const session = (await import('../src/core/sessions.js')).createSession(db, 'web', 'user', 1);
  client.cookie = `trainux=${session.token}`;
  const profile = (await client.get('/profile')).body;
  assert.ok(profile.includes('/home/&lt;b&gt;x&lt;/b&gt;'));
  assert.ok(!profile.includes('<b>x</b>'));
  await app.close();
});

// --- Console : toujours en français ---

test('console admin : en français, quel que soit le cookie de langue', async () => {
  const db = freshDb();
  await addUser(db, 'root1', 'admin');
  const app = buildAdminApp(config, db);
  const res = await app.inject({ method: 'GET', url: '/login', headers: { 'x-forwarded-for': LAN_IP, cookie: 'trainux-lang=en' } });
  assert.match(res.body, /<html lang="fr">/);
  assert.match(res.body, /<h1>Connexion<\/h1>/);
  assert.match(res.body, /<span class="console-name">Console admin<\/span>/);
  assert.match(res.body, /<button type="submit" class="wide">Connexion<\/button>/);
  assert.equal((await app.inject({ method: 'GET', url: '/lang/en', headers: { 'x-forwarded-for': LAN_IP } })).statusCode, 303, 'route inconnue : renvoi à la connexion');
  await app.close();
});

// --- Mise en forme ---

test('fichiers de style : servis sur le site et sur la console, même sans connexion', async () => {
  const db = freshDb();
  await addUser(db, 'root1', 'admin');
  const web = buildWebApp(config, db);
  const admin = buildAdminApp(config, db);
  const lan = { 'x-forwarded-for': LAN_IP };
  for (const [name, type] of [['base.css', /^text\/css/], ['site.css', /^text\/css/], ['admin.css', /^text\/css/], ['favicon.svg', /^image\/svg\+xml/], ['quiz.js', /^text\/javascript/], ['life.js', /^text\/javascript/], ['logo.png', /^image\/png/]] as const) {
    for (const res of [await web.inject({ method: 'GET', url: `/static/${name}` }), await admin.inject({ method: 'GET', url: `/static/${name}`, headers: lan })]) {
      assert.equal(res.statusCode, 200, name);
      assert.match(res.headers['content-type'] as string, type, name);
      assert.equal(res.headers['x-content-type-options'], 'nosniff');
    }
  }
  // Hors réseau local, la console ne sert rien, pas même une feuille de style.
  assert.equal((await admin.inject({ method: 'GET', url: '/static/base.css', headers: { 'x-forwarded-for': '203.0.113.9' } })).statusCode, 403);
  assert.equal((await admin.inject({ method: 'GET', url: '/static/absent.css', headers: lan })).statusCode, 404);
  assert.equal((await admin.inject({ method: 'GET', url: '/users', headers: lan })).statusCode, 303, 'le reste exige toujours la connexion');
  // Les feuilles de style ne chargent rien d'extérieur.
  for (const name of ['base.css', 'site.css', 'admin.css']) {
    const css = (await web.inject({ method: 'GET', url: `/static/${name}` })).body;
    assert.ok(!/url\(|@import|expression\(|javascript:/i.test(css), name);
  }
  await web.close();
  await admin.close();
});

test('toutes les pages respectent la politique de contenu : rien en ligne, rien d’extérieur', async () => {
  const db = freshDb();
  seed(db);
  await addUser(db, 'alice');
  await addUser(db, 'root1', 'admin');
  const web = buildWebApp(config, db);
  const admin = buildAdminApp(config, db);
  const user = new Client(web);
  await user.login('alice', USER_PASSWORD);
  const csrf = extractCsrf((await user.get('/quiz')).body);
  await user.post('/quiz', { _csrf: csrf, level: '1', category: '1', count: '1', timed: '1' });
  importExercises(db, parseContent(fs.readFileSync(starterFile(), 'utf8')), { source: 'seed', dryRun: false });
  const player = new Client(web);
  await player.post('/guest', { _csrf: extractCsrf((await player.get('/login')).body) });
  const playerCsrf = extractCsrf((await player.get('/live')).body);
  await player.post('/live', { _csrf: playerCsrf, level: '1', category: '1', count: '1' });
  const root = new Client(admin, { 'x-forwarded-for': LAN_IP });
  await root.login('root1', ADMIN_PASSWORD);

  const pages: Array<[Client, string]> = [
    ...['/', '/quiz', '/quiz/play', '/profile', '/achievements', '/leaderboard', '/password'].map((url): [Client, string] => [user, url]),
    ...['/', '/live', '/live/play'].map((url): [Client, string] => [player, url]),
    [new Client(web), '/login'],
    ...['/', '/users', '/users/1', '/content', '/content/new', '/content/1', '/content/import', '/categories', '/categories/1', '/levels', '/levels/1', '/achievements', '/achievements/1', '/settings', '/logs', '/password', '/exercises', '/exercises/new', '/exercises/1', '/exercises/import'].map((url): [Client, string] => [root, url]),
    [new Client(admin, { 'x-forwarded-for': LAN_IP }), '/login'],
  ];
  // Visiteur : la racine mène directement à la connexion.
  const visitor = await new Client(web).get('/');
  assert.equal(visitor.statusCode, 303);
  assert.equal(visitor.headers.location, '/login');
  for (const [client, url] of pages) {
    const res = await client.get(url);
    assert.equal(res.statusCode, 200, url);
    const html = res.body;
    assert.ok(!/<style/i.test(html), `${url} : balise style`);
    assert.ok(!/\sstyle=/i.test(html), `${url} : attribut style`);
    assert.ok(!/\son[a-z]+=/i.test(html), `${url} : gestionnaire d’événement en ligne`);
    assert.ok(!/<script(?![^>]*\ssrc="\/static\/[a-z.]+\?v=[0-9a-f]{12}")/i.test(html), `${url} : script en ligne`);
    assert.ok(!/javascript:/i.test(html), url);
    for (const match of html.matchAll(/\s(?:href|src|action)="([^"]*)"/g)) {
      assert.match(match[1] as string, /^\/(?!\/)/, `${url} : adresse externe ${match[1]}`);
    }
    assert.match(html, /<link rel="stylesheet" href="\/static\/base\.css\?v=[0-9a-f]{12}">/, url);
    assert.match(html, /<meta name="viewport"/, url);
  }
  await web.close();
  await admin.close();
});

test('habillage : logo, fond animé sur le site seulement, mention en bas de page', async () => {
  const db = freshDb();
  await addUser(db, 'root1', 'admin');
  const web = buildWebApp(config, db);
  const admin = buildAdminApp(config, db);
  const site = (await new Client(web).get('/login')).body;
  // Page de connexion : bandeau réduit au logo, sans navigation ni boîte de logo à part.
  assert.match(site, /<header class="menu-box brand-only"><span class="brand"><img src="\/static\/logo\.png\?v=[0-9a-f]{12}" alt="Trainux" width="250"/);
  assert.ok(!site.includes('<nav class="menu-box"') && !site.includes('welcome-box'));
  assert.match(site, /<script src="\/static\/life\.js\?v=[0-9a-f]{12}" defer><\/script>/);
  assert.match(site, /Site réalisé avec Claude/);
  const english = await web.inject({ method: 'GET', url: '/login', headers: { cookie: 'trainux-lang=en' } });
  assert.match(english.body, /Site built with Claude/);

  const consolePage = (await new Client(admin, { 'x-forwarded-for': LAN_IP }).get('/login')).body;
  assert.match(consolePage, /<img src="\/static\/logo\.png\?v=[0-9a-f]{12}" alt="Trainux"/);
  assert.match(consolePage, /Site réalisé avec Claude/);
  assert.ok(!consolePage.includes('life.js'), 'pas d’animation sur la console');

  // Le script du fond animé ne crée pas de style en ligne, ne charge rien et n'évalue rien.
  const script = (await web.inject({ method: 'GET', url: '/static/life.js' })).body;
  for (const forbidden of ['createElement("style")', 'eval(', 'innerHTML', 'fetch(', 'XMLHttpRequest', 'document.write', 'import(', 'http://', 'https://']) {
    assert.ok(!script.includes(forbidden), forbidden);
  }
  await web.close();
  await admin.close();
});

test('fichiers statiques : jamais de copie périmée dans le navigateur', async () => {
  const app = buildWebApp(config, freshDb());
  const first = await app.inject({ method: 'GET', url: '/static/site.css' });
  assert.equal(first.headers['cache-control'], 'no-cache', 'le navigateur doit revalider à chaque fois');
  const etag = first.headers.etag as string;
  assert.match(etag, /^"[0-9a-f]{32}"$/);
  const again = await app.inject({ method: 'GET', url: '/static/site.css', headers: { 'if-none-match': etag } });
  assert.deepEqual([again.statusCode, again.body], [304, '']);
  const stale = await app.inject({ method: 'GET', url: '/static/site.css', headers: { 'if-none-match': '"ancienne"' } });
  assert.equal(stale.statusCode, 200);
  assert.notEqual((await app.inject({ method: 'GET', url: '/static/base.css' })).headers.etag, etag);

  // L'adresse porte une empreinte : elle change dès qu'un fichier change.
  const page = (await app.inject({ method: 'GET', url: '/login' })).body;
  const version = /\/static\/site\.css\?v=([0-9a-f]{12})"/.exec(page)?.[1];
  assert.ok(version);
  assert.equal((await app.inject({ method: 'GET', url: `/static/site.css?v=${version}` })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/static/site.css?v=autre' })).statusCode, 200, 'le paramètre ne sert qu’au cache');

  // Le fond animé place lui-même son canvas, sans dépendre de la feuille de style.
  const script = (await app.inject({ method: 'GET', url: '/static/life.js' })).body;
  assert.match(script, /canvas\.style\.position = "fixed"/);
  assert.match(script, /canvas\.style\.zIndex = "-1"/);
  await app.close();
});

test('cartouche du joueur : pseudo, niveau, rang et menu déroulant', async () => {
  const db = freshDb();
  seed(db);
  const alice = await addUser(db, 'alice');
  const bob = await addUser(db, 'bob');
  db.prepare('INSERT INTO user_stats (user_id, points, level) VALUES (?, 600, 4), (?, 150, 2)').run(bob, alice);
  const app = buildWebApp(config, db);
  const client = new Client(app);
  await client.login('alice', USER_PASSWORD);
  const home = (await client.get('/')).body;
  const badge = /<details class="badge">([\s\S]*?)<\/details>/.exec(home)?.[1] as string;
  assert.match(badge, /<strong class="who-name">alice<\/strong>\s*<span class="who-stats">Niveau 2 · Rang 2<\/span>/);
  // Le menu contient Profil, Succès et Quitter, dans cet ordre.
  const order = ['href="/profile"', 'href="/achievements"', 'action="/logout"'].map((item) => badge.indexOf(item));
  assert.ok(order[0] !== -1 && (order[0] as number) < (order[1] as number) && (order[1] as number) < (order[2] as number));
  assert.match(badge, /<button type="submit" class="item">Quitter<\/button>/);
  assert.ok(!home.includes('<details class="badge" open'), 'menu fermé par défaut');

  // La déconnexion depuis le menu fonctionne, et exige toujours le jeton.
  assert.equal((await client.post('/logout', {})).statusCode, 403);
  assert.equal((await client.post('/logout', { _csrf: extractCsrf(badge) })).statusCode, 303);
  assert.ok(!(await client.get('/')).body.includes('class="badge"'), 'plus de cartouche une fois déconnecté');

  // Invité : cartouche sans niveau ni rang, avec seulement « Quitter ».
  const guest = new Client(app);
  await guest.post('/guest', { _csrf: await guest.csrf() });
  const guestBadge = /<details class="badge">([\s\S]*?)<\/details>/.exec((await guest.get('/')).body)?.[1] as string;
  assert.match(guestBadge, /<strong class="who-name">Invité<\/strong>/);
  assert.ok(!guestBadge.includes('who-stats') && !guestBadge.includes('/profile') && guestBadge.includes('action="/logout"'));
  await app.close();
});

test('catégories du quizz : boutons à cocher, cochés par défaut', async () => {
  const db = freshDb();
  seed(db);
  const app = buildWebApp(config, db);
  const guest = new Client(app);
  await guest.post('/guest', { _csrf: await guest.csrf() });
  const page = (await guest.get('/quiz')).body;
  const toggles = page.match(/<label class="toggle"><input type="checkbox" name="category" value="[0-9]+" checked><span>[^<]+<\/span><\/label>/g) ?? [];
  assert.equal(toggles.length, 8);
  const css = (await app.inject({ method: 'GET', url: '/static/base.css' })).body;
  assert.match(css, /\.toggle input:checked \+ span \{ background: #248f5a;/);
  // Une case décochée n'est pas envoyée : la partie ne porte que sur les catégories cochées.
  const csrf = extractCsrf(page);
  assert.equal((await guest.post('/quiz', { _csrf: csrf, level: '1', category: '2', count: '1' })).statusCode, 400, 'catégorie sans question');
  assert.equal((await guest.post('/quiz', { _csrf: csrf, level: '1', category: '1', count: '1' })).statusCode, 303);
  await app.close();
});

test('menus : boutons des modes seulement pendant un mode, menu latéral sur la console', async () => {
  const db = freshDb();
  await addUser(db, 'alice');
  await addUser(db, 'root1', 'admin');
  const web = buildWebApp(config, db);
  const user = new Client(web);
  await user.login('alice', USER_PASSWORD);
  const navOf = (html: string): string => /<nav class="menu-box">([\s\S]*?)<\/nav>/.exec(html)?.[1] as string;
  // Accueil : aucun bouton dans le bandeau, le logo au centre ; Accueil, Profil, Succès, Classement dans le menu du cartouche.
  const homeNav = navOf((await user.get('/')).body);
  assert.equal((homeNav.match(/<a class="button/g) ?? []).length, 0);
  assert.equal((homeNav.match(/<a class="item/g) ?? []).length, 4);
  assert.ok(!homeNav.includes('/opt') && !homeNav.includes('/maxwell/prefs'), 'réglage de Maxwell dans le profil, pas dans le menu');
  assert.match(homeNav, /<\/div>\s*<a class="brand" href="\/"><img src="\/static\/logo\.png[^"]*" alt="Trainux"[^>]*><\/a>\s*<div class="menu-zone menu-right">/);
  assert.equal((homeNav.match(/<a /g) ?? []).length, 5, 'aucun autre lien dans le bandeau que le logo et le menu');
  // Dans un mode : les trois boutons, celui du mode en cours marqué.
  for (const [url, current] of [['/quiz', '/quiz'], ['/live', '/live'], ['/daily-script', '/daily-script']] as Array<[string, string]>) {
    const nav = navOf((await user.get(url)).body);
    assert.equal((nav.match(/<a class="button/g) ?? []).length, 3, url);
    assert.match(nav, new RegExp(`<a class="button current" href="${current}" aria-current="page">`), url);
  }
  for (const url of ['/profile', '/achievements', '/leaderboard', '/password']) {
    assert.equal((navOf((await user.get(url)).body).match(/<a class="button/g) ?? []).length, 0, url);
  }

  const admin = buildAdminApp(config, db);
  const root = new Client(admin, { 'x-forwarded-for': LAN_IP });
  await root.login('root1', ADMIN_PASSWORD);
  const home = (await root.get('/')).body;
  // Bandeau du haut : seulement le compte connecté et la déconnexion.
  const account = /<nav class="menu-box account">([\s\S]*?)<\/nav>/.exec(home)?.[1] as string;
  assert.match(account, /Connecté : <strong>root1<\/strong>/);
  assert.match(account, /action="\/logout"/);
  assert.ok(!account.includes('<a '));
  // Menu latéral par rubriques ; import et export rangés avec le Quizz et le Shell.
  const sidebar = /<nav class="sidebar"[^>]*>([\s\S]*?)<\/nav>/.exec(home)?.[1] as string;
  assert.deepEqual([...sidebar.matchAll(/<h2>([^<]+)<\/h2>/g)].map((m) => m[1]), ['Quizz', 'Shell', 'Défi du jour', 'Commun', 'Serveur']);
  assert.equal((sidebar.match(/<a /g) ?? []).length, 16);
  assert.match(sidebar, /<li><a href="\/achievements">Succès<\/a><\/li>\s*<li><a href="\/maxwell">Maxwell<\/a><\/li>/);
  assert.match(sidebar, /<h2>Quizz<\/h2>\s*<ul>\s*<li><a href="\/content">Questions<\/a><\/li>\s*<li><a href="\/content\/import">Import et export<\/a><\/li>/);
  assert.match(sidebar, /<h2>Shell<\/h2>\s*<ul>\s*<li><a href="\/exercises">Exercices<\/a><\/li>\s*<li><a href="\/exercises\/import">Import et export<\/a><\/li>/);
  assert.match(sidebar, /<a href="\/" class="current" aria-current="page">Accueil<\/a>/);
  for (const [url, current] of [['/content/import', '/content/import'], ['/content/new', '/content'], ['/exercises/import', '/exercises/import'], ['/levels', '/levels']] as Array<[string, string]>) {
    const page = (await root.get(url)).body;
    const marked = [...page.matchAll(/<a href="([^"]+)" class="current"/g)].map((m) => m[1]);
    assert.deepEqual(marked, [current], url);
  }
  assert.ok(!home.includes('menu-grid'), 'plus de grille en double sur l’accueil');
  await web.close();
  await admin.close();
});

test('bandeau : liens selon la situation, déconnexion toujours disponible', async () => {
  const db = freshDb();
  await addUser(db, 'alice');
  const app = buildWebApp(config, db);
  // Visiteur : la racine mène à la connexion, une seule boîte, sans bandeau.
  const visitor = new Client(app);
  const root = await visitor.get('/');
  assert.deepEqual([root.statusCode, root.headers.location], [303, '/login']);
  const login = (await visitor.get('/login')).body;
  assert.ok(!login.includes('class="menu-box"') && !login.includes('action="/logout"') && !login.includes('href="/profile"'));
  assert.equal((login.match(/<main /g) ?? []).length, 1);
  assert.match(login, /<main class="card narrow">\s*<div class="tty">\s*<div class="box-head">\s*<h1>Trainux 0\.5\.0 \(tty1\)<\/h1>/);
  assert.ok(login.indexOf('action="/login"') < login.indexOf('action="/guest"'), 'connexion invité sous la connexion');

  const guest = new Client(app);
  await guest.post('/guest', { _csrf: await guest.csrf() });
  const guestHome = (await guest.get('/')).body;
  assert.ok(guestHome.includes('class="mode-box mode-quizz" href="/quiz"') && guestHome.includes('action="/logout"') && guestHome.includes('/lang/en'));
  assert.ok(!guestHome.includes('href="/profile"') && !guestHome.includes('href="/leaderboard"'));

  const user = new Client(app);
  await user.login('alice', USER_PASSWORD);
  const userHome = (await user.get('/')).body;
  for (const link of ['/quiz', '/live', '/profile', '/achievements', '/leaderboard']) assert.ok(userHome.includes(`href="${link}"`), link);
  assert.ok(userHome.includes('action="/logout"'));
  await app.close();
});
