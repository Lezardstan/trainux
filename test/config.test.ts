import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigError, loadConfig } from '../src/core/config.js';

const base = { TRAINUX_DB_PATH: '/var/lib/trainux/trainux.db' };

test('valeurs par défaut', () => {
  const config = loadConfig(base);
  assert.equal(config.env, 'production');
  assert.equal(config.bindHost, '127.0.0.1');
  assert.equal(config.webPort, 3000);
  assert.equal(config.adminPort, 3001);
  assert.equal(config.publicOrigin, 'https://trainux.glld.zip');
  assert.deepEqual(
    config.adminAllowedCidrs.map((c) => c.text),
    ['192.168.1.0/24'],
  );
});

test('la plage LAN se change par configuration', () => {
  const config = loadConfig({ ...base, TRAINUX_ADMIN_ALLOWED_CIDRS: '192.168.0.0/24' });
  assert.deepEqual(
    config.adminAllowedCidrs.map((c) => c.text),
    ['192.168.0.0/24'],
  );
});

const invalid: Array<[string, NodeJS.ProcessEnv]> = [
  ['chemin de base absent', {}],
  ['chemin de base relatif', { TRAINUX_DB_PATH: 'trainux.db' }],
  ['base en mémoire en production', { TRAINUX_DB_PATH: ':memory:' }],
  ['environnement inconnu', { ...base, TRAINUX_ENV: 'prod' }],
  ['écoute sur toutes les interfaces', { ...base, TRAINUX_BIND_HOST: '0.0.0.0' }],
  ['port non numérique', { ...base, TRAINUX_WEB_PORT: '80a' }],
  ['port privilégié', { ...base, TRAINUX_WEB_PORT: '80' }],
  ['port trop grand', { ...base, TRAINUX_ADMIN_PORT: '70000' }],
  ['ports identiques', { ...base, TRAINUX_WEB_PORT: '3001' }],
  ['plage admin ouverte à tous', { ...base, TRAINUX_ADMIN_ALLOWED_CIDRS: '0.0.0.0/0' }],
  ['plage admin trop large', { ...base, TRAINUX_ADMIN_ALLOWED_CIDRS: '10.0.0.0/8' }],
  ['plage admin invalide', { ...base, TRAINUX_ADMIN_ALLOWED_CIDRS: '192.168.1.0' }],
  ['plage admin vide', { ...base, TRAINUX_ADMIN_ALLOWED_CIDRS: '' }],
  ['origine en http en production', { ...base, TRAINUX_PUBLIC_ORIGIN: 'http://trainux.glld.zip' }],
  ['origine avec chemin', { ...base, TRAINUX_PUBLIC_ORIGIN: 'https://trainux.glld.zip/x' }],
  ['origine invalide', { ...base, TRAINUX_PUBLIC_ORIGIN: 'trainux' }],
];

for (const [label, env] of invalid) {
  test(`refus : ${label}`, () => {
    assert.throws(() => loadConfig(env), ConfigError);
  });
}

test('mode test : base en mémoire et http acceptés', () => {
  const config = loadConfig({
    TRAINUX_ENV: 'test',
    TRAINUX_DB_PATH: ':memory:',
    TRAINUX_PUBLIC_ORIGIN: 'http://localhost:3000',
  });
  assert.equal(config.env, 'test');
});
