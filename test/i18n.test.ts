// Étape 7 : traductions, sélecteur de langue, mise en forme.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { buildAdminApp } from '../src/admin/app.js';
import { importDocuments } from '../src/core/content.js';
import type { Db } from '../src/core/db.js';
import { loadCatalogs, translator } from '../src/core/i18n.js';
import { buildWebApp } from '../src/web/app.js';
import { addUser, ADMIN_PASSWORD, Client, extractCsrf, freshDb, LAN_IP, ORIGIN, testConfig, USER_PASSWORD } from './helpers.js';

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
  assert.equal(fr('profile.heading', { name: '<b>x</b>' }), 'Profil de <b>x</b>', 'texte brut : l’échappement est fait par le gabarit');
  const partial = { fr: catalogs.fr, en: new Map([['nav.home', 'Home']]) };
  assert.equal(translator(partial, 'en')('nav.quiz'), 'Quizz');
});

// --- Sélecteur de langue ---

test('visiteur : sélecteur de langue par cookie', async () => {
  const app = buildWebApp(config, freshDb());
  const client = new Client(app);
  const french = (await client.get('/login')).body;
  assert.match(french, /<html lang="fr">/);
  assert.match(french, /Se connecter/);
  assert.match(french, /<a href="\/lang\/fr">FR<\/a> · <a href="\/lang\/en">EN<\/a>/);

  const switched = await app.inject({ method: 'GET', url: '/lang/en', headers: { referer: `${ORIGIN}/login` } });
  assert.equal(switched.statusCode, 303);
  assert.equal(switched.headers.location, '/login');
  const cookie = switched.headers['set-cookie'] as string;
  assert.match(cookie, /^trainux-lang=en; Path=\/; HttpOnly; SameSite=Lax; Max-Age=31536000$/);

  const english = await app.inject({ method: 'GET', url: '/login', headers: { cookie: 'trainux-lang=en' } });
  assert.match(english.body, /<html lang="en">/);
  assert.match(english.body, /<h1>Sign in<\/h1>/);
  assert.match(english.body, /Play as a guest/);
  assert.ok(!english.body.includes('Se connecter'));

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
  const production = buildWebApp({ ...config, env: 'production' }, freshDb(), { logger: false });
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
  assert.match(home, /Play the quiz/);
  const token = extractCsrf((await client.get('/quiz')).body);
  const empty = await client.post('/quiz', { _csrf: token, level: '5', category: '1', count: '3' });
  assert.match(empty.body, /No question for this level and these categories\./);
  const bounds = await client.post('/quiz', { _csrf: token, level: '1', category: '1', count: '99' });
  assert.match(bounds.body, /Number of questions: between 1 and 50\./);

  await client.post('/quiz', { _csrf: token, level: '1', category: '1', count: '1' });
  const page = (await client.get('/quiz/play')).body;
  assert.match(page, /Question 1 of 1 · Level High school · Score 0 · Streak 0/);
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
  assert.match(home, /Connecté : <strong>alice<\/strong>/);
  assert.ok(!home.includes('/lang/en'), 'pas de sélecteur pour un compte : la langue est dans le profil');

  const csrf = extractCsrf(home);
  await client.post('/profile/prefs', { _csrf: csrf, locale: 'en' });
  client.cookie = `${client.cookie}; trainux-lang=fr`;
  const english = (await client.get('/profile')).body;
  assert.match(english, /<html lang="en">/);
  assert.match(english, /Signed in: <strong>alice<\/strong>/);
  assert.match(english, /<h1>Profile of alice<\/h1>/);
  assert.match(english, /Games: 0 · Answers: 0 · Right: 0 · Partial: 0/);
  for (const [url, expected] of [['/achievements', /To unlock \(17\)/], ['/leaderboard', /Your rank: unranked \(no points yet\)/], ['/password', /Rule: at least 12 characters\./], ['/quiz', /Random order/]] as const) {
    assert.match((await client.get(url)).body, expected, url);
  }
  const weak = await client.post('/password', { _csrf: csrf, current: USER_PASSWORD, next: 'short', confirm: 'short' });
  assert.match(weak.body, /New password refused: too short\./);
  await app.close();
});

test('réponses partielles affichées à part', async () => {
  const db = freshDb();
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
  assert.match(profile, /Parties : 1 · Réponses : 1 · Bonnes : 0 · Partielles : 1/);
  assert.match(profile, /<td>8<\/td><td>1<\/td><td>0<\/td><td>1<\/td><td>terminée<\/td>/);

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
  assert.ok(profile.includes('Profil de &lt;b&gt;x&lt;/b&gt;'));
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
  assert.match(res.body, /<h1>Console admin<\/h1>/);
  assert.match(res.body, /Se connecter/);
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
  for (const [name, type] of [['base.css', /^text\/css/], ['site.css', /^text\/css/], ['admin.css', /^text\/css/], ['favicon.svg', /^image\/svg\+xml/], ['quiz.js', /^text\/javascript/]] as const) {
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
  const root = new Client(admin, { 'x-forwarded-for': LAN_IP });
  await root.login('root1', ADMIN_PASSWORD);

  const pages: Array<[Client, string]> = [
    ...['/', '/quiz', '/quiz/play', '/profile', '/achievements', '/leaderboard', '/password'].map((url): [Client, string] => [user, url]),
    [new Client(web), '/'],
    [new Client(web), '/login'],
    ...['/', '/users', '/users/1', '/content', '/content/new', '/content/1', '/content/import', '/categories', '/categories/1', '/levels', '/levels/1', '/achievements', '/achievements/1', '/settings', '/logs', '/password'].map((url): [Client, string] => [root, url]),
    [new Client(admin, { 'x-forwarded-for': LAN_IP }), '/login'],
  ];
  for (const [client, url] of pages) {
    const res = await client.get(url);
    assert.equal(res.statusCode, 200, url);
    const html = res.body;
    assert.ok(!/<style/i.test(html), `${url} : balise style`);
    assert.ok(!/\sstyle=/i.test(html), `${url} : attribut style`);
    assert.ok(!/\son[a-z]+=/i.test(html), `${url} : gestionnaire d’événement en ligne`);
    assert.ok(!/<script(?![^>]*\ssrc="\/static\/[a-z.]+")/i.test(html), `${url} : script en ligne`);
    assert.ok(!/javascript:/i.test(html), url);
    for (const match of html.matchAll(/\s(?:href|src|action)="([^"]*)"/g)) {
      assert.match(match[1] as string, /^\/(?!\/)/, `${url} : adresse externe ${match[1]}`);
    }
    assert.match(html, /<link rel="stylesheet" href="\/static\/base\.css">/, url);
    assert.match(html, /<meta name="viewport"/, url);
  }
  await web.close();
  await admin.close();
});

test('bandeau : liens selon la situation, déconnexion toujours disponible', async () => {
  const db = freshDb();
  await addUser(db, 'alice');
  const app = buildWebApp(config, db);
  const visitor = (await new Client(app).get('/')).body;
  assert.match(visitor, /<a href="\/login">Se connecter ou jouer en invité<\/a>/);
  assert.ok(!visitor.includes('action="/logout"') && !visitor.includes('href="/profile"'));

  const guest = new Client(app);
  await guest.post('/guest', { _csrf: await guest.csrf() });
  const guestHome = (await guest.get('/')).body;
  assert.ok(guestHome.includes('href="/quiz"') && guestHome.includes('action="/logout"') && guestHome.includes('/lang/en'));
  assert.ok(!guestHome.includes('href="/profile"') && !guestHome.includes('href="/leaderboard"'));

  const user = new Client(app);
  await user.login('alice', USER_PASSWORD);
  const userHome = (await user.get('/')).body;
  for (const link of ['/quiz', '/profile', '/achievements', '/leaderboard']) assert.ok(userHome.includes(`href="${link}"`), link);
  assert.ok(userHome.includes('action="/logout"'));
  await app.close();
});
