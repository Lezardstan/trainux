// Tests de sécurité : parcours complets à travers les serveurs web et admin.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildAdminApp } from '../src/admin/app.js';
import { hashToken } from '../src/core/sessions.js';
import { buildWebApp } from '../src/web/app.js';
import {
  addUser,
  ADMIN_ORIGIN,
  ADMIN_PASSWORD,
  Client,
  count,
  extractCsrf,
  freshDb,
  LAN_IP,
  ORIGIN,
  testConfig,
  USER_PASSWORD,
} from './helpers.js';

const config = testConfig();
const lan = { 'x-forwarded-for': LAN_IP };

async function web() {
  const db = freshDb();
  await addUser(db, 'alice');
  const app = buildWebApp(config, db);
  return { db, app, client: new Client(app) };
}

async function admin() {
  const db = freshDb();
  await addUser(db, 'root1', 'admin');
  const app = buildAdminApp(config, db);
  return { db, app, client: new Client(app, lan) };
}

// --- En-têtes ---

test('en-têtes de sécurité présents sur toutes les réponses, erreurs comprises', async () => {
  const { app, client } = await web();
  const responses = [
    await client.get('/'),
    await client.get('/login'),
    await client.get('/introuvable'),
    await client.post('/logout', {}), // 403 : pas de jeton
  ];
  for (const res of responses) {
    const csp = res.headers['content-security-policy'] as string;
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /form-action 'self'/);
    assert.ok(!csp.includes('unsafe-inline') && !csp.includes('unsafe-eval'));
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['x-frame-options'], 'DENY');
    assert.equal(res.headers['referrer-policy'], 'same-origin');
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.headers['x-powered-by'], undefined);
  }
  await app.close();
});

test('production : HSTS, cookie __Host- et Secure', async () => {
  const db = freshDb();
  await addUser(db, 'alice');
  const app = buildWebApp({ ...config, env: 'production', webSecure: true }, db, { logger: false });
  const client = new Client(app);
  const res = await client.get('/login');
  assert.match(res.headers['strict-transport-security'] as string, /max-age=31536000/);
  assert.match(client.lastSetCookie as string, /^__Host-trainux=/);
  for (const attribute of ['Path=/', 'HttpOnly', 'SameSite=Strict', 'Secure']) {
    assert.ok((client.lastSetCookie as string).includes(attribute), attribute);
  }
  assert.ok(!/Domain=/i.test(client.lastSetCookie as string));
  await app.close();
});

test('les pages HTML n’ont ni script ni style en ligne', async () => {
  const { app, client } = await web();
  for (const url of ['/', '/login']) {
    const html = (await client.get(url)).body;
    assert.ok(!/<script(?![^>]*\ssrc="\/static\/[a-z.]+\?v=[0-9a-f]{12}")/i.test(html), `${url} : script en ligne`);
    assert.ok(!/<style/i.test(html), url);
    assert.ok(!/\son[a-z]+=/i.test(html), url);
    assert.ok(!/style="/i.test(html), url);
  }
  await app.close();
});

// --- Connexion ---

test('connexion réussie : redirection, page d’accueil personnalisée', async () => {
  const { app, client } = await web();
  const res = await client.login('alice', USER_PASSWORD);
  assert.equal(res.statusCode, 303);
  assert.equal(res.headers.location, '/');
  assert.match((await client.get('/')).body, /aria-label="Connecté : alice"/);
  await app.close();
});

test('fixation de session : le jeton change à la connexion et l’ancien ne vaut plus rien', async () => {
  const { app, client, db } = await web();
  const _csrf = await client.csrf();
  const before = client.cookie as string;
  await client.post('/login', { username: 'alice', password: USER_PASSWORD, _csrf });
  const after = client.cookie as string;
  assert.notEqual(before, after);

  const old = new Client(app);
  old.cookie = before;
  assert.ok(!(await old.get('/')).body.includes('Connecté'));
  assert.equal(count(db, 'sessions'), 1, 'la session anonyme est supprimée');
  await app.close();
});

test('le jeton CSRF change aussi à la connexion', async () => {
  const { app, client } = await web();
  const before = await client.csrf();
  await client.post('/login', { username: 'alice', password: USER_PASSWORD, _csrf: before });
  const after = extractCsrf((await client.get('/')).body);
  assert.notEqual(before, after);
  await app.close();
});

test('échec de connexion : même réponse pour compte inconnu, mauvais mot de passe, format invalide', async () => {
  const { app, client } = await web();
  const bodies = new Set<string>();
  for (const [username, password] of [
    ['alice', 'mauvais mot de passe'],
    ['personne', 'mauvais mot de passe'],
    ['a', 'x'], // pseudo trop court
    ['<script>alert(1)</script>', 'x'],
    ["' OR 1=1 --", 'x'],
    ['alice', 'x'.repeat(500)], // mot de passe trop long
  ] as const) {
    const res = await client.login(username, password);
    assert.equal(res.statusCode, 401, username);
    assert.ok(res.body.includes('Identifiant ou mot de passe incorrect.'));
    assert.ok(!res.body.includes('<script>alert'), 'la saisie n’est jamais réaffichée');
    // On retire le jeton CSRF (propre à chaque page) avant de comparer.
    bodies.add(res.body.replace(/value="[A-Za-z0-9_-]+"/g, ''));
  }
  assert.equal(bodies.size, 1, 'réponses strictement identiques');
  await app.close();
});

test('blocage du compte après 5 échecs, vu depuis le site', async () => {
  const { app, client, db } = await web();
  for (let i = 0; i < 5; i++) await client.login('alice', 'faux');
  const res = await client.login('alice', USER_PASSWORD);
  assert.equal(res.statusCode, 401);
  assert.equal(count(db, 'users', 'locked_until IS NOT NULL'), 1);
  await app.close();
});

test('limitation de débit des connexions : 429 au-delà de la limite', async () => {
  const db = freshDb();
  await addUser(db, 'alice');
  const app = buildWebApp(config, db, { loginRate: { limit: 3, windowMs: 60_000 } });
  const client = new Client(app);
  const _csrf = await client.csrf();
  for (let i = 0; i < 3; i++) {
    assert.equal((await client.post('/login', { username: 'bob', password: 'x', _csrf })).statusCode, 401);
  }
  const blocked = await client.post('/login', { username: 'alice', password: USER_PASSWORD, _csrf });
  assert.equal(blocked.statusCode, 429);
  assert.ok(Number(blocked.headers['retry-after']) > 0);
  assert.ok(!(await client.get('/')).body.includes('Connecté'), 'pas connecté malgré le bon mot de passe');
  await app.close();
});

test('limitation de débit globale : 429 puis les autres adresses passent toujours', async () => {
  const db = freshDb();
  const app = buildWebApp(config, db, { globalRate: { limit: 5, windowMs: 60_000 } });
  const client = new Client(app);
  for (let i = 0; i < 5; i++) assert.equal((await client.get('/healthz')).statusCode, 200);
  const blocked = await client.get('/healthz');
  assert.equal(blocked.statusCode, 429);
  assert.match(blocked.headers['content-security-policy'] as string, /default-src 'none'/);
  const other = await new Client(app, { 'x-forwarded-for': '198.51.100.7' }).get('/healthz');
  assert.equal(other.statusCode, 200);
  await app.close();
});

// --- CSRF ---

test('CSRF : requête sans session, sans jeton ou avec un mauvais jeton refusée', async () => {
  const { app, client } = await web();
  // Sans session du tout.
  assert.equal((await client.post('/login', { username: 'alice', password: USER_PASSWORD })).statusCode, 403);

  const _csrf = await client.csrf();
  const cases: Array<Record<string, string>> = [
    { username: 'alice', password: USER_PASSWORD },
    { username: 'alice', password: USER_PASSWORD, _csrf: '' },
    { username: 'alice', password: USER_PASSWORD, _csrf: 'A'.repeat(43) },
    { username: 'alice', password: USER_PASSWORD, _csrf: _csrf.slice(0, -1) },
    { username: 'alice', password: USER_PASSWORD, _csrf: `${_csrf}x` },
  ];
  for (const form of cases) {
    assert.equal((await client.post('/login', form)).statusCode, 403, JSON.stringify(form));
  }
  assert.ok(!(await client.get('/')).body.includes('Connecté'));
  await app.close();
});

test('CSRF : le jeton d’une autre session est refusé', async () => {
  const { app, client } = await web();
  const attacker = new Client(app);
  const stolen = await attacker.csrf();
  await client.csrf();
  const res = await client.post('/login', { username: 'alice', password: USER_PASSWORD, _csrf: stolen });
  assert.equal(res.statusCode, 403);
  await app.close();
});

test('CSRF : requête venant d’un autre site refusée, même avec un jeton valide', async () => {
  const { app, client } = await web();
  const _csrf = await client.csrf();
  const form = { username: 'alice', password: USER_PASSWORD, _csrf };
  for (const headers of [
    { origin: 'https://evil.example' },
    { origin: 'null' },
    { origin: `${ORIGIN}.evil.example` },
    { 'sec-fetch-site': 'cross-site' },
    { 'sec-fetch-site': 'same-site' },
  ]) {
    assert.equal((await client.post('/login', form, headers)).statusCode, 403, JSON.stringify(headers));
  }
  const ok = await client.post('/login', form, { origin: ORIGIN, 'sec-fetch-site': 'same-origin' });
  assert.equal(ok.statusCode, 303);
  await app.close();
});

test('origine masquée (« Origin: null ») : acceptée seulement si le navigateur certifie same-origin', async () => {
  const { app, client } = await web();
  const _csrf = await client.csrf();
  const form = { username: 'alice', password: USER_PASSWORD, _csrf };
  // Sans certification du navigateur, ou avec une certification contraire : refus.
  assert.equal((await client.post('/login', form, { origin: 'null' })).statusCode, 403);
  for (const site of ['cross-site', 'same-site', 'none']) {
    const res = await client.post('/login', form, { origin: 'null', 'sec-fetch-site': site });
    assert.equal(res.statusCode, 403, site);
  }
  // Une origine externe reste refusée même si l'en-tête Sec-Fetch-Site dit same-origin.
  const mixed = await client.post('/login', form, {
    origin: 'https://evil.example',
    'sec-fetch-site': 'same-origin',
  });
  assert.equal(mixed.statusCode, 403);
  const ok = await client.post('/login', form, { origin: 'null', 'sec-fetch-site': 'same-origin' });
  assert.equal(ok.statusCode, 303);
  await app.close();
});

test('la politique de référent ne masque pas l’origine de nos propres formulaires', async () => {
  const { app, client } = await web();
  const policy = (await client.get('/login')).headers['referrer-policy'];
  assert.notEqual(policy, 'no-referrer');
  assert.equal(policy, 'same-origin');
  await app.close();
});

test('CSRF : la déconnexion exige aussi un jeton', async () => {
  const { app, client } = await web();
  await client.login('alice', USER_PASSWORD);
  assert.equal((await client.post('/logout', {})).statusCode, 403);
  assert.match((await client.get('/')).body, /Connecté/);
  await app.close();
});

// --- Déconnexion, invité, comptes ---

test('déconnexion : la session est détruite côté serveur', async () => {
  const { app, client, db } = await web();
  await client.login('alice', USER_PASSWORD);
  const cookie = client.cookie as string;
  const _csrf = extractCsrf((await client.get('/')).body);
  assert.equal((await client.post('/logout', { _csrf })).statusCode, 303);
  assert.equal(client.cookie, null, 'cookie effacé');
  assert.equal(count(db, 'sessions'), 0);

  const replay = new Client(app);
  replay.cookie = cookie;
  assert.ok(!(await replay.get('/')).body.includes('Connecté'), 'l’ancien cookie ne marche plus');
  await app.close();
});

test('mode invité : session sans compte', async () => {
  const { app, client, db } = await web();
  const _csrf = await client.csrf();
  assert.equal((await client.post('/guest', { _csrf })).statusCode, 303);
  assert.match((await client.get('/')).body, /Mode invité/);
  assert.equal(count(db, 'sessions', 'user_id IS NULL'), 1);
  await app.close();
});

test('compte désactivé ou supprimé : la session tombe à la requête suivante', async () => {
  const { app, client, db } = await web();
  await client.login('alice', USER_PASSWORD);
  db.prepare("UPDATE users SET disabled = 1 WHERE username = 'alice'").run();
  assert.ok(!(await client.get('/')).body.includes('Connecté'));
  assert.equal(count(db, 'sessions'), 0);
  await app.close();
});

test('cookie falsifié : ignoré, aucune erreur', async () => {
  const { app } = await web();
  for (const value of ['x', "' OR 1=1 --", 'A'.repeat(43), '../../x', 'a'.repeat(5000)]) {
    const res = await app.inject({ method: 'GET', url: '/', headers: { cookie: `trainux=${value}` } });
    // Pas de session : la racine renvoie vers la connexion.
    assert.deepEqual([res.statusCode, res.headers.location], [303, '/login']);
    const login = await app.inject({ method: 'GET', url: '/login', headers: { cookie: `trainux=${value}` } });
    assert.equal(login.statusCode, 200);
    assert.ok(!login.body.includes('Connecté'));
  }
  await app.close();
});

test('l’empreinte stockée en base ne sert pas de cookie', async () => {
  const { app, client, db } = await web();
  await client.login('alice', USER_PASSWORD);
  const token = (client.cookie as string).split('=')[1] as string;
  const row = db.prepare('SELECT id_hash FROM sessions').get() as { id_hash: string };
  assert.equal(row.id_hash, hashToken(token));
  const thief = new Client(app);
  thief.cookie = `trainux=${row.id_hash}`;
  assert.ok(!(await thief.get('/')).body.includes('Connecté'));
  await app.close();
});

test('le pseudo est échappé à l’affichage', async () => {
  const db = freshDb();
  // Pseudo impossible à créer par l'interface ; inséré de force pour vérifier l'échappement.
  await addUser(db, '<b>x</b>&"');
  const app = buildWebApp(config, db);
  const client = new Client(app);
  const session = (await import('../src/core/sessions.js')).createSession(db, 'web', 'user', 1);
  client.cookie = `trainux=${session.token}`;
  const html = (await client.get('/')).body;
  assert.ok(html.includes('&lt;b&gt;x&lt;/b&gt;&amp;&quot;'));
  assert.ok(!html.includes('<b>x</b>'));
  await app.close();
});

// --- Console admin ---

test('admin : console inaccessible sans connexion', async () => {
  const { app, client } = await admin();
  const res = await client.get('/');
  assert.equal(res.statusCode, 303);
  assert.equal(res.headers.location, '/login');
  await app.close();
});

test('admin : connexion puis accès à la console', async () => {
  const { app, client } = await admin();
  const res = await client.login('root1', ADMIN_PASSWORD);
  assert.equal(res.statusCode, 303);
  assert.match((await client.get('/')).body, /Console admin/);
  assert.match(client.lastSetCookie as string, /^trainux-admin=/);
  await app.close();
});

test('admin : pas de mode invité', async () => {
  const { app, client } = await admin();
  const page = await client.get('/login');
  assert.ok(!page.body.includes('invité'));
  const res = await client.post('/guest', { _csrf: extractCsrf(page.body) });
  assert.equal(res.statusCode, 403);
  await app.close();
});

test('admin : un compte utilisateur est refusé', async () => {
  const { app, client, db } = await admin();
  await addUser(db, 'alice');
  assert.equal((await client.login('alice', USER_PASSWORD)).statusCode, 401);
  await app.close();
});

test('admin : une session du site public ne donne aucun accès à la console', async () => {
  const db = freshDb();
  await addUser(db, 'alice');
  await addUser(db, 'root1', 'admin');
  const webApp = buildWebApp(config, db);
  const adminApp = buildAdminApp(config, db);

  const user = new Client(webApp);
  await user.login('alice', USER_PASSWORD);
  const token = (user.cookie as string).split('=')[1] as string;

  const intruder = new Client(adminApp, lan);
  intruder.cookie = `trainux-admin=${token}`;
  assert.equal((await intruder.get('/')).statusCode, 303);
  await webApp.close();
  await adminApp.close();
});

test('admin : connexion refusée hors réseau local, même avec le bon mot de passe', async () => {
  const { app } = await admin();
  const outside = new Client(app, { 'x-forwarded-for': '203.0.113.9' });
  assert.equal((await outside.get('/login')).statusCode, 403);
  const res = await outside.post('/login', { username: 'root1', password: ADMIN_PASSWORD, _csrf: 'x' });
  assert.equal(res.statusCode, 403);
  await app.close();
});

test('admin : origine contrôlée par rapport aux adresses configurées', async () => {
  const { app, client } = await admin();
  const _csrf = await client.csrf();
  const form = { username: 'root1', password: ADMIN_PASSWORD, _csrf };
  // L'origine du site public n'est pas acceptée par la console.
  assert.equal((await client.post('/login', form, { origin: ORIGIN })).statusCode, 403);
  assert.equal((await client.post('/login', form, { origin: ADMIN_ORIGIN })).statusCode, 303);
  await app.close();
});
