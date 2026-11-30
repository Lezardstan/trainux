import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildAdminApp } from '../src/admin/app.js';
import { loadConfig } from '../src/core/config.js';
import { openDb } from '../src/core/db.js';
import { defaultMigrationsDir, migrate, readMigrations } from '../src/core/migrate.js';
import { buildWebApp } from '../src/web/app.js';

const config = loadConfig({
  TRAINUX_ENV: 'test',
  TRAINUX_DB_PATH: ':memory:',
  TRAINUX_PUBLIC_ORIGIN: 'http://localhost:3000',
  // Plage resserrée : ces tests portent sur le filtrage par plage, pas sur sa valeur par défaut.
  TRAINUX_ADMIN_ALLOWED_CIDRS: '192.168.1.0/24',
});

function db() {
  const handle = openDb(':memory:');
  migrate(handle, readMigrations(defaultMigrationsDir()));
  return handle;
}

test('site public : /healthz répond ok', async () => {
  const app = buildWebApp(config, db());
  const res = await app.inject({ method: 'GET', url: '/healthz' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { status: 'ok' });
  await app.close();
});

test('site public : page inconnue = 404 sans détail', async () => {
  const app = buildWebApp(config, db());
  const res = await app.inject({ method: 'GET', url: '/nimporte' });
  assert.equal(res.statusCode, 404);
  assert.deepEqual(res.json(), { error: 'Page introuvable' });
  await app.close();
});

test('site public : aucune route admin', async () => {
  const app = buildWebApp(config, db());
  for (const url of ['/users', '/backups', '/settings', '/logs', '/content']) {
    const res = await app.inject({ method: 'GET', url });
    assert.equal(res.statusCode, 404, url);
  }
  await app.close();
});

test('site public : une erreur interne ne fuit pas vers le client', async () => {
  const app = buildWebApp(config, db());
  app.get('/boom', () => {
    throw new Error('secret: /var/lib/trainux/trainux.db');
  });
  const res = await app.inject({ method: 'GET', url: '/boom' });
  assert.equal(res.statusCode, 500);
  assert.deepEqual(res.json(), { error: 'Erreur interne' });
  assert.ok(!res.body.includes('secret'));
  await app.close();
});

test('site public : corps de requête trop gros refusé', async () => {
  const app = buildWebApp(config, db());
  app.post('/echo', () => ({ ok: true }));
  const res = await app.inject({
    method: 'POST',
    url: '/echo',
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({ data: 'x'.repeat(70 * 1024) }),
  });
  assert.equal(res.statusCode, 413);
  await app.close();
});

test('admin : accès depuis le réseau local autorisé', async () => {
  const app = buildAdminApp(config, db());
  const res = await app.inject({
    method: 'GET',
    url: '/healthz',
    headers: { 'x-forwarded-for': '192.168.1.42' },
  });
  assert.equal(res.statusCode, 200);
  await app.close();
});

test('admin : adresse hors réseau local refusée', async () => {
  const app = buildAdminApp(config, db());
  for (const ip of ['8.8.8.8', '192.168.0.42', '10.0.0.1', '192.168.2.1']) {
    const res = await app.inject({
      method: 'GET',
      url: '/healthz',
      headers: { 'x-forwarded-for': ip },
    });
    assert.equal(res.statusCode, 403, ip);
    assert.deepEqual(res.json(), { error: 'Accès refusé' });
  }
  await app.close();
});

test('admin : sans en-tête du proxy, refusé (pas de passe-droit local)', async () => {
  const app = buildAdminApp(config, db());
  const res = await app.inject({ method: 'GET', url: '/healthz' });
  assert.equal(res.statusCode, 403);
  await app.close();
});

test('admin : un en-tête X-Forwarded-For falsifié par le client ne passe pas', async () => {
  // nginx ajoute l'adresse réelle en dernier. Le client envoie une fausse adresse LAN en premier.
  const app = buildAdminApp(config, db());
  const res = await app.inject({
    method: 'GET',
    url: '/healthz',
    headers: { 'x-forwarded-for': '192.168.1.5, 203.0.113.9' },
  });
  assert.equal(res.statusCode, 403);
  await app.close();
});

test('admin : même les pages inconnues sont refusées hors réseau local', async () => {
  const app = buildAdminApp(config, db());
  const res = await app.inject({
    method: 'GET',
    url: '/nimporte',
    headers: { 'x-forwarded-for': '8.8.8.8' },
  });
  assert.equal(res.statusCode, 403);
  await app.close();
});

test('admin : la plage suit la configuration (192.168.0.0/24)', async () => {
  const moved = loadConfig({
    TRAINUX_ENV: 'test',
    TRAINUX_DB_PATH: ':memory:',
    TRAINUX_PUBLIC_ORIGIN: 'http://localhost:3000',
    TRAINUX_ADMIN_ALLOWED_CIDRS: '192.168.0.0/24',
  });
  const app = buildAdminApp(moved, db());
  const ok = await app.inject({
    method: 'GET',
    url: '/healthz',
    headers: { 'x-forwarded-for': '192.168.0.42' },
  });
  const ko = await app.inject({
    method: 'GET',
    url: '/healthz',
    headers: { 'x-forwarded-for': '192.168.1.42' },
  });
  assert.equal(ok.statusCode, 200);
  assert.equal(ko.statusCode, 403);
  await app.close();
});
