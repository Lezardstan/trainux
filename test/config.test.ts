import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigError, loadConfig } from '../src/core/config.js';

const base = { TRAINUX_DB_PATH: '/var/lib/trainux/trainux.db' };

test('valeurs par défaut : rien de propre à une installation (ni nom de domaine, ni adresse IP)', () => {
  const config = loadConfig(base);
  assert.equal(config.env, 'production');
  assert.equal(config.bindHost, '0.0.0.0');
  assert.equal(config.webPort, 3000);
  assert.equal(config.adminPort, 3001);
  assert.equal(config.publicOrigin, null);
  assert.equal(config.adminOrigins, null);
  assert.equal(config.webSecure, null, 'décidé à chaque requête');
  assert.equal(config.adminSecure, false, 'sans certificat');
  assert.deepEqual(
    config.adminAllowedCidrs.map((c) => c.text),
    ['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'],
  );
  assert.deepEqual(config.trustedProxies, ['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '::1', 'fc00::/7']);
  // Une variable vide vaut une variable absente.
  assert.deepEqual(loadConfig({ ...base, TRAINUX_PUBLIC_ORIGIN: '', TRAINUX_ADMIN_ORIGINS: ' ', TRAINUX_BIND_HOST: '' }), config);
  // Certificat présent : console en https sans avoir à donner son adresse.
  assert.equal(loadConfig({ ...base, TRAINUX_ADMIN_TLS_CERT: '/a.crt', TRAINUX_ADMIN_TLS_KEY: '/a.key' }).adminSecure, true);
});

test('les grands réseaux privés sont admis pour la console, pas les plages publiques larges', () => {
  assert.equal(loadConfig({ ...base, TRAINUX_ADMIN_ALLOWED_CIDRS: '10.0.0.0/8,172.16.0.0/12' }).adminAllowedCidrs.length, 2);
  assert.equal(loadConfig({ ...base, TRAINUX_ADMIN_ALLOWED_CIDRS: '10.20.0.0/14' }).adminAllowedCidrs.length, 1);
  assert.equal(loadConfig({ ...base, TRAINUX_TRUSTED_PROXIES: '10.0.0.2,fd00::/8' }).trustedProxies.length, 2);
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
  ['adresse d\'écoute qui n\'est pas une adresse IP', { ...base, TRAINUX_BIND_HOST: 'localhost' }],
  ['proxy de confiance qui n\'est pas une adresse IP', { ...base, TRAINUX_TRUSTED_PROXIES: 'proxy.example.org' }],
  ['proxy de confiance : préfixe invalide', { ...base, TRAINUX_TRUSTED_PROXIES: '10.0.0.0/40' }],
  ['proxy de confiance : deux barres', { ...base, TRAINUX_TRUSTED_PROXIES: '10.0.0.0/8/8' }],
  ['trop de proxies de confiance', { ...base, TRAINUX_TRUSTED_PROXIES: Array(21).fill('10.0.0.1').join(',') }],
  ['certificat sans clé', { ...base, TRAINUX_ADMIN_TLS_CERT: '/etc/trainux/tls/admin.crt' }],
  ['certificat en chemin relatif', { ...base, TRAINUX_ADMIN_TLS_CERT: 'admin.crt', TRAINUX_ADMIN_TLS_KEY: 'admin.key' }],
  ['certificat avec une console en http', { ...base, TRAINUX_ADMIN_ORIGINS: 'http://10.0.0.5:3001', TRAINUX_ADMIN_TLS_CERT: '/a.crt', TRAINUX_ADMIN_TLS_KEY: '/a.key' }],
  ['console en http et en https à la fois', { ...base, TRAINUX_ADMIN_ORIGINS: 'http://10.0.0.5:3001,https://10.0.0.5:3001' }],
  ['origine de console en ftp', { ...base, TRAINUX_ADMIN_ORIGINS: 'ftp://10.0.0.5' }],
  ['port non numérique', { ...base, TRAINUX_WEB_PORT: '80a' }],
  ['port privilégié', { ...base, TRAINUX_WEB_PORT: '80' }],
  ['port trop grand', { ...base, TRAINUX_ADMIN_PORT: '70000' }],
  ['ports identiques', { ...base, TRAINUX_WEB_PORT: '3001' }],
  ['plage admin ouverte à tous', { ...base, TRAINUX_ADMIN_ALLOWED_CIDRS: '0.0.0.0/0' }],
  ['plage admin trop large', { ...base, TRAINUX_ADMIN_ALLOWED_CIDRS: '100.0.0.0/8' }],
  ['plage admin privée plus large que le réseau privé', { ...base, TRAINUX_ADMIN_ALLOWED_CIDRS: '172.0.0.0/8' }],
  ['plage admin invalide', { ...base, TRAINUX_ADMIN_ALLOWED_CIDRS: '192.168.1.0' }],
  ['plage admin vide', { ...base, TRAINUX_ADMIN_ALLOWED_CIDRS: ' , ' }],
  ['origine en http en production', { ...base, TRAINUX_PUBLIC_ORIGIN: 'http://trainux.example.org' }],
  ['origine avec chemin', { ...base, TRAINUX_PUBLIC_ORIGIN: 'https://trainux.example.org/x' }],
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

// --- Étape 9 : écoute sur la machine, reverse proxy extérieur, console par adresse IP ---

test('installation type : reverse proxy extérieur, console en https par adresse IP', () => {
  const config = loadConfig({
    ...base,
    TRAINUX_BIND_HOST: '0.0.0.0',
    TRAINUX_TRUSTED_PROXIES: '10.0.0.2',
    TRAINUX_PUBLIC_ORIGIN: 'https://trainux.example.org',
    TRAINUX_ADMIN_ORIGINS: 'https://10.0.0.5:3001',
    TRAINUX_ADMIN_TLS_CERT: '/etc/trainux/tls/admin.crt',
    TRAINUX_ADMIN_TLS_KEY: '/etc/trainux/tls/admin.key',
  });
  assert.equal(config.bindHost, '0.0.0.0');
  assert.deepEqual(config.trustedProxies, ['10.0.0.2']);
  assert.deepEqual(config.adminTls, { certPath: '/etc/trainux/tls/admin.crt', keyPath: '/etc/trainux/tls/admin.key' });
  assert.deepEqual([config.webSecure, config.adminSecure], [true, true]);
});

test('console en http sur le réseau local : acceptée, signalée comme non sûre', () => {
  const config = loadConfig({ ...base, TRAINUX_ADMIN_ORIGINS: 'http://10.0.0.5:3001' });
  assert.deepEqual([config.webSecure, config.adminSecure, config.adminTls], [null, false, null]);
});
