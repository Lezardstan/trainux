// Tests unitaires : mots de passe, limiteur de débit, sessions, connexion, formulaire.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LOCK_SECONDS, login, MAX_FAILED_LOGINS } from '../src/core/auth.js';
import { now } from '../src/core/db.js';
import { parseForm } from '../src/core/http.js';
import { checkPasswordPolicy, hashPassword, verifyPassword } from '../src/core/password.js';
import { RateLimiter } from '../src/core/ratelimit.js';
import { readCookie } from '../src/core/security.js';
import {
  createSession,
  destroyUserSessions,
  findSession,
  hashToken,
  LIFETIMES,
  purgeExpiredSessions,
  saveSessionData,
} from '../src/core/sessions.js';
import { addUser, ADMIN_PASSWORD, count, freshDb, USER_PASSWORD } from './helpers.js';

// --- Mots de passe ---

test('mot de passe : hachage argon2id, vérification', async () => {
  const hash = await hashPassword('un mot de passe');
  assert.match(hash, /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
  assert.ok(!hash.includes('un mot de passe'));
  assert.equal(await verifyPassword(hash, 'un mot de passe'), true);
  assert.equal(await verifyPassword(hash, 'un mot de passf'), false);
  assert.notEqual(hash, await hashPassword('un mot de passe'), 'sel différent à chaque fois');
});

test('mot de passe : un hachage corrompu donne faux, sans erreur', async () => {
  assert.equal(await verifyPassword('pas-un-hachage', 'x'), false);
  assert.equal(await verifyPassword('', 'x'), false);
});

test('règles utilisateur : 12 caractères minimum', () => {
  assert.deepEqual(checkPasswordPolicy('a'.repeat(11), 'user'), ['too_short']);
  assert.deepEqual(checkPasswordPolicy('a'.repeat(12), 'user'), []);
  assert.deepEqual(checkPasswordPolicy('a'.repeat(129), 'user'), ['too_long']);
});

test('règles admin : 16 caractères et 4 familles de caractères', () => {
  assert.deepEqual(checkPasswordPolicy(ADMIN_PASSWORD, 'admin'), []);
  assert.deepEqual(checkPasswordPolicy('Adm1n-court!', 'admin'), ['too_short']);
  assert.deepEqual(checkPasswordPolicy('a'.repeat(16), 'admin'), [
    'needs_uppercase',
    'needs_digit',
    'needs_special',
  ]);
  assert.deepEqual(checkPasswordPolicy('ABCDEFGH12345678!', 'admin'), ['needs_lowercase']);
});

// --- Limiteur de débit ---

test('limiteur : bloque au-delà de la limite puis rouvre après la fenêtre', () => {
  const limiter = new RateLimiter(3, 1000);
  for (let i = 0; i < 3; i++) assert.equal(limiter.hit('ip', 0).allowed, true);
  const blocked = limiter.hit('ip', 500);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfter, 1);
  assert.equal(limiter.hit('autre', 500).allowed, true, 'les clés sont indépendantes');
  assert.equal(limiter.hit('ip', 1000).allowed, true);
});

test('limiteur : mémoire bornée', () => {
  const limiter = new RateLimiter(1, 1000, 100);
  for (let i = 0; i < 1000; i++) limiter.hit(`ip-${i}`, 0);
  assert.ok(limiter.size <= 100);
});

// --- Formulaire et cookie ---

test('formulaire : champs simples et répétés', () => {
  const form = parseForm('a=1&b=x%20y&c=1&c=2&c=3');
  assert.equal(form['a'], '1');
  assert.equal(form['b'], 'x y');
  assert.deepEqual(form['c'], ['1', '2', '3']);
});

test('formulaire : noms dangereux et excès de champs refusés', () => {
  assert.throws(() => parseForm('__proto__=1'));
  assert.throws(() => parseForm('constructor=1'));
  assert.throws(() => parseForm('=1'));
  assert.throws(() => parseForm(Array.from({ length: 201 }, (_, i) => `f${i}=1`).join('&')));
  assert.equal(Object.getPrototypeOf(parseForm('a=1')), null);
});

test('cookie : lecture par nom exact', () => {
  assert.equal(readCookie('a=1; trainux=abc; b=2', 'trainux'), 'abc');
  assert.equal(readCookie('xtrainux=abc', 'trainux'), null);
  assert.equal(readCookie('trainux-admin=abc', 'trainux'), null);
  assert.equal(readCookie(undefined, 'trainux'), null);
  assert.equal(readCookie('x'.repeat(5000), 'trainux'), null);
});

// --- Sessions ---

test('session : la base ne contient que l’empreinte du jeton', () => {
  const db = freshDb();
  const { token, session } = createSession(db, 'web', 'anonymous', null);
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(session.idHash, hashToken(token));
  const dump = JSON.stringify(db.prepare('SELECT * FROM sessions').all());
  assert.ok(!dump.includes(token));
  assert.equal(findSession(db, 'web', token)?.idHash, session.idHash);
});

test('session : jetons uniques, jeton CSRF distinct du jeton de session', () => {
  const db = freshDb();
  const a = createSession(db, 'web', 'anonymous', null);
  const b = createSession(db, 'web', 'anonymous', null);
  assert.notEqual(a.token, b.token);
  assert.notEqual(a.session.data.csrf, b.session.data.csrf);
  assert.notEqual(a.token, a.session.data.csrf);
});

test('session : jeton mal formé ou inconnu refusé', () => {
  const db = freshDb();
  createSession(db, 'web', 'anonymous', null);
  for (const bad of ['', 'abc', "' OR 1=1 --", 'x'.repeat(43), 'a'.repeat(44), '../../etc/passwd']) {
    assert.equal(findSession(db, 'web', bad), null, bad);
  }
});

test('session : une session du site ne vaut pas pour la console admin', async () => {
  const db = freshDb();
  const id = await addUser(db, 'alice');
  const { token } = createSession(db, 'web', 'user', id);
  assert.equal(findSession(db, 'admin', token), null);
  assert.notEqual(findSession(db, 'web', token), null);
});

test('session : types incohérents refusés à la création', async () => {
  const db = freshDb();
  const id = await addUser(db, 'alice');
  assert.throws(() => createSession(db, 'web', 'user', null));
  assert.throws(() => createSession(db, 'web', 'guest', id));
  assert.throws(() => createSession(db, 'web', 'admin', id));
  assert.throws(() => createSession(db, 'admin', 'user', id));
  assert.throws(() => createSession(db, 'admin', 'guest', null), /service/);
  createSession(db, 'admin', 'anonymous', null); // page de connexion de la console
});

test('session : expiration absolue et par inactivité', async () => {
  const db = freshDb();
  const id = await addUser(db, 'root1', 'admin');
  const start = now();

  const idle = createSession(db, 'admin', 'admin', id);
  assert.notEqual(findSession(db, 'admin', idle.token, start + LIFETIMES.admin.idle - 1), null);
  // Le passage ci-dessus a rafraîchi last_seen_at : l'inactivité repart de là.
  assert.equal(
    findSession(db, 'admin', idle.token, start + 2 * LIFETIMES.admin.idle),
    null,
    'inactive trop longtemps',
  );
  assert.equal(count(db, 'sessions'), 0, 'la session expirée est supprimée');

  const absolute = createSession(db, 'admin', 'admin', id);
  let at = start;
  while (at + 600 < start + LIFETIMES.admin.absolute) {
    at += 600; // activité toutes les 10 minutes
    assert.notEqual(findSession(db, 'admin', absolute.token, at), null);
  }
  assert.equal(findSession(db, 'admin', absolute.token, start + LIFETIMES.admin.absolute), null);
});

test('session : données enregistrées, invité reconnu', () => {
  const db = freshDb();
  const { token, session } = createSession(db, 'web', 'guest', null);
  session.data['score'] = 42;
  saveSessionData(db, session);
  const found = findSession(db, 'web', token);
  assert.equal(found?.kind, 'guest');
  assert.equal(found?.data['score'], 42);
});

test('session : purge et fermeture de toutes les sessions d’un compte', async () => {
  const db = freshDb();
  const id = await addUser(db, 'alice');
  createSession(db, 'web', 'user', id);
  createSession(db, 'web', 'user', id);
  createSession(db, 'web', 'anonymous', null);
  assert.equal(purgeExpiredSessions(db, now() + LIFETIMES.anonymous.absolute + 1), 1);
  assert.equal(destroyUserSessions(db, id), 2);
  assert.equal(count(db, 'sessions'), 0);
});

// --- Connexion ---

const attempt = (db: ReturnType<typeof freshDb>, username: string, password: string, scope: 'web' | 'admin' = 'web') =>
  login(db, { username, password, scope, ip: '203.0.113.5' });

test('connexion : réussite, pseudo insensible à la casse', async () => {
  const db = freshDb();
  await addUser(db, 'Alice');
  const user = await attempt(db, 'alice', USER_PASSWORD);
  assert.equal(user?.username, 'Alice');
  assert.equal(user?.role, 'user');
  assert.equal(count(db, 'audit_log', "action = 'login_ok'"), 1);
});

test('connexion : mauvais mot de passe et compte inconnu donnent le même résultat', async () => {
  const db = freshDb();
  await addUser(db, 'alice');
  assert.equal(await attempt(db, 'alice', 'mauvais'), null);
  assert.equal(await attempt(db, 'personne', 'mauvais'), null);
  assert.equal(count(db, 'audit_log', "action = 'login_failed'"), 2);
});

test('connexion : le journal ne contient jamais le mot de passe saisi', async () => {
  const db = freshDb();
  await addUser(db, 'alice');
  await attempt(db, 'alice', 'S3cret-tape-par-erreur');
  await attempt(db, 'alice', USER_PASSWORD);
  const dump = JSON.stringify(db.prepare('SELECT * FROM audit_log').all());
  assert.ok(!dump.includes('S3cret-tape-par-erreur'));
  assert.ok(!dump.includes(USER_PASSWORD));
});

test('connexion : blocage après 5 échecs, même avec le bon mot de passe ensuite', async () => {
  const db = freshDb();
  const id = await addUser(db, 'alice');
  for (let i = 0; i < MAX_FAILED_LOGINS; i++) assert.equal(await attempt(db, 'alice', 'faux'), null);
  assert.equal(count(db, 'audit_log', "action = 'account_locked'"), 1);
  assert.equal(await attempt(db, 'alice', USER_PASSWORD), null, 'bloqué');

  // Fin du blocage : on avance l'échéance dans le passé.
  db.prepare('UPDATE users SET locked_until = ? WHERE id = ?').run(now() - 1, id);
  assert.notEqual(await attempt(db, 'alice', USER_PASSWORD), null);
  const row = db.prepare('SELECT failed_logins, locked_until FROM users WHERE id = ?').get(id);
  assert.deepEqual(row, { failed_logins: 0, locked_until: null });
});

test('connexion : la durée de blocage est de 15 minutes', async () => {
  const db = freshDb();
  const id = await addUser(db, 'alice');
  for (let i = 0; i < MAX_FAILED_LOGINS; i++) await attempt(db, 'alice', 'faux');
  const row = db.prepare('SELECT locked_until FROM users WHERE id = ?').get(id) as {
    locked_until: number;
  };
  assert.ok(Math.abs(row.locked_until - (now() + LOCK_SECONDS)) <= 2);
});

test('connexion : une réussite remet le compteur d’échecs à zéro', async () => {
  const db = freshDb();
  const id = await addUser(db, 'alice');
  for (let i = 0; i < MAX_FAILED_LOGINS - 1; i++) await attempt(db, 'alice', 'faux');
  assert.notEqual(await attempt(db, 'alice', USER_PASSWORD), null);
  for (let i = 0; i < MAX_FAILED_LOGINS - 1; i++) await attempt(db, 'alice', 'faux');
  assert.notEqual(await attempt(db, 'alice', USER_PASSWORD), null, 'toujours pas bloqué');
  assert.equal(count(db, 'users', `id = ${id} AND locked_until IS NULL`), 1);
});

test('connexion : compte désactivé refusé', async () => {
  const db = freshDb();
  const id = await addUser(db, 'alice');
  db.prepare('UPDATE users SET disabled = 1 WHERE id = ?').run(id);
  assert.equal(await attempt(db, 'alice', USER_PASSWORD), null);
});

test('connexion : un admin ne se connecte pas sur le site public, ni un utilisateur sur la console', async () => {
  const db = freshDb();
  await addUser(db, 'root1', 'admin');
  await addUser(db, 'alice');
  assert.equal(await attempt(db, 'root1', ADMIN_PASSWORD, 'web'), null);
  assert.equal(await attempt(db, 'alice', USER_PASSWORD, 'admin'), null);
  assert.notEqual(await attempt(db, 'root1', ADMIN_PASSWORD, 'admin'), null);
});

test('connexion : une tentative d’injection SQL est traitée comme un pseudo ordinaire', async () => {
  const db = freshDb();
  await addUser(db, 'alice');
  for (const evil of ["' OR '1'='1", "alice'--", 'alice"; DROP TABLE users; --', "admin' UNION SELECT 1--"]) {
    assert.equal(await attempt(db, evil, "' OR '1'='1"), null);
  }
  assert.equal(count(db, 'users'), 1, 'la table est intacte');
});

test('journal : les sauts de ligne sont neutralisés', async () => {
  const db = freshDb();
  await attempt(db, 'x\nlogin_ok root', 'faux');
  const row = db.prepare('SELECT actor_name FROM audit_log').get() as { actor_name: string };
  assert.ok(!row.actor_name.includes('\n'));
});
