// Étape 3 : premier admin, comptes, changement de mot de passe, journal.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildAdminApp } from '../src/admin/app.js';
import { login } from '../src/core/auth.js';
import { audit } from '../src/core/audit.js';
import { now, type Db } from '../src/core/db.js';
import { checkPasswordPolicy } from '../src/core/password.js';
import { createSession, findSession } from '../src/core/sessions.js';
import {
  adminAction,
  bootstrapAdmin,
  changePassword,
  createUser,
  generatePassword,
  getUser,
  listUsers,
} from '../src/core/users.js';
import { buildWebApp } from '../src/web/app.js';
import {
  addUser,
  ADMIN_PASSWORD,
  Client,
  count,
  extractCsrf,
  freshDb,
  LAN_IP,
  testConfig,
  USER_PASSWORD,
} from './helpers.js';

const config = testConfig();
const lan = { 'x-forwarded-for': LAN_IP };
const system = { id: null, name: 'test', ip: null };
const NEW_ADMIN_PASSWORD = 'N0uveau-Mot-De-Passe!';

const tryLogin = (db: Db, username: string, password: string, scope: 'web' | 'admin' = 'web') =>
  login(db, { username, password, scope, ip: '203.0.113.5' });

/** Console avec un admin (id 1) déjà connecté. */
async function console_() {
  const db = freshDb();
  const adminId = await addUser(db, 'root1', 'admin');
  const app = buildAdminApp(config, db);
  const client = new Client(app, lan);
  await client.login('root1', ADMIN_PASSWORD);
  const csrf = extractCsrf((await client.get('/')).body);
  return { db, app, client, csrf, adminId };
}

function extractSecret(html: string): string {
  const match = /<code>([^<]+)<\/code>/.exec(html);
  if (!match) throw new Error('mot de passe provisoire introuvable');
  // Le gabarit échappe les caractères HTML : aucun ne figure dans l'alphabet utilisé.
  return match[1] as string;
}

// --- Mot de passe généré ---

test('mot de passe provisoire : 20 caractères, conforme aux règles admin, jamais deux fois le même', () => {
  const seen = new Set<string>();
  for (let i = 0; i < 200; i++) {
    const password = generatePassword();
    assert.equal(password.length, 20);
    assert.deepEqual(checkPasswordPolicy(password, 'admin'), []);
    assert.match(password, /^[A-Za-z0-9\-_!@#%+=]+$/);
    seen.add(password);
  }
  assert.equal(seen.size, 200);
});

// --- Premier admin ---

test('premier admin : variables absentes, identifiant invalide, mot de passe faible', async () => {
  const db = freshDb();
  assert.equal(await bootstrapAdmin(db, {}), 'missing');
  assert.equal(await bootstrapAdmin(db, { TRAINUX_ADMIN_USER: 'root1' }), 'missing');
  assert.equal(
    await bootstrapAdmin(db, { TRAINUX_ADMIN_USER: 'a b', TRAINUX_ADMIN_PASSWORD: ADMIN_PASSWORD }),
    'invalid_username',
  );
  assert.equal(
    await bootstrapAdmin(db, { TRAINUX_ADMIN_USER: 'root1', TRAINUX_ADMIN_PASSWORD: 'admin' }),
    'weak_password',
  );
  assert.equal(count(db, 'users'), 0);
});

test('premier admin : créé une seule fois, mot de passe à changer, absent du journal', async () => {
  const db = freshDb();
  const env = { TRAINUX_ADMIN_USER: 'root1', TRAINUX_ADMIN_PASSWORD: ADMIN_PASSWORD };
  assert.equal(await bootstrapAdmin(db, env), 'created');
  assert.equal(await bootstrapAdmin(db, env), 'exists');
  assert.equal(
    await bootstrapAdmin(db, { TRAINUX_ADMIN_USER: 'intrus', TRAINUX_ADMIN_PASSWORD: ADMIN_PASSWORD }),
    'exists',
    'un second admin ne peut pas être ajouté par ce moyen',
  );
  assert.equal(count(db, 'users'), 1);
  const user = await tryLogin(db, 'root1', ADMIN_PASSWORD, 'admin');
  assert.equal(user?.mustChangePassword, true);
  assert.equal(count(db, 'audit_log', "action = 'admin_bootstrap'"), 1);
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM audit_log').all()).includes(ADMIN_PASSWORD));
});

// --- Comptes (fonctions) ---

test('création : mot de passe provisoire utilisable, à changer ; doublon et format refusés', async () => {
  const db = freshDb();
  const created = await createUser(db, system, 'Bob', 'user');
  assert.ok(created.ok);
  const user = await tryLogin(db, 'bob', created.password);
  assert.equal(user?.mustChangePassword, true);
  assert.deepEqual(await createUser(db, system, 'BOB', 'user'), { ok: false, error: 'exists' });
  for (const bad of ['ab', 'a b', '<b>', "x'--", 'x'.repeat(33)]) {
    assert.deepEqual(await createUser(db, system, bad, 'user'), { ok: false, error: 'invalid_username' });
  }
  assert.equal(count(db, 'users'), 1);
});

test('réinitialisation : ancien mot de passe invalide, sessions fermées, compte débloqué', async () => {
  const db = freshDb();
  const id = await addUser(db, 'alice');
  const { token } = createSession(db, 'web', 'user', id);
  db.prepare('UPDATE users SET locked_until = ?, failed_logins = 3 WHERE id = ?').run(now() + 600, id);

  const result = await adminAction(db, system, id, 'reset_password');
  assert.ok(result.ok && result.password);
  assert.equal(findSession(db, 'web', token), null);
  assert.equal(await tryLogin(db, 'alice', USER_PASSWORD), null);
  const user = await tryLogin(db, 'alice', result.password as string);
  assert.equal(user?.mustChangePassword, true);
});

test('désactivation : sessions fermées et connexion refusée ; réactivation', async () => {
  const db = freshDb();
  const id = await addUser(db, 'alice');
  const { token } = createSession(db, 'web', 'user', id);
  await adminAction(db, system, id, 'disable');
  assert.equal(findSession(db, 'web', token), null);
  assert.equal(await tryLogin(db, 'alice', USER_PASSWORD), null);
  await adminAction(db, system, id, 'enable');
  assert.notEqual(await tryLogin(db, 'alice', USER_PASSWORD), null);
});

test('déblocage et suppression', async () => {
  const db = freshDb();
  const id = await addUser(db, 'alice');
  db.prepare('UPDATE users SET locked_until = ? WHERE id = ?').run(now() + 600, id);
  assert.equal(getUser(db, id)?.locked, true);
  await adminAction(db, system, id, 'unlock');
  assert.equal(getUser(db, id)?.locked, false);

  db.prepare('INSERT INTO user_stats (user_id, points) VALUES (?, 10)').run(id);
  createSession(db, 'web', 'user', id);
  await adminAction(db, system, id, 'delete');
  assert.equal(count(db, 'users'), 0);
  assert.equal(count(db, 'user_stats'), 0);
  assert.equal(count(db, 'sessions'), 0);
  assert.deepEqual(await adminAction(db, system, id, 'delete'), { ok: false, error: 'not_found' });
});

test('un admin ne peut ni se désactiver, ni se supprimer, ni se réinitialiser lui-même', async () => {
  const db = freshDb();
  const id = await addUser(db, 'root1', 'admin');
  const self = { id, name: 'root1', ip: null };
  for (const action of ['disable', 'delete', 'reset_password', 'enable'] as const) {
    assert.deepEqual(await adminAction(db, self, id, action), { ok: false, error: 'self' });
  }
  assert.equal(listUsers(db).filter((u) => u.role === 'admin' && !u.disabled).length, 1);
});

test('changement de mot de passe : contrôles, puis sessions fermées', async () => {
  const db = freshDb();
  const id = await addUser(db, 'alice');
  db.prepare('UPDATE users SET must_change_password = 1 WHERE id = ?').run(id);
  createSession(db, 'web', 'user', id);
  const change = (current: string, next: string) => changePassword(db, 'web', id, '203.0.113.5', current, next);

  assert.deepEqual(await change('faux', 'un nouveau mot de passe'), { ok: false, error: 'wrong_current' });
  assert.deepEqual(await change(USER_PASSWORD, USER_PASSWORD), { ok: false, error: 'same' });
  assert.deepEqual(await change(USER_PASSWORD, 'court'), { ok: false, error: 'policy', issues: ['too_short'] });
  assert.equal(count(db, 'sessions'), 1, 'rien ne change tant que le changement échoue');

  assert.deepEqual(await change(USER_PASSWORD, 'un nouveau mot de passe'), { ok: true });
  assert.equal(count(db, 'sessions'), 0);
  assert.equal(await tryLogin(db, 'alice', USER_PASSWORD), null);
  assert.equal((await tryLogin(db, 'alice', 'un nouveau mot de passe'))?.mustChangePassword, false);
  const dump = JSON.stringify(db.prepare('SELECT * FROM audit_log').all());
  assert.ok(!dump.includes('un nouveau mot de passe'));
});

test('changement de mot de passe admin : règles admin appliquées', async () => {
  const db = freshDb();
  const id = await addUser(db, 'root1', 'admin');
  const result = await changePassword(db, 'admin', id, '', ADMIN_PASSWORD, 'seize caracteres ok');
  assert.ok(!result.ok && result.error === 'policy');
});

// --- Contrôle d'accès de la console ---

test('console : toutes les pages renvoient à la connexion sans compte', async () => {
  const db = freshDb();
  await addUser(db, 'root1', 'admin');
  const app = buildAdminApp(config, db);
  const client = new Client(app, lan);
  for (const url of ['/', '/users', '/users/1', '/logs', '/password', '/nimporte']) {
    const res = await client.get(url);
    assert.equal(res.statusCode, 303, url);
    assert.equal(res.headers.location, '/login', url);
  }
  await app.close();
});

test('console : un visiteur avec un jeton CSRF valide ne peut rien modifier', async () => {
  const db = freshDb();
  const adminId = await addUser(db, 'root1', 'admin');
  const app = buildAdminApp(config, db);
  const client = new Client(app, lan);
  const _csrf = await client.csrf(); // session anonyme + jeton valide
  const attempts: Array<[string, Record<string, string>]> = [
    ['/users', { username: 'intrus', role: 'admin', _csrf }],
    [`/users/${adminId}`, { action: 'delete', confirm: 'root1', _csrf }],
    [`/users/${adminId}`, { action: 'reset_password', _csrf }],
    ['/password', { current: 'x', next: NEW_ADMIN_PASSWORD, confirm: NEW_ADMIN_PASSWORD, _csrf }],
  ];
  for (const [url, form] of attempts) {
    assert.equal((await client.post(url, form)).statusCode, 403, url);
  }
  assert.equal(count(db, 'users'), 1);
  await app.close();
});

test('console : la session d’un compte utilisateur ne passe pas, même forgée en base', async () => {
  const db = freshDb();
  await addUser(db, 'root1', 'admin');
  const aliceId = await addUser(db, 'alice');
  // Cas limite : une ligne de session admin pointant vers un compte non admin.
  const { token } = createSession(db, 'admin', 'admin', aliceId);
  const app = buildAdminApp(config, db);
  const client = new Client(app, lan);
  client.cookie = `trainux-admin=${token}`;
  assert.equal((await client.get('/users')).statusCode, 303);
  assert.equal(count(db, 'sessions'), 0, 'la session est détruite');
  await app.close();
});

// --- Mot de passe provisoire (parcours complet) ---

test('premier admin : tout est bloqué tant que le mot de passe provisoire n’est pas changé', async () => {
  const db = freshDb();
  await bootstrapAdmin(db, { TRAINUX_ADMIN_USER: 'root1', TRAINUX_ADMIN_PASSWORD: ADMIN_PASSWORD });
  const app = buildAdminApp(config, db);
  const client = new Client(app, lan);
  assert.equal((await client.login('root1', ADMIN_PASSWORD)).statusCode, 303);

  for (const url of ['/', '/users', '/logs']) {
    const res = await client.get(url);
    assert.equal(res.statusCode, 303, url);
    assert.equal(res.headers.location, '/password', url);
  }
  const page = await client.get('/password');
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /provisoire/);
  const _csrf = extractCsrf(page.body);
  assert.equal((await client.post('/users', { username: 'bob', role: 'user', _csrf })).statusCode, 403);
  assert.equal(count(db, 'users'), 1);

  const form = (current: string, next: string, confirm = next) => ({ current, next, confirm, _csrf });
  assert.equal((await client.post('/password', form('faux', NEW_ADMIN_PASSWORD))).statusCode, 401);
  assert.equal((await client.post('/password', form(ADMIN_PASSWORD, 'trop-faible'))).statusCode, 400);
  assert.equal((await client.post('/password', form(ADMIN_PASSWORD, NEW_ADMIN_PASSWORD, 'autre'))).statusCode, 400);
  assert.equal((await client.post('/password', form(ADMIN_PASSWORD, ADMIN_PASSWORD))).statusCode, 400);
  assert.equal((await client.get('/users')).statusCode, 303, 'toujours bloqué');

  const before = client.cookie;
  const ok = await client.post('/password', form(ADMIN_PASSWORD, NEW_ADMIN_PASSWORD));
  assert.equal(ok.statusCode, 303);
  assert.equal(ok.headers.location, '/');
  assert.notEqual(client.cookie, before, 'nouveau jeton de session');
  assert.equal((await client.get('/users')).statusCode, 200);
  await app.close();
});

test('la saisie d’un mot de passe n’est jamais réaffichée dans la page', async () => {
  const { app, client, csrf } = await console_();
  const res = await client.post('/password', {
    current: 'Secret-Actuel-<b>1',
    next: 'Secret-Nouveau-<b>2',
    confirm: 'Secret-Nouveau-<b>2',
    _csrf: csrf,
  });
  assert.equal(res.statusCode, 401);
  assert.ok(!res.body.includes('Secret-'));
  await app.close();
});

test('changement de mot de passe : les autres sessions du compte sont fermées', async () => {
  const { app, client, csrf } = await console_();
  const other = new Client(app, lan);
  await other.login('root1', ADMIN_PASSWORD);
  assert.equal((await other.get('/users')).statusCode, 200);

  const res = await client.post('/password', {
    current: ADMIN_PASSWORD,
    next: NEW_ADMIN_PASSWORD,
    confirm: NEW_ADMIN_PASSWORD,
    _csrf: csrf,
  });
  assert.equal(res.statusCode, 303);
  assert.equal((await other.get('/users')).statusCode, 303, 'l’autre session est fermée');
  assert.equal((await client.get('/users')).statusCode, 200, 'celle-ci continue');
  await app.close();
});

test('changement de mot de passe : tentatives limitées', async () => {
  const db = freshDb();
  await addUser(db, 'root1', 'admin');
  const app = buildAdminApp(config, db, { loginRate: { limit: 3, windowMs: 60_000 } });
  const client = new Client(app, lan);
  await client.login('root1', ADMIN_PASSWORD); // 1 tentative
  const _csrf = extractCsrf((await client.get('/')).body);
  const form = { current: 'faux', next: NEW_ADMIN_PASSWORD, confirm: NEW_ADMIN_PASSWORD, _csrf };
  assert.equal((await client.post('/password', form)).statusCode, 401);
  assert.equal((await client.post('/password', form)).statusCode, 401);
  const blocked = await client.post('/password', { ...form, current: ADMIN_PASSWORD });
  assert.equal(blocked.statusCode, 429);
  await app.close();
});

// --- Gestion des comptes par la console ---

test('console : création d’un compte, puis première connexion sur le site', async () => {
  const { app, client, csrf, db } = await console_();
  const created = await client.post('/users', { username: 'bob', role: 'user', _csrf: csrf });
  assert.equal(created.statusCode, 200);
  const temp = extractSecret(created.body);
  assert.equal(temp.length, 20);

  const list = await client.get('/users');
  assert.match(list.body, />bob<\/a>/);
  assert.match(list.body, /mot de passe provisoire/);
  assert.ok(!list.body.includes(temp), 'le mot de passe n’est affiché qu’une fois');
  assert.ok(!(await client.get('/logs')).body.includes(temp));
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM audit_log').all()).includes(temp));

  // Sur le site public : connexion, changement forcé, puis accès normal.
  const webApp = buildWebApp(config, db);
  const bob = new Client(webApp);
  assert.equal((await bob.login('bob', temp)).statusCode, 303);
  const home = await bob.get('/');
  assert.equal(home.headers.location, '/password');
  const _csrf = extractCsrf((await bob.get('/password')).body);
  const next = 'le mot de passe de bob';
  assert.equal((await bob.post('/password', { current: temp, next, confirm: next, _csrf })).statusCode, 303);
  assert.match((await bob.get('/')).body, /Connecté : <strong>bob<\/strong>/);
  await app.close();
  await webApp.close();
});

test('console : création refusée (doublon, format, rôle inconnu)', async () => {
  const { app, client, csrf, db } = await console_();
  for (const form of [
    { username: 'ROOT1', role: 'user' },
    { username: 'a', role: 'user' },
    { username: '<script>alert(1)</script>', role: 'user' },
    { username: 'bob', role: 'root' },
    { username: 'bob' },
  ] as Array<Record<string, string>>) {
    const res = await client.post('/users', { ...form, _csrf: csrf });
    assert.equal(res.statusCode, 400, JSON.stringify(form));
    assert.ok(!res.body.includes('<script>alert'));
  }
  assert.equal(count(db, 'users'), 1);
  await app.close();
});

test('console : désactiver un compte ferme sa session sur le site', async () => {
  const { app, client, csrf, db } = await console_();
  const aliceId = await addUser(db, 'alice');
  const webApp = buildWebApp(config, db);
  const alice = new Client(webApp);
  await alice.login('alice', USER_PASSWORD);
  assert.match((await alice.get('/')).body, /Connecté/);

  const res = await client.post(`/users/${aliceId}`, { action: 'disable', _csrf: csrf });
  assert.equal(res.statusCode, 303);
  assert.ok(!(await alice.get('/')).body.includes('Connecté'));
  assert.match((await client.get(`/users/${aliceId}`)).body, /désactivé/);
  assert.equal(count(db, 'audit_log', "action = 'user_disabled' AND actor_name = 'root1'"), 1);
  await app.close();
  await webApp.close();
});

test('console : suppression seulement après avoir retapé l’identifiant', async () => {
  const { app, client, csrf, db } = await console_();
  const aliceId = await addUser(db, 'alice');
  const url = `/users/${aliceId}`;
  assert.equal((await client.post(url, { action: 'delete', _csrf: csrf })).statusCode, 400);
  assert.equal((await client.post(url, { action: 'delete', confirm: 'alic', _csrf: csrf })).statusCode, 400);
  assert.equal(count(db, 'users'), 2);
  const res = await client.post(url, { action: 'delete', confirm: 'alice', _csrf: csrf });
  assert.equal(res.statusCode, 303);
  assert.equal(res.headers.location, '/users');
  assert.equal(count(db, 'users'), 1);
  assert.equal((await client.get(url)).statusCode, 404);
  await app.close();
});

test('console : action sur son propre compte refusée', async () => {
  const { app, client, csrf, db, adminId } = await console_();
  for (const form of [
    { action: 'disable' },
    { action: 'reset_password' },
    { action: 'delete', confirm: 'root1' },
  ] as Array<Record<string, string>>) {
    const res = await client.post(`/users/${adminId}`, { ...form, _csrf: csrf });
    assert.equal(res.statusCode, 400, form['action']);
  }
  assert.equal(getUser(db, adminId)?.disabled, false);
  assert.equal((await client.get('/users')).statusCode, 200, 'toujours connecté');
  await app.close();
});

test('console : identifiants et actions invalides refusés sans erreur interne', async () => {
  const { app, client, csrf, db } = await console_();
  for (const id of ['abc', '0', '-1', '1%20OR%201=1', '1;DROP', '9999999999']) {
    assert.equal((await client.get(`/users/${id}`)).statusCode, 400, id);
    assert.equal((await client.post(`/users/${id}`, { action: 'disable', _csrf: csrf })).statusCode, 400, id);
  }
  assert.equal((await client.get('/users/4242')).statusCode, 404);
  assert.equal((await client.post('/users/4242', { action: 'disable', _csrf: csrf })).statusCode, 404);
  assert.equal((await client.post('/users/1', { action: 'promote', _csrf: csrf })).statusCode, 400);
  assert.equal(count(db, 'users'), 1);
  await app.close();
});

test('console : réinitialisation, le nouveau mot de passe s’affiche une fois', async () => {
  const { app, client, csrf, db } = await console_();
  const aliceId = await addUser(db, 'alice');
  const res = await client.post(`/users/${aliceId}`, { action: 'reset_password', _csrf: csrf });
  assert.equal(res.statusCode, 200);
  const temp = extractSecret(res.body);
  assert.equal(await tryLogin(db, 'alice', USER_PASSWORD), null);
  assert.equal((await tryLogin(db, 'alice', temp))?.mustChangePassword, true);
  await app.close();
});

// --- Journal ---

test('journal : entrées affichées, contenu échappé', async () => {
  const { app, client, db } = await console_();
  audit(db, { scope: 'web', action: 'login_failed', actorName: '<script>alert(1)</script>', ip: '<img src=x>', detail: '"><b>x' });
  const html = (await client.get('/logs')).body;
  assert.match(html, /login_ok/);
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(!html.includes('<script>alert'));
  assert.ok(!html.includes('<img src=x>'));
  assert.ok(!html.includes('"><b>x'));
  await app.close();
});

test('journal : filtre par action et pagination', async () => {
  const { app, client, db } = await console_();
  for (let i = 0; i < 120; i++) audit(db, { scope: 'web', action: 'login_failed', actorName: `u${i}` });

  const first = (await client.get('/logs')).body;
  assert.match(first, /Plus ancien/);
  assert.ok(!first.includes('Plus récent'));
  assert.ok(first.includes('>u119<') && !first.includes('>u69<'), '50 entrées par page, les plus récentes d’abord');
  const third = (await client.get('/logs?page=3')).body;
  assert.ok(third.includes('>u19<') && third.includes('Plus récent'));
  assert.ok(!third.includes('Plus ancien'));

  const filtered = (await client.get('/logs?action=login_ok')).body;
  assert.ok(filtered.includes('root1') && !filtered.includes('>u119<'));
  assert.equal((await client.get('/logs?action=')).statusCode, 200, 'filtre vide = toutes');
  await app.close();
});

test('journal : paramètres invalides refusés', async () => {
  const { app, client } = await console_();
  for (const query of ['page=0', 'page=abc', 'page=-1', 'page=1e3', "action=x'%20OR%201=1", 'action=LOGIN', 'page=9999999']) {
    assert.equal((await client.get(`/logs?${query}`)).statusCode, 400, query);
  }
  assert.equal((await client.get('/logs?page=5000')).statusCode, 200, 'page vide mais valide');
  await app.close();
});
