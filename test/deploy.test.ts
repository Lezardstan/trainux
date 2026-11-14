// Étape 9 : comportement une fois installé (reverse proxy extérieur, console par adresse IP).

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildAdminApp } from '../src/admin/app.js';
import { loadConfig } from '../src/core/config.js';
import { buildWebApp } from '../src/web/app.js';
import { addUser, ADMIN_PASSWORD, extractCsrf, freshDb } from './helpers.js';

const VM = '192.168.1.50';
const PROXY = '192.168.1.250';
const base = { TRAINUX_DB_PATH: '/var/lib/trainux/trainux.db', TRAINUX_BIND_HOST: '0.0.0.0', TRAINUX_TRUSTED_PROXIES: PROXY };

test('console en https par adresse IP : cookie __Host- et Secure, HSTS', async () => {
  const config = { ...loadConfig({ ...base, TRAINUX_ADMIN_ORIGINS: `https://${VM}:3001` }), adminTls: null };
  const app = buildAdminApp(config, freshDb(), { logger: false });
  const res = await app.inject({ method: 'GET', url: '/login', remoteAddress: '192.168.1.42' });
  assert.equal(res.statusCode, 200);
  assert.match(String(res.headers['set-cookie']), /^__Host-trainux-admin=[^;]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+; Secure$/);
  assert.match(String(res.headers['strict-transport-security']), /max-age=31536000/);
  await app.close();
});

test('console en http par adresse IP : cookie sans Secure (sinon le navigateur le refuse), pas de HSTS', async () => {
  const db = freshDb();
  await addUser(db, 'root1', 'admin');
  const config = loadConfig({ ...base, TRAINUX_ADMIN_ORIGINS: `http://${VM}:3001` });
  const app = buildAdminApp(config, db, { logger: false });
  const page = await app.inject({ method: 'GET', url: '/login', remoteAddress: '192.168.1.42' });
  const cookie = String(page.headers['set-cookie']);
  assert.match(cookie, /^trainux-admin=[^;]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+$/);
  assert.equal(page.headers['strict-transport-security'], undefined);
  // La connexion fonctionne, et seulement depuis l'adresse déclarée.
  const login = (origin: string) =>
    app.inject({
      method: 'POST',
      url: '/login',
      remoteAddress: '192.168.1.42',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookie.split(';')[0] as string, origin },
      payload: new URLSearchParams({ _csrf: extractCsrf(page.body), username: 'root1', password: ADMIN_PASSWORD }).toString(),
    });
  assert.equal((await login('http://192.168.1.99:3001')).statusCode, 403);
  assert.equal((await login(`http://${VM}:3001`)).statusCode, 303);
  await app.close();
});

test('X-Forwarded-For : cru seulement quand il vient du reverse proxy déclaré', async () => {
  const config = loadConfig({ ...base, TRAINUX_ADMIN_ORIGINS: `http://${VM}:3001` });
  const app = buildAdminApp(config, freshDb(), { logger: false });
  const status = async (remoteAddress: string, forwarded?: string) =>
    (await app.inject({ method: 'GET', url: '/login', remoteAddress, headers: forwarded === undefined ? {} : { 'x-forwarded-for': forwarded } })).statusCode;
  assert.equal(await status('192.168.1.42'), 200); // poste du réseau local, en direct
  assert.equal(await status('192.168.1.42', '8.8.8.8'), 200); // en-tête ignoré : l'adresse réelle compte
  assert.equal(await status('8.8.8.8'), 403);
  assert.equal(await status('8.8.8.8', '192.168.1.42'), 403); // usurpation ignorée
  assert.equal(await status('127.0.0.1', '192.168.1.42'), 403); // un proxy local n'est plus cru s'il n'est pas déclaré
  assert.equal(await status(PROXY, '192.168.1.42'), 200); // relayé par le reverse proxy pour un poste local
  assert.equal(await status(PROXY, '8.8.8.8'), 403); // relayé pour un client d'Internet
  assert.equal(await status(PROXY, '192.168.1.42, 8.8.8.8'), 403); // seule la dernière adresse, vue par le proxy, compte
  await app.close();

  // Site public : la limitation de débit suit le vrai client, pas le reverse proxy.
  const web = buildWebApp(loadConfig(base), freshDb(), { logger: false, globalRate: { limit: 3, windowMs: 60_000 } });
  const hit = async (forwarded: string) =>
    (await web.inject({ method: 'GET', url: '/healthz', remoteAddress: PROXY, headers: { 'x-forwarded-for': forwarded } })).statusCode;
  for (let i = 0; i < 3; i++) assert.equal(await hit('203.0.113.7'), 200);
  assert.equal(await hit('203.0.113.7'), 429);
  assert.equal(await hit('203.0.113.8'), 200); // un autre visiteur n'est pas pénalisé
  await web.close();
});

test('site derrière le reverse proxy : cookie Secure et HSTS, formulaires acceptés pour le nom de domaine seulement', async () => {
  const web = buildWebApp(loadConfig(base), freshDb(), { logger: false });
  const page = await web.inject({ method: 'GET', url: '/login', remoteAddress: PROXY, headers: { 'x-forwarded-for': '203.0.113.7' } });
  const cookie = String(page.headers['set-cookie']);
  assert.match(cookie, /^__Host-trainux=.*; Secure$/);
  assert.match(String(page.headers['strict-transport-security']), /max-age=/);
  const guest = (origin: string) =>
    web.inject({
      method: 'POST',
      url: '/guest',
      remoteAddress: PROXY,
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookie.split(';')[0] as string, origin },
      payload: new URLSearchParams({ _csrf: extractCsrf(page.body) }).toString(),
    });
  assert.equal((await guest(`http://${VM}:3000`)).statusCode, 403); // accès direct par l'adresse IP : refusé
  assert.equal((await guest('https://trainux.glld.zip')).statusCode, 303);
  await web.close();
});

test('console en HTTPS servie par le service lui-même', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trainux-tls-'));
  const certPath = path.join(dir, 'admin.crt');
  const keyPath = path.join(dir, 'admin.key');
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-subj', '/CN=trainux-test', '-keyout', keyPath, '-out', certPath], { stdio: 'ignore' });
  } catch {
    t.skip('openssl absent de cette machine');
    return;
  }
  const config = loadConfig({
    ...base,
    TRAINUX_BIND_HOST: '127.0.0.1',
    TRAINUX_ADMIN_ALLOWED_CIDRS: '127.0.0.1/32',
    TRAINUX_ADMIN_ORIGINS: 'https://127.0.0.1:3001',
    TRAINUX_ADMIN_TLS_CERT: certPath,
    TRAINUX_ADMIN_TLS_KEY: keyPath,
  });
  const app = buildAdminApp(config, freshDb(), { logger: false });
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  assert.match(address, /^https:\/\//);
  const port = Number(new URL(address).port);
  const secure = await new Promise<{ status: number; protocol: string; cookie: string }>((resolve, reject) => {
    https
      .get({ host: '127.0.0.1', port, path: '/login', rejectUnauthorized: false }, (res) => {
        const socket = res.socket as import('node:tls').TLSSocket;
        resolve({ status: res.statusCode ?? 0, protocol: socket.getProtocol() ?? '', cookie: String(res.headers['set-cookie']) });
        res.resume();
      })
      .on('error', reject);
  });
  assert.equal(secure.status, 200);
  assert.match(secure.protocol, /^TLSv1\.[23]$/);
  assert.match(secure.cookie, /^__Host-trainux-admin=.*Secure/);
  // Le même port ne répond pas en clair, et refuse TLS 1.1.
  const plain = await new Promise<string>((resolve) => {
    http.get({ host: '127.0.0.1', port, path: '/login' }, (res) => resolve(`réponse ${res.statusCode}`)).on('error', () => resolve('refusé'));
  });
  assert.equal(plain, 'refusé');
  const old = await new Promise<string>((resolve) => {
    https.get({ host: '127.0.0.1', port, path: '/login', rejectUnauthorized: false, maxVersion: 'TLSv1.1', minVersion: 'TLSv1' }, () => resolve('accepté')).on('error', () => resolve('refusé'));
  });
  assert.equal(old, 'refusé');
  await app.close();

  // Certificat illisible : message clair au démarrage, sans chemin de pile.
  fs.rmSync(keyPath);
  assert.throws(() => buildAdminApp(config, freshDb(), { logger: false }), /certificat de la console illisible \(ENOENT\)/);
  fs.rmSync(dir, { recursive: true });
});
