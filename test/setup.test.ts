// trainux-setup : aucune adresse à fournir, réseaux détectés, options pour resserrer.
// Lancé en mode essai (TRAINUX_DRY_RUN=1) dans un dossier temporaire : rien n'est touché sur la machine.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/core/config.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const SETUP = path.join(ROOT, 'packaging/trainux-setup');

function hasOpenssl(): boolean {
  return spawnSync('openssl', ['version']).status === 0;
}

/** Prépare /etc/trainux et le dossier des unités dans un dossier temporaire. */
function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trainux-setup-'));
  const etc = path.join(dir, 'etc');
  fs.mkdirSync(etc);
  fs.copyFileSync(path.join(ROOT, 'packaging/trainux.env'), path.join(etc, 'trainux.env'));
  const run = (args: string[], env: Record<string, string> = {}) =>
    spawnSync('bash', [SETUP, ...args], {
      encoding: 'utf8',
      env: { ...process.env, TRAINUX_ETC: etc, TRAINUX_SYSTEMD_DIR: path.join(dir, 'units'), TRAINUX_DRY_RUN: '1', TRAINUX_ADDRESSES: '10.0.0.5', ...env },
    });
  const envFile = () => fs.readFileSync(path.join(etc, 'trainux.env'), 'utf8');
  const unit = (name: string) => fs.readFileSync(path.join(dir, 'units', `${name}.service.d`, 'reseau.conf'), 'utf8');
  return { dir, etc, run, envFile, unit, done: () => fs.rmSync(dir, { recursive: true }) };
}

/** Configuration que lirait le service avec ce fichier. */
function configFrom(text: string) {
  const env: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const match = /^([A-Z_]+)=(.*)$/.exec(line);
    if (match) env[match[1] as string] = match[2] as string;
  }
  return loadConfig(env);
}

test('fichier de configuration livré : valable tel quel, sans adresse ni nom de domaine', () => {
  const text = fs.readFileSync(path.join(ROOT, 'packaging/trainux.env'), 'utf8');
  const active = text.split('\n').filter((line) => /^[A-Z]/.test(line));
  assert.deepEqual(active.map((line) => line.split('=')[0]), ['TRAINUX_ENV', 'TRAINUX_DB_PATH', 'TRAINUX_ADMIN_TLS_CERT', 'TRAINUX_ADMIN_TLS_KEY']);
  const config = configFrom(text);
  assert.deepEqual([config.publicOrigin, config.adminOrigins, config.bindHost, config.adminSecure], [null, null, '0.0.0.0', true]);
});

test('init sans argument : réseaux locaux détectés, site et console ouverts à ces réseaux', (t) => {
  if (!hasOpenssl()) return t.skip('openssl absent');
  const box = sandbox();
  try {
    const result = box.run(['init'], { TRAINUX_LANS: '192.168.0.0/24,10.8.0.0/16' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(box.envFile(), /^TRAINUX_ADMIN_ALLOWED_CIDRS=192\.168\.0\.0\/24,10\.8\.0\.0\/16$/m);
    assert.doesNotMatch(box.envFile(), /^TRAINUX_TRUSTED_PROXIES=/m, 'proxies par défaut');
    assert.match(box.unit('trainux-web'), /IPAddressAllow=localhost 192\.168\.0\.0\/24 10\.8\.0\.0\/16/);
    assert.match(box.unit('trainux-admin'), /IPAddressAllow=localhost 192\.168\.0\.0\/24 10\.8\.0\.0\/16/);
    assert.match(result.stdout, /source address="192\.168\.0\.0\/24" port port="3000"/);
    assert.match(result.stdout, /source address="10\.8\.0\.0\/16" port port="3001"/);
    // Certificat créé pour les adresses de la machine, sans qu'on les donne.
    const san = execFileSync('openssl', ['x509', '-in', path.join(box.etc, 'tls/admin.crt'), '-noout', '-ext', 'subjectAltName'], { encoding: 'utf8' });
    assert.match(san, /IP Address:127\.0\.0\.1/);
    assert.match(san, /IP Address:10\.0\.0\.5/);
    // Le service démarre avec ce fichier.
    const config = configFrom(box.envFile());
    assert.deepEqual(config.adminAllowedCidrs.map((c) => c.text), ['192.168.0.0/24', '10.8.0.0/16']);
    // Relancé : le certificat existant est gardé.
    const again = box.run(['init'], { TRAINUX_LANS: '192.168.0.0/24' });
    assert.match(again.stdout, /certificat de la console déjà présent/);
  } finally {
    box.done();
  }
});

test('init --proxy : le site n\'accepte que le reverse proxy, seul cru pour X-Forwarded-*', (t) => {
  if (!hasOpenssl()) return t.skip('openssl absent');
  const box = sandbox();
  try {
    const result = box.run(['init', '--proxy', '10.0.0.2', '--lan', '10.0.0.0/24']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(box.envFile(), /^TRAINUX_TRUSTED_PROXIES=10\.0\.0\.2$/m);
    assert.match(box.unit('trainux-web'), /IPAddressAllow=localhost 10\.0\.0\.2\n/);
    assert.match(box.unit('trainux-admin'), /IPAddressAllow=localhost 10\.0\.0\.0\/24\n/);
    assert.match(result.stdout, /source address="10\.0\.0\.2" port port="3000"/);
    assert.deepEqual(configFrom(box.envFile()).trustedProxies, ['10.0.0.2']);
    // Sans --proxy ensuite : retour aux proxies par défaut.
    box.run(['firewall', '--lan', '10.0.0.0/24']);
    assert.doesNotMatch(box.envFile(), /^TRAINUX_TRUSTED_PROXIES=/m);
  } finally {
    box.done();
  }
});

test('refus clairs : réseau introuvable, réseau trop large, adresse invalide, option inconnue', () => {
  const box = sandbox();
  try {
    const cases: Array<[string[], Record<string, string>, RegExp]> = [
      [['firewall'], { TRAINUX_LANS: ' ' }, /aucun réseau local privé détecté : préciser --lan/],
      [['firewall', '--lan', '0.0.0.0/0'], {}, /n'est pas un réseau valide/],
      [['firewall', '--lan', '100.0.0.0/8'], {}, /n'est pas un réseau valide/],
      [['firewall', '--proxy', 'proxy.example.org', '--lan', '10.0.0.0/24'], {}, /n'est pas une adresse IPv4/],
      [['firewall', '--port', '80'], {}, /Utilisation/],
    ];
    for (const [args, env, message] of cases) {
      const result = box.run(args, env);
      assert.notEqual(result.status, 0, args.join(' '));
      assert.match(result.stderr + result.stdout, message, args.join(' '));
    }
    assert.equal(box.run(['firewall', '--lan', '172.16.0.0/12']).status, 0, 'grand réseau privé admis');
  } finally {
    box.done();
  }
});
