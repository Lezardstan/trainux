// Étape 4 : contenu, vu depuis la console admin (parcours complets et sécurité).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { buildAdminApp } from '../src/admin/app.js';
import { importDocuments, parseContent } from '../src/core/content.js';
import { buildWebApp } from '../src/web/app.js';
import { addUser, ADMIN_PASSWORD, Client, count, extractCsrf, freshDb, LAN_IP, testConfig } from './helpers.js';

const config = testConfig();
const lan = { 'x-forwarded-for': LAN_IP };
const EXAMPLE = fs.readFileSync(path.resolve(import.meta.dirname, '../../examples/import.yaml'), 'utf8');

async function console_() {
  const db = freshDb();
  await addUser(db, 'root1', 'admin');
  const app = buildAdminApp(config, db);
  const client = new Client(app, lan);
  await client.login('root1', ADMIN_PASSWORD);
  const csrf = extractCsrf((await client.get('/')).body);
  return { db, app, client, csrf };
}

const file = (content: string | Buffer, filename = 'questions.yaml') => ({ field: 'file', filename, content });

const qcmForm = (csrf: string, extra: Record<string, string> = {}) => ({
  _csrf: csrf,
  action: 'save',
  category: '1',
  level: 'bac',
  type: 'qcm',
  enabled: '1',
  text_fr: 'Quelle commande liste les fichiers ?',
  text_en: 'Which command lists files?',
  choice_fr_1: 'ls',
  choice_ok_1: '1',
  choice_fr_2: 'cd',
  choice_fr_4: 'pwd',
  hint_fr_1: 'Deux lettres.',
  ...extra,
});

// --- Import ---

test('import : envoi du fichier d’exemple', async () => {
  const { app, client, csrf, db } = await console_();
  const res = await client.upload('/content/import', { _csrf: csrf }, file(EXAMPLE, 'exemple.yaml'));
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /Import terminé/);
  assert.match(res.body, /Questions créées : 4/);
  assert.equal(count(db, 'questions'), 4);
  assert.equal(count(db, 'audit_log', "action = 'content_import' AND actor_name = 'root1'"), 1);

  const again = await client.upload('/content/import', { _csrf: csrf }, file(EXAMPLE));
  assert.match(again.body, /Questions mises à jour : 4/);
  assert.equal(count(db, 'questions'), 4);
  await app.close();
});

test('import : contrôle seul', async () => {
  const { app, client, csrf, db } = await console_();
  const res = await client.upload('/content/import', { _csrf: csrf, dry_run: '1' }, file(EXAMPLE));
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /Rien n’a été enregistré/);
  assert.match(res.body, /Questions créées : 4/);
  assert.equal(count(db, 'questions'), 0);
  assert.equal(count(db, 'audit_log', "action = 'content_import'"), 0);
  await app.close();
});

test('import : fichier invalide refusé, erreurs affichées et échappées', async () => {
  const { app, client, csrf, db } = await console_();
  const bad = JSON.stringify({
    category: { slug: 'fichiers' },
    questions: [{ level: 'bac', type: 'free', text: 'ok ?', answer: 'x', '<script>alert(1)</script>': 1 }],
  });
  const res = await client.upload('/content/import', { _csrf: csrf }, file(bad, '<img src=x>.json'));
  assert.equal(res.statusCode, 400);
  assert.match(res.body, /Fichier refusé : 1 erreur/);
  assert.ok(res.body.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(!res.body.includes('<script>alert'));
  assert.ok(!res.body.includes('<img src=x>'));
  assert.equal(count(db, 'questions'), 0);

  for (const content of ['a: [1, 2', 'x: &a 1\ny: *a', '   ']) {
    const refused = await client.upload('/content/import', { _csrf: csrf }, file(content));
    assert.equal(refused.statusCode, 400, content);
  }
  const binary = await client.upload('/content/import', { _csrf: csrf }, file(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe])));
  assert.equal(binary.statusCode, 400, 'fichier binaire');
  assert.equal((await client.upload('/content/import', { _csrf: csrf }, null)).statusCode, 400, 'sans fichier');
  assert.equal((await client.post('/content/import', { _csrf: csrf, file: 'category: {}' })).statusCode, 400, 'champ texte au lieu d’un fichier');
  await app.close();
});

test('import : refusé sans compte admin ou sans jeton CSRF', async () => {
  const { app, client, db } = await console_();
  // Connecté, mais sans jeton ou avec un mauvais jeton.
  assert.equal((await client.upload('/content/import', {}, file(EXAMPLE))).statusCode, 403);
  assert.equal((await client.upload('/content/import', { _csrf: 'A'.repeat(43) }, file(EXAMPLE))).statusCode, 403);
  // Visiteur avec un jeton valide pour sa session anonyme.
  const visitor = new Client(app, lan);
  const token = await visitor.csrf();
  assert.equal((await visitor.upload('/content/import', { _csrf: token }, file(EXAMPLE))).statusCode, 403);
  // Hors réseau local.
  const outside = new Client(app, { 'x-forwarded-for': '203.0.113.9' });
  assert.equal((await outside.upload('/content/import', { _csrf: token }, file(EXAMPLE))).statusCode, 403);
  // Requête venant d'un autre site.
  const csrf = extractCsrf((await client.get('/')).body);
  const cross = await client.upload('/content/import', { _csrf: csrf }, file(EXAMPLE), { origin: 'https://evil.example' });
  assert.equal(cross.statusCode, 403);
  assert.equal(count(db, 'questions'), 0);
  await app.close();
});

test('import : fichier trop gros refusé avant lecture', async () => {
  const { app, client, csrf, db } = await console_();
  const big = `category: {slug: fichiers}\nquestions: []\n# ${'x'.repeat(3 * 1024 * 1024)}`;
  const res = await client.upload('/content/import', { _csrf: csrf }, file(big));
  assert.equal(res.statusCode, 413);
  assert.equal(count(db, 'questions'), 0);
  // Les autres formulaires gardent la limite ordinaire de 64 Kio.
  const other = await client.upload('/users', { _csrf: csrf, username: 'bob', role: 'user', pad: 'x'.repeat(100 * 1024) }, null);
  assert.equal(other.statusCode, 413);
  await app.close();
});

test('site public : aucun envoi de fichier possible', async () => {
  const db = freshDb();
  const app = buildWebApp(config, db);
  const client = new Client(app);
  const token = await client.csrf();
  const res = await client.upload('/login', { _csrf: token, username: 'a', password: 'b' }, file(EXAMPLE));
  assert.equal(res.statusCode, 415);
  await app.close();
});

// --- Export ---

test('export : téléchargement YAML et JSON, réimportable', async () => {
  const { app, client, csrf, db } = await console_();
  await client.upload('/content/import', { _csrf: csrf }, file(EXAMPLE));

  const yaml = await client.get('/content/export?category=conteneurs&format=yaml');
  assert.equal(yaml.statusCode, 200);
  assert.equal(yaml.headers['content-disposition'], 'attachment; filename="trainux-conteneurs.yaml"');
  assert.match(yaml.headers['content-type'] as string, /^text\/yaml/);
  assert.equal(yaml.headers['x-content-type-options'], 'nosniff');
  assert.match(yaml.body, /podman pull nginx/);

  const json = await client.get('/content/export?format=json');
  assert.equal(json.headers['content-disposition'], 'attachment; filename="trainux-tout.json"');
  assert.equal((JSON.parse(json.body) as unknown[]).length, 9);

  const copy = freshDb();
  assert.equal(importDocuments(copy, parseContent(yaml.body), { source: 'import', dryRun: false }).questionsCreated, 4);
  assert.equal(count(db, 'audit_log', "action = 'content_export'"), 2);
  await app.close();
});

test('export : paramètres invalides refusés', async () => {
  const { app, client } = await console_();
  assert.equal((await client.get('/content/export?category=inconnue')).statusCode, 404);
  for (const query of ['category=../../etc/passwd', 'category=A%20B', 'format=xml', "category=x'%20OR%201=1"]) {
    assert.equal((await client.get(`/content/export?${query}`)).statusCode, 400, query);
  }
  await app.close();
});

// --- Questions ---

test('question : création par formulaire, affichage, modification, suppression', async () => {
  const { app, client, csrf, db } = await console_();
  const created = await client.post('/content/new', qcmForm(csrf));
  assert.equal(created.statusCode, 303);
  const url = created.headers.location as string;
  assert.match(url, /^\/content\/[0-9]+$/);
  assert.equal(count(db, 'choices'), 3, 'les lignes vides sont ignorées');
  assert.equal(count(db, 'choices', 'is_correct = 1'), 1);
  assert.equal(count(db, 'hints'), 1);

  const page = (await client.get(url)).body;
  assert.match(page, /name="choice_fr_1"[^>]*value="ls"/);
  assert.match(page, /name="choice_ok_1" value="1" checked/);
  assert.match(page, /Which command lists files\?<\/textarea>/);

  const updated = await client.post(url, qcmForm(csrf, { type: 'free', answer: 'ls', level: 'expert' }));
  assert.equal(updated.statusCode, 303);
  assert.equal(count(db, 'choices'), 0);
  assert.equal(count(db, 'free_answers', "answer = 'ls'"), 1);
  assert.match((await client.get('/content?level=5')).body, /Quelle commande liste les fichiers/);

  const removed = await client.post(url, { _csrf: csrf, action: 'delete' });
  assert.equal(removed.headers.location, '/content');
  assert.equal(count(db, 'questions'), 0);
  assert.equal((await client.get(url)).statusCode, 404);
  assert.equal(count(db, 'audit_log', "action IN ('question_created', 'question_updated', 'question_deleted')"), 3);
  await app.close();
});

test('question : formulaire invalide refusé, saisie conservée', async () => {
  const { app, client, csrf, db } = await console_();
  const cases: Array<[Record<string, string>, RegExp]> = [
    [{ choice_ok_1: '' }, /aucune bonne réponse/],
    [{ choice_fr_2: '', choice_fr_4: '' }, /entre 2 et 10/],
    [{ text_fr: '   ' }, /texte vide/],
    [{ level: 'inconnu' }, /niveau inconnu/],
    [{ category: '999' }, /catégorie inconnue/],
    [{ category: 'abc' }, /catégorie inconnue/],
    [{ type: 'autre' }, /qcm.*free/],
    [{ type: 'free', answer: '' }, /answer/],
  ];
  for (const [extra, expected] of cases) {
    const res = await client.post('/content/new', qcmForm(csrf, extra));
    assert.equal(res.statusCode, 400, JSON.stringify(extra));
    assert.match(res.body, expected);
    assert.match(res.body, /value="Deux lettres\."/, 'la saisie est conservée');
  }
  assert.equal(count(db, 'questions'), 0);
  await app.close();
});

test('question : le contenu est échappé partout (liste, formulaire, champs)', async () => {
  const { app, client, csrf } = await console_();
  const evil = '"><script>alert(1)</script>';
  const created = await client.post(
    '/content/new',
    qcmForm(csrf, { text_fr: `</textarea>${evil}`, text_en: '', choice_fr_1: evil, hint_fr_1: evil }),
  );
  assert.equal(created.statusCode, 303);
  for (const url of [created.headers.location as string, '/content', '/content?q=script']) {
    const html = (await client.get(url)).body;
    assert.ok(!html.includes('<script>alert'), url);
    assert.ok(!html.includes('</textarea>"'), url);
    assert.ok(html.includes('&lt;script&gt;'), url);
  }
  const search = (await client.get(`/content?q=${encodeURIComponent(evil)}`)).body;
  assert.ok(!search.includes('<script>alert'), 'recherche réaffichée échappée');
  await app.close();
});

test('questions : paramètres de liste invalides refusés', async () => {
  const { app, client } = await console_();
  for (const query of ['category=abc', 'level=-1', 'page=0', "category=1%20OR%201=1", `q=${'x'.repeat(101)}`]) {
    assert.equal((await client.get(`/content?${query}`)).statusCode, 400, query);
  }
  for (const id of ['abc', '0', '1;x']) {
    assert.equal((await client.get(`/content/${id}`)).statusCode, 400, id);
  }
  assert.equal((await client.get('/content?category=&level=&q=')).statusCode, 200, 'filtres vides acceptés');
  assert.equal((await client.get('/content/4242')).statusCode, 404);
  await app.close();
});

test('questions : tableau de suivi par catégorie et niveau', async () => {
  const { app, client, csrf } = await console_();
  await client.upload('/content/import', { _csrf: csrf }, file(EXAMPLE));
  const html = (await client.get('/content')).body;
  assert.match(html, /<td>Conteneurs<\/td><td>1<\/td><td>2<\/td><td>0<\/td><td>0<\/td><td>0<\/td><td>1<\/td><td>4<\/td>/);
  await app.close();
});

// --- Catégories et niveaux ---

test('catégories : création, modification, suppression protégée', async () => {
  const { app, client, csrf, db } = await console_();
  const created = await client.post('/categories', { _csrf: csrf, slug: 'conteneurs', name_fr: 'Conteneurs', name_en: '', position: '9' });
  assert.equal(created.statusCode, 303);
  assert.equal((await client.post('/categories', { _csrf: csrf, slug: 'conteneurs', name_fr: 'Double', position: '10' })).statusCode, 400);
  assert.equal((await client.post('/categories', { _csrf: csrf, slug: 'Pas Bon', name_fr: 'X', position: '10' })).statusCode, 400);
  assert.equal((await client.post('/categories', { _csrf: csrf, slug: 'ok', name_fr: 'X', position: 'abc' })).statusCode, 400);
  assert.equal(count(db, 'categories'), 9);

  assert.equal((await client.post('/categories/9', { _csrf: csrf, action: 'save', name_fr: 'Boîtes', name_en: 'Boxes', position: '2' })).statusCode, 303);
  assert.equal(count(db, 'categories', "slug = 'conteneurs' AND name_en = 'Boxes' AND position = 2"), 1);

  await client.post('/content/new', qcmForm(csrf));
  const blocked = await client.post('/categories/1', { _csrf: csrf, action: 'delete' });
  assert.equal(blocked.statusCode, 400);
  assert.match(blocked.body, /des questions ou des exercices y sont rattachés/);
  assert.equal((await client.post('/categories/9', { _csrf: csrf, action: 'delete' })).statusCode, 303);
  assert.equal(count(db, 'categories'), 8);
  assert.equal((await client.get('/categories/9')).statusCode, 404);
  await app.close();
});

test('niveaux : création, modification, bornes, suppression protégée', async () => {
  const { app, client, csrf, db } = await console_();
  const form = { _csrf: csrf, slug: 'debutant', name_fr: 'Débutant', name_en: 'Beginner', rank: '10', multiplier: '0,5', max_hints: '3', seconds: '90' };
  assert.equal((await client.post('/levels', form)).statusCode, 303);
  assert.equal(count(db, 'levels', "slug = 'debutant' AND multiplier = 0.5"), 1, 'virgule décimale acceptée');
  for (const extra of [{ slug: 'x2', rank: '10' }, { slug: 'x3', rank: '11', multiplier: '-1' }, { slug: 'x4', rank: '11', max_hints: '6' }, { slug: 'x5', rank: '1e2' }, { slug: 'x6', rank: '11', seconds: '0' }]) {
    assert.equal((await client.post('/levels', { ...form, ...extra })).statusCode, 400, JSON.stringify(extra));
  }
  assert.equal(count(db, 'levels'), 6);

  const edit = { _csrf: csrf, action: 'save', name_fr: 'BAC', name_en: 'High school', rank: '1', multiplier: '1.25', max_hints: '2', seconds: '50' };
  assert.equal((await client.post('/levels/1', edit)).statusCode, 303);
  assert.equal(count(db, 'levels', "slug = 'bac' AND multiplier = 1.25 AND seconds_per_question = 50"), 1);
  assert.equal((await client.post('/levels/1', { ...edit, rank: '2' })).statusCode, 400, 'rang déjà pris');

  await client.post('/content/new', qcmForm(csrf));
  assert.equal((await client.post('/levels/1', { _csrf: csrf, action: 'delete' })).statusCode, 400);
  assert.equal((await client.post('/levels/6', { _csrf: csrf, action: 'delete' })).statusCode, 303);
  assert.equal(count(db, 'levels'), 5);
  await app.close();
});

test('contenu : toutes les pages exigent un compte admin', async () => {
  const db = freshDb();
  await addUser(db, 'root1', 'admin');
  const app = buildAdminApp(config, db);
  const visitor = new Client(app, lan);
  const token = await visitor.csrf();
  for (const url of ['/content', '/content/new', '/content/1', '/content/import', '/content/export', '/categories', '/categories/1', '/levels', '/levels/1']) {
    const res = await visitor.get(url);
    assert.equal(res.statusCode, 303, url);
    assert.equal(res.headers.location, '/login', url);
  }
  for (const url of ['/content/new', '/content/1', '/categories', '/categories/1', '/levels', '/levels/1']) {
    assert.equal((await visitor.post(url, { _csrf: token, action: 'delete' })).statusCode, 403, url);
  }
  assert.equal(count(db, 'categories'), 8);
  assert.equal(count(db, 'levels'), 5);
  await app.close();
});
