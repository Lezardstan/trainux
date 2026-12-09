// Défi du jour : contenu, tirage, progression, séries, pages.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { getCounter } from '../src/core/achievements/engine.js';
import { parseContent } from '../src/core/content.js';
import { challengeLotsDir, exportChallenges, getChallenge, importChallenges, runChallengeScript, saveChallenge, seedChallengeLots } from '../src/core/daily-challenges.js';
import { challengeOfDay, dayOf, guestTier, playerTier, previousDay, progressOf, recordSuccess, scheduleChallenge, tiers } from '../src/core/daily.js';
import type { Db } from '../src/core/db.js';
import { getSettings } from '../src/core/settings.js';
import { buildWebApp } from '../src/web/app.js';
import { addUser, Client, count, extractCsrf, freshDb, testConfig, USER_PASSWORD } from './helpers.js';

const config = testConfig();

const BASE = {
  title: { fr: 'Compter', en: 'Count' },
  statement: { fr: 'Créez ~/n.txt contenant 3.', en: 'Create ~/n.txt containing 3.' },
  checks: [{ type: 'content', path: '/home/eleve/n.txt', equals: '3', label: { fr: 'n.txt vaut 3', en: 'n.txt is 3' } }],
  starter: '#!/bin/bash\n',
  solution: 'n=0\nfor i in a b c; do n=$((n+1)); done\necho $n > ~/n.txt\n',
};

function challenge(slug: string, level: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { slug, level, ...BASE, ...extra };
}

function prepare(list: Array<Record<string, unknown>> = ['bac', 'bac+2', 'bac+3', 'pro', 'expert'].map((level, i) => challenge(`d${i + 1}`, level))): Db {
  const db = freshDb();
  const report = importChallenges(db, [{ challenges: list }], { source: 'import', dryRun: false });
  assert.deepEqual(report.errors, []);
  return db;
}

// --- Contenu ---------------------------------------------------------------------------------

test('défis : contrôles à l\'import (forme, essai dans le simulateur)', () => {
  const db = freshDb();
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [challenge('x', 'bac', { solution: 'echo rien' }), /condition non remplie après la solution/],
    [challenge('x', 'bac', { starter: BASE.solution }), /starter : le script de départ remplit déjà/],
    [challenge('x', 'bac', { setup: { files: [{ path: '/home/eleve/n.txt', content: '3' }] } }), /déjà remplies au départ/],
    [challenge('x', 'bac', { solution: 'if true; then' }), /solution : ligne 1 : syntax error/],
    [challenge('x', 'bac', { solution: 'sleep 1 &' }), /construction non gérée/],
    [challenge('x', 'inconnu'), /niveau « inconnu » inconnu/],
    [challenge('x', 'bac', { args: ['a'.repeat(300)] }), /args\[1\]/],
    [challenge('x', 'bac', { script: 'x' }), /champ inconnu « script »/],
  ];
  for (const [raw, pattern] of cases) {
    const report = importChallenges(db, [{ challenges: [raw] }], { source: 'import', dryRun: false });
    assert.equal(report.ok, false);
    assert.match(report.errors.join('\n'), pattern);
  }
  assert.equal(count(db, 'daily_challenges'), 0);
  // Arguments et sortie : le script reçoit $1, la condition « output » porte sur ce qu'il affiche.
  const withArgs = challenge('args', 'bac', {
    args: ['Alice'],
    checks: [{ type: 'output', equals: 'Bonjour Alice' }],
    solution: 'echo "Bonjour $1"',
  });
  assert.deepEqual(importChallenges(db, [{ challenges: [withArgs] }], { source: 'import', dryRun: false }).errors, []);
  const exported = exportChallenges(db);
  assert.equal((exported[0] as { challenges: unknown[] }).challenges.length, 1);
  // Réimport de l'export : mise à jour, pas de doublon.
  const again = importChallenges(db, parseContent(JSON.stringify(exported)), { source: 'import', dryRun: false });
  assert.deepEqual([again.ok, again.created, again.updated], [true, 0, 1]);
  assert.equal(saveChallenge(db, withArgs, null).ok, false);
});

test('défis : les défis livrés avec le site passent tous le contrôle', () => {
  const db = freshDb();
  const messages = seedChallengeLots(db, parseContent);
  assert.ok(messages.length >= 1);
  assert.doesNotMatch(messages.join('\n'), /refusés|illisibles/);
  const files = fs.readdirSync(challengeLotsDir()).filter((name) => name.endsWith('.yaml'));
  assert.ok(files.length >= 1);
  // Un défi par niveau au moins.
  for (const tier of tiers(db)) assert.ok(count(db, 'daily_challenges', `level_id = ${tier.levelId}`) >= 1, `niveau ${tier.rank}`);
  // Chargés une seule fois.
  assert.deepEqual(seedChallengeLots(db, parseContent), []);
});

test('défis : chaque défi livré échoue avec un script vide et réussit avec sa solution', () => {
  const db = freshDb();
  seedChallengeLots(db, parseContent);
  const ids = (db.prepare('SELECT id FROM daily_challenges').all() as Array<{ id: number }>).map((row) => row.id);
  assert.ok(ids.length >= 55);
  for (const id of ids) {
    const stored = getChallenge(db, id);
    assert.ok(stored !== null);
    assert.ok(!runChallengeScript(stored, '#!/bin/bash\n', 'fr').passed.every(Boolean), stored.slug);
    assert.ok(runChallengeScript(stored, stored.solution, 'fr').passed.every(Boolean), stored.slug);
  }
});

test('défis : la validation exécute le script dans un système neuf', () => {
  const db = prepare();
  const stored = getChallenge(db, 1);
  assert.ok(stored !== null);
  assert.deepEqual(runChallengeScript(stored, 'echo 2 > ~/n.txt', 'fr').passed, [false]);
  assert.deepEqual(runChallengeScript(stored, stored.solution, 'fr').passed, [true]);
  const loop = runChallengeScript(stored, 'while :; do :; done', 'fr');
  assert.deepEqual(loop.passed, [false]);
  assert.match(loop.result.output, /trop d'étapes/);
});

// --- Jour, paliers, tirage ----------------------------------------------------------------------

test('défi du jour : jour de Paris, paliers, tirage commun et programmation', () => {
  // 22 h 30 UTC le 31 décembre = 23 h 30 à Paris ; 23 h 30 UTC = 0 h 30 le 1er janvier.
  assert.equal(dayOf(Date.UTC(2026, 11, 31, 22, 30)), '2026-12-31');
  assert.equal(dayOf(Date.UTC(2026, 11, 31, 23, 30)), '2027-01-01');
  assert.equal(dayOf(Date.UTC(2026, 6, 1, 21, 59)), '2026-07-01');
  assert.equal(dayOf(Date.UTC(2026, 6, 1, 22, 1)), '2026-07-02');
  assert.equal(previousDay('2027-03-01'), '2027-02-28');
  assert.equal(previousDay('2028-01-01'), '2027-12-31');

  const db = prepare([challenge('a1', 'bac+3'), challenge('a2', 'bac+3'), challenge('b1', 'bac')]);
  const guest = guestTier(db);
  assert.equal(guest?.rank, 3);
  const a = challengeOfDay(db, '2026-12-09', guest!);
  const b = challengeOfDay(db, '2026-12-10', guest!);
  assert.ok(a !== null && b !== null);
  assert.notEqual(a.slug, b.slug); // tour de rôle
  assert.equal(challengeOfDay(db, '2026-12-09', guest!)?.slug, a.slug); // le même pour tous
  // Palier sans défi : le plus proche en dessous, puis au-dessus.
  const expert = tiers(db).find((t) => t.rank === 5)!;
  assert.equal(challengeOfDay(db, '2026-12-09', expert)?.level, 'bac+3');
  const bac2 = tiers(db).find((t) => t.rank === 2)!;
  assert.equal(challengeOfDay(db, '2026-12-09', bac2)?.slug, 'b1');
  // Programmation par l'admin.
  scheduleChallenge(db, '2026-12-09', guest!.levelId, b.id);
  assert.equal(challengeOfDay(db, '2026-12-09', guest!)?.slug, b.slug);
});

test('défi du jour : série, palier suivant, points et succès de série', async () => {
  const db = prepare();
  const userId = await addUser(db, 'alice');
  const settings = getSettings(db);
  assert.equal(playerTier(db, userId)?.rank, 1);
  let day = '2026-12-01';
  for (let i = 1; i <= 5; i++) {
    const tier = playerTier(db, userId)!;
    const c = challengeOfDay(db, day, tier)!;
    const success = recordSuccess(db, settings, userId, day, c, 2);
    assert.equal(success.streak, i);
    assert.equal(success.nextRank, Math.min(5, tier.rank + 1));
    if (i === 5) assert.deepEqual(success.unlocked, ['defi-5-jours']);
    // Deux fois le même jour : rien ne change.
    assert.equal(recordSuccess(db, settings, userId, day, c, 3).already, true);
    const next = new Date(Date.parse(`${day}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    day = next;
  }
  assert.equal(playerTier(db, userId)?.rank, 5);
  assert.equal(getCounter(db, userId, 'daily_streak'), 5);
  const points = (db.prepare('SELECT points FROM user_stats WHERE user_id = ?').get(userId) as { points: number }).points;
  assert.ok(points > 0);
  // Un jour sauté : la série repart de 1.
  const later = recordSuccess(db, settings, userId, '2026-12-20', getChallenge(db, 5)!, 1);
  assert.equal(later.streak, 1);
  const progress = progressOf(db, userId, '2026-12-22');
  assert.equal(progress.streak, 0); // série cassée (dernier défi avant-hier)
  assert.equal(progress.bestStreak, 5);
  assert.equal(progressOf(db, userId, '2026-12-21').streak, 1);
});

// --- Pages -------------------------------------------------------------------------------------------

const JSON_HEADERS = (csrf: string) => ({ accept: 'application/json', 'x-csrf-token': csrf });

async function guestClient(db: Db) {
  const app = buildWebApp(config, db);
  const client = new Client(app);
  await client.post('/guest', { _csrf: extractCsrf((await client.get('/login')).body) });
  return { app, client };
}

test('pages : défi du jour invité (palier intermédiaire), terminal de test, validation', async () => {
  const db = prepare();
  const { app, client } = await guestClient(db);
  const home = await client.get('/');
  assert.match(home.body, /href="\/daily-script"/);
  const page = await client.get('/daily-script');
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /textarea name="script"/);
  assert.match(page.body, /Palier : cd progress/);
  assert.doesNotMatch(page.body, /n=\$\(\(n\+1\)\)/); // la solution n'est jamais envoyée
  const csrf = extractCsrf(page.body);

  // Terminal de test : les commandes tapées à la main ne valident rien.
  const line = await client.post('/daily-script/line', { line: 'echo 3 > ~/n.txt; for i in 1 2; do echo $i; done' }, JSON_HEADERS(csrf));
  const lineBody = JSON.parse(line.body) as { ok: boolean; echo: string };
  assert.equal(lineBody.ok, true);
  assert.match(lineBody.echo, /1\n2\n/);
  const empty = await client.post('/daily-script/check', { script: '#!/bin/bash\n' }, JSON_HEADERS(csrf));
  const emptyBody = JSON.parse(empty.body) as { solved: boolean; passed: boolean[] };
  assert.deepEqual([emptyBody.solved, emptyBody.passed], [false, [false]]);

  // Exécuter : le script est copié dans ~/defi.sh et lancé dans le terminal de test.
  const tried = await client.post('/daily-script/try', { script: 'echo "arg=$#"; cat ~/defi.sh | head -1' }, JSON_HEADERS(csrf));
  assert.match((JSON.parse(tried.body) as { echo: string }).echo, /bash ~\/defi\.sh\narg=0\necho "arg=\$#"/);

  // Validation réussie.
  const ok = await client.post('/daily-script/check', { script: BASE.solution }, JSON_HEADERS(csrf));
  const okBody = JSON.parse(ok.body) as { solved: boolean; attempts: number; points: number };
  assert.deepEqual([okBody.solved, okBody.attempts, okBody.points], [true, 2, 0]);
  // Invité : rien n'est enregistré en base.
  assert.equal(count(db, 'daily_results'), 0);
  const after = await client.get('/daily-script');
  assert.match(after.body, /Défi du jour réussi/);
  assert.equal((await client.post('/daily-script/check', { script: BASE.solution }, JSON_HEADERS(csrf))).statusCode, 409);
  await app.close();
});

test('pages : compte connecté, réussite enregistrée, sans JavaScript, accès refusé sans session', async () => {
  const db = prepare();
  await addUser(db, 'bob');
  const app = buildWebApp(config, db);
  const anonymous = new Client(app);
  assert.equal((await anonymous.get('/daily-script')).statusCode, 303);
  assert.equal((await anonymous.post('/daily-script/check', { script: 'x' })).statusCode, 403);

  const client = new Client(app);
  await client.login('bob', USER_PASSWORD);
  const page = await client.get('/daily-script');
  assert.match(page.body, /Palier : cat premiers_pas.txt/); // premier palier
  const csrf = extractCsrf(page.body);
  // Sans JavaScript : envoi du formulaire puis retour à la page.
  const res = await client.post('/daily-script/check', { _csrf: csrf, script: BASE.solution });
  assert.equal(res.statusCode, 303);
  assert.equal(count(db, 'daily_results'), 1);
  const solved = await client.get('/daily-script');
  assert.match(solved.body, /Défi du jour réussi/);
  assert.match(solved.body, /Série : 1 jour/);
  // Le lendemain, le palier suivant est proposé.
  assert.equal(playerTier(db, 1)?.rank, 2);
  await app.close();
});

// --- Console admin ---------------------------------------------------------------------------------------

test('console : défis quotidiens (édition, activation, programmation, import, export)', async () => {
  const { buildAdminApp } = await import('../src/admin/app.js');
  const { ADMIN_PASSWORD, LAN_IP } = await import('./helpers.js');
  const db = freshDb();
  await addUser(db, 'root1', 'admin');
  const app = buildAdminApp(testConfig(), db);
  const client = new Client(app, { 'x-forwarded-for': LAN_IP });
  await client.login('root1', ADMIN_PASSWORD);
  const csrf = extractCsrf((await client.get('/')).body);
  const file = (content: string) => ({ field: 'file', filename: 'defis.yaml', content });
  const lot = fs.readFileSync(`${challengeLotsDir()}/lot1.yaml`, 'utf8');

  const dry = await client.upload('/daily/import', { _csrf: csrf, dry_run: '1' }, file(lot));
  assert.match(dry.body, /Fichier valide/);
  assert.equal(count(db, 'daily_challenges'), 0);
  const res = await client.upload('/daily/import', { _csrf: csrf }, file(lot));
  assert.equal(res.statusCode, 200);
  const total = count(db, 'daily_challenges');
  assert.ok(total >= 3);
  assert.equal((await client.upload('/daily/import', { _csrf: csrf }, file('challenges:\n  - slug: x\n'))).statusCode, 400);

  const list = await client.get('/daily');
  assert.equal(list.statusCode, 200);
  assert.match(list.body, /sauvegarde-notes/);

  // Édition en YAML : la solution est rejouée.
  const page = await client.get('/daily/1');
  assert.equal(page.statusCode, 200);
  const created = await client.post('/daily/new', { _csrf: csrf, yaml: 'slug: neuf\nlevel: bac\ntitle: T\nstatement: S\nchecks:\n  - { type: output, contains: "ok", label: L }\nsolution: echo ok\n' });
  assert.equal(created.statusCode, 303);
  const id = Number(String(created.headers.location).split('/').pop());
  const broken = await client.post(`/daily/${id}`, { _csrf: csrf, yaml: 'slug: neuf\nlevel: bac\ntitle: T\nstatement: S\nchecks:\n  - { type: output, contains: "ok", label: L }\nsolution: echo ko\n' });
  assert.equal(broken.statusCode, 400);
  assert.equal((await client.post('/daily/new', { _csrf: csrf, yaml: 'a: [1' })).statusCode, 400);

  // Activation et programmation.
  assert.equal((await client.post(`/daily/${id}/toggle`, { _csrf: csrf })).statusCode, 303);
  assert.equal(getChallenge(db, id)?.enabled, false);
  assert.equal((await client.post('/daily/schedule', { _csrf: csrf, day: '2030-01-02', challenge: String(id), action: 'add' })).statusCode, 303);
  assert.equal(count(db, 'daily_schedule'), 1);
  assert.equal((await client.post('/daily/schedule', { _csrf: csrf, day: 'demain', challenge: String(id) })).statusCode, 400);
  assert.equal((await client.post('/daily/schedule', { _csrf: csrf, day: '2030-01-02', challenge: String(id), action: 'remove' })).statusCode, 303);
  assert.equal(count(db, 'daily_schedule'), 0);

  const yaml = await client.get('/daily/export');
  assert.equal(yaml.statusCode, 200);
  assert.equal((parseContent(yaml.body)[0] as { challenges: unknown[] }).challenges.length, total + 1);

  assert.equal((await client.post(`/daily/${id}`, { _csrf: csrf, action: 'delete' })).statusCode, 303);
  assert.equal(count(db, 'daily_challenges'), total);
  assert.equal((await client.get(`/daily/${id}`)).statusCode, 404);
  await app.close();
});
