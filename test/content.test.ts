// Étape 4 : validation, import, export du contenu (fonctions).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { importDirectory } from '../src/core/content-dir.js';
import {
  ContentError,
  deleteQuestion,
  deleteTaxon,
  exportDocuments,
  getQuestion,
  importDocuments,
  listCategories,
  listLevels,
  listQuestions,
  parseContent,
  saveCategory,
  saveLevel,
  saveQuestion,
  toJson,
  toYaml,
  validateQuestion,
} from '../src/core/content.js';
import type { Db } from '../src/core/db.js';
import { MultipartError, parseMultipart, type UploadedFile } from '../src/core/multipart.js';
import { count, freshDb } from './helpers.js';

const EXAMPLE = fs.readFileSync(path.resolve(import.meta.dirname, '../../examples/import.yaml'), 'utf8');

const qcm = (extra: Record<string, unknown> = {}) => ({
  level: 'bac',
  type: 'qcm',
  text: { fr: 'Quelle commande liste les fichiers ?', en: 'Which command lists files?' },
  choices: [{ text: 'ls', correct: true }, { text: 'cd' }],
  ...extra,
});
const free = (extra: Record<string, unknown> = {}) => ({
  level: 'bac',
  type: 'free',
  text: 'Commande pour changer de dossier ?',
  answer: 'cd',
  ...extra,
});
const doc = (questions: unknown[], extra: Record<string, unknown> = {}) => ({
  category: { slug: 'fichiers' },
  questions,
  ...extra,
});
const run = (db: Db, documents: unknown[], dryRun = false) =>
  importDocuments(db, documents, { source: 'import', dryRun });

// --- Lecture du fichier ---

test('lecture : YAML, JSON, plusieurs documents, liste de documents', () => {
  assert.equal(parseContent('category: {slug: a}\nquestions: []').length, 1);
  assert.equal(parseContent('{"category": {"slug": "a"}, "questions": []}').length, 1);
  assert.equal(parseContent('a: 1\n---\nb: 2\n---\nc: 3').length, 3);
  assert.equal(parseContent('[{"a": 1}, {"b": 2}]').length, 2);
});

test('lecture : fichiers refusés', () => {
  const refused: Array<[string, string]> = [
    ['vide', ''],
    ['commentaires seuls', '# rien\n'],
    ['YAML invalide', 'a: [1, 2'],
    ['clé en double', 'a: 1\na: 2'],
    ['alias (fichier piégé)', 'a: &x [1, 2]\nb: *x'],
    ['bombe à alias', 'a: &a ["x","x"]\nb: &b [*a,*a]\nc: &c [*b,*b]\nd: [*c,*c]'],
    ['fusion', 'base: &b {k: 1}\nautre: {<<: *b}'],
    ['trop gros', `a: "${'x'.repeat(2 * 1024 * 1024)}"`],
    ['trop de documents', Array.from({ length: 51 }, (_, i) => `a: ${i}`).join('\n---\n')],
  ];
  for (const [label, text] of refused) {
    assert.throws(() => parseContent(text), ContentError, label);
  }
});

test('lecture : une étiquette YAML exotique ne crée jamais autre chose que du texte', () => {
  const [value] = parseContent('a: !!js/function "function () { return 1 }"\nb: !!python/object:os.system "id"') as [
    Record<string, unknown>,
  ];
  assert.equal(typeof value['a'], 'string');
  assert.equal(typeof value['b'], 'string');
});

// --- Validation d'une question ---

test('question valide : QCM et réponse libre, texte court ou bilingue', () => {
  const errors: string[] = [];
  const a = validateQuestion(qcm(), 'q', errors);
  const b = validateQuestion(free(), 'q', errors);
  assert.deepEqual(errors, []);
  assert.deepEqual(a?.choices[0], { text: { fr: 'ls', en: 'ls' }, correct: true });
  assert.equal(a?.choices[1]?.correct, false);
  assert.deepEqual(b?.text, { fr: 'Commande pour changer de dossier ?', en: 'Commande pour changer de dossier ?' });
  assert.equal(b?.enabled, true);
  const c = validateQuestion(free({ text: { fr: 'Seulement en français' } }), 'q', errors);
  assert.equal(c?.text.en, 'Seulement en français');
});

test('question invalide : chaque défaut est signalé avec son emplacement', () => {
  const cases: Array<[string, unknown, RegExp]> = [
    ['pas un objet', 'texte', /question invalide/],
    ['champ inconnu', qcm({ points: 100 }), /champ inconnu « points »/],
    ['__proto__', JSON.parse('{"level":"bac","type":"free","text":"x","answer":"y","__proto__":{"a":1}}'), /champ inconnu/],
    ['niveau absent', { ...qcm(), level: undefined }, /q\.level/],
    ['niveau mal formé', qcm({ level: 'BAC 2' }), /q\.level/],
    ['type inconnu', qcm({ type: 'vrai-faux' }), /q\.type/],
    ['énoncé absent', { ...qcm(), text: undefined }, /q\.text/],
    ['énoncé vide', qcm({ text: '   ' }), /texte vide/],
    ['énoncé nombre', qcm({ text: 42 }), /q\.text/],
    ['énoncé trop long', qcm({ text: 'x'.repeat(2001) }), /trop long/],
    ['caractère de contrôle', qcm({ text: 'a\u0000b' }), /caractère de contrôle/],
    ['langue inconnue', qcm({ text: { fr: 'a', de: 'b' } }), /champ inconnu « de »/],
    ['français manquant', qcm({ text: { en: 'a' } }), /q\.text\.fr/],
    ['une seule réponse', qcm({ choices: [{ text: 'ls', correct: true }] }), /entre 2 et 10/],
    ['onze réponses', qcm({ choices: Array.from({ length: 11 }, (_, i) => ({ text: `c${i}`, correct: i === 0 })) }), /entre 2 et 10/],
    ['aucune bonne réponse', qcm({ choices: [{ text: 'a' }, { text: 'b' }] }), /aucune bonne réponse/],
    ['que des bonnes réponses', qcm({ choices: [{ text: 'a', correct: true }, { text: 'b', correct: true }] }), /au moins une mauvaise/],
    ['réponses identiques', qcm({ choices: [{ text: 'a', correct: true }, { text: 'a' }] }), /identiques/],
    ['correct non booléen', qcm({ choices: [{ text: 'a', correct: 'oui' }, { text: 'b' }] }), /choices\[1\]\.correct/],
    ['réponse libre sur un QCM', qcm({ answer: 'ls' }), /interdit pour un QCM/],
    ['choix sur une réponse libre', free({ choices: [] }), /interdit pour une réponse libre/],
    ['réponse libre absente', { ...free(), answer: undefined }, /q\.answer/],
    ['réponse libre sur deux lignes', free({ answer: 'a\nb' }), /une seule ligne/],
    ['réponse libre trop longue', free({ answer: 'x'.repeat(201) }), /trop long/],
    ['trop d’indices', free({ hints: ['1', '2', '3', '4', '5', '6'] }), /5 indices au plus/],
    ['indice vide', free({ hints: [''] }), /hints\[1\]/],
    ['enabled non booléen', free({ enabled: 'non' }), /q\.enabled/],
  ];
  for (const [label, raw, expected] of cases) {
    const errors: string[] = [];
    assert.equal(validateQuestion(raw, 'q', errors), null, label);
    assert.ok(errors.some((error) => expected.test(error)), `${label} : ${errors.join(' | ')}`);
  }
});

test('le texte est gardé tel quel : chevrons, guillemets et sauts de ligne compris', () => {
  const errors: string[] = [];
  const text = 'Que fait : cat < in.txt > out.txt 2>&1 ?\n<script>alert("x")</script>';
  const question = validateQuestion(free({ text, answer: 'ls -l | grep "^d"' }), 'q', errors);
  assert.deepEqual(errors, []);
  assert.equal(question?.text.fr, text);
  assert.equal(question?.answer, 'ls -l | grep "^d"');
});

// --- Import ---

test('import du fichier d’exemple : catégorie, niveau et questions créés', () => {
  const db = freshDb();
  const report = run(db, parseContent(EXAMPLE));
  assert.deepEqual(
    [report.ok, report.categoriesCreated, report.levelsCreated, report.questionsCreated, report.questionsUpdated],
    [true, 1, 1, 4, 0],
  );
  assert.equal(count(db, 'questions', "source = 'import'"), 4);
  assert.equal(count(db, 'choices'), 8);
  assert.equal(count(db, 'choices', 'is_correct = 1'), 3);
  assert.equal(count(db, 'free_answers'), 2);
  assert.equal(count(db, 'hints'), 1);
  assert.equal(count(db, 'questions', 'enabled = 0'), 1);
  assert.equal(count(db, 'levels', "slug = 'debutant' AND rank = 10"), 1);
});

test('réimport : mise à jour, pas de doublon', () => {
  const db = freshDb();
  run(db, [doc([qcm(), free()])]);
  const changed = qcm({ choices: [{ text: 'ls', correct: true }, { text: 'pwd' }, { text: 'cd' }], hints: ['Deux lettres.'] });
  const report = run(db, [doc([changed, free()])]);
  assert.deepEqual([report.questionsCreated, report.questionsUpdated], [0, 2]);
  assert.equal(count(db, 'questions'), 2);
  assert.equal(count(db, 'choices'), 3);
  assert.equal(count(db, 'hints'), 1);
});

test('contrôle seul : rien n’est enregistré, mais le compte est juste', () => {
  const db = freshDb();
  const report = run(db, parseContent(EXAMPLE), true);
  assert.deepEqual([report.ok, report.dryRun, report.questionsCreated], [true, true, 4]);
  assert.equal(count(db, 'questions'), 0);
  assert.equal(count(db, 'categories'), 8);
  assert.equal(count(db, 'levels'), 5);
});

test('tout ou rien : une seule erreur annule tout l’import', () => {
  const db = freshDb();
  const documents = [
    { category: { slug: 'nouvelle', name: 'Nouvelle' }, questions: [qcm(), free()] },
    doc([free({ text: 'Autre question ?' }), qcm({ level: 'inconnu' })]),
  ];
  const report = run(db, documents);
  assert.equal(report.ok, false);
  assert.match(report.errors.join('\n'), /document 2\.questions\[2\]\.level : niveau inconnu « inconnu »/);
  assert.equal(count(db, 'questions'), 0);
  assert.equal(count(db, 'categories'), 8, 'la nouvelle catégorie n’est pas créée non plus');
});

test('import refusé : structure, catégorie et niveaux', () => {
  const db = freshDb();
  const cases: Array<[string, unknown, RegExp]> = [
    ['document texte', 'bonjour', /document invalide/],
    ['catégorie absente', { questions: [] }, /category/],
    ['champ inconnu', { ...doc([]), admin: true }, /champ inconnu « admin »/],
    ['questions non liste', { category: { slug: 'fichiers' }, questions: 'x' }, /questions/],
    ['catégorie nouvelle sans nom', { category: { slug: 'sans-nom' }, questions: [] }, /obligatoire pour une nouvelle catégorie/],
    ['identifiant de catégorie invalide', { category: { slug: '../etc' }, questions: [] }, /identifiant invalide/],
    ['niveau nouveau incomplet', doc([], { levels: [{ slug: 'neuf', rank: 9 }] }), /nouveau niveau « neuf »/],
    ['rang déjà pris', doc([], { levels: [{ slug: 'neuf', name: 'Neuf', rank: 1, multiplier: 1, max_hints: 1, seconds_per_question: 30 }] }), /rang 1 est déjà pris/],
    ['multiplicateur hors bornes', doc([], { levels: [{ slug: 'neuf', name: 'N', rank: 9, multiplier: 1e9, max_hints: 1, seconds_per_question: 30 }] }), /multiplier/],
    ['rang non entier', doc([], { levels: [{ slug: 'neuf', name: 'N', rank: 1.5, multiplier: 1, max_hints: 1, seconds_per_question: 30 }] }), /rank/],
  ];
  for (const [label, raw, expected] of cases) {
    const report = run(db, [raw]);
    assert.equal(report.ok, false, label);
    assert.match(report.errors.join('\n'), expected, label);
  }
  assert.equal(count(db, 'levels'), 5);
  assert.equal(count(db, 'categories'), 8);
});

test('import : un niveau existant n’est jamais modifié', () => {
  const db = freshDb();
  const report = run(db, [doc([qcm()], { levels: [{ slug: 'bac', multiplier: 99, rank: 50 }] })]);
  assert.equal(report.ok, true);
  assert.equal(count(db, 'levels', "slug = 'bac' AND multiplier = 1.0 AND rank = 1"), 1);
});

test('import : le nombre d’erreurs affichées est borné', () => {
  const db = freshDb();
  const report = run(db, [doc(Array.from({ length: 300 }, () => qcm({ type: 'x' })))]);
  assert.equal(report.errorCount, 300);
  assert.equal(report.errors.length, 50);
});

test('import : 2000 questions au plus par document', () => {
  const db = freshDb();
  const many = Array.from({ length: 2001 }, (_, i) => free({ text: `Question ${i} ?` }));
  assert.equal(run(db, [doc(many)]).ok, false);
  assert.equal(count(db, 'questions'), 0);
});

// --- Export ---

test('export puis réimport : contenu identique', () => {
  const source = freshDb();
  run(source, parseContent(EXAMPLE));
  run(source, [doc([qcm(), free({ hints: [{ fr: 'Deux lettres.', en: 'Two letters.' }], explanation: 'cd = change directory' })])]);

  for (const format of [toYaml, toJson]) {
    const exported = format(exportDocuments(source, null));
    const copy = freshDb();
    const report = run(copy, parseContent(exported));
    assert.equal(report.ok, true, report.errors.join('\n'));
    assert.equal(report.questionsCreated, 6);
    assert.equal(format(exportDocuments(copy, null)), exported);
  }
});

test('export : une catégorie seule, catégorie inconnue, texte identique écrit une fois', () => {
  const db = freshDb();
  run(db, [doc([qcm(), free()])]);
  const [only] = exportDocuments(db, 'fichiers') as [{ category: { slug: string }; questions: Array<Record<string, unknown>> }];
  assert.equal(only.category.slug, 'fichiers');
  assert.equal(only.questions.length, 2);
  assert.equal(only.questions[1]?.['text'], 'Commande pour changer de dossier ?');
  assert.deepEqual(only.questions[0]?.['text'], { fr: 'Quelle commande liste les fichiers ?', en: 'Which command lists files?' });
  assert.deepEqual(exportDocuments(db, 'inconnue'), []);
  assert.equal(exportDocuments(db, null).length, 8);
});

// --- Questions, catégories, niveaux (console) ---

test('question : création, modification, suppression', () => {
  const db = freshDb();
  const created = saveQuestion(db, 1, qcm(), null);
  assert.ok(created.ok);
  const stored = getQuestion(db, created.id);
  assert.equal(stored?.choices.length, 2);
  assert.equal(count(db, 'questions', "source = 'admin'"), 1);

  const updated = saveQuestion(db, 2, free({ level: 'expert' }), created.id);
  assert.ok(updated.ok);
  const after = getQuestion(db, created.id);
  assert.deepEqual([after?.type, after?.level, after?.categoryId, after?.choices.length, after?.answer], ['free', 'expert', 2, 0, 'cd']);
  assert.equal(count(db, 'choices'), 0);

  assert.deepEqual(saveQuestion(db, 1, qcm({ level: 'inconnu' }), null), { ok: false, errors: ['question.level : niveau inconnu'] });
  assert.deepEqual(saveQuestion(db, 999, qcm(), null), { ok: false, errors: ['catégorie inconnue'] });
  assert.equal(deleteQuestion(db, created.id), true);
  assert.equal(deleteQuestion(db, created.id), false);
  assert.equal(count(db, 'free_answers'), 0);
});

test('liste : filtres, et recherche où % et _ sont des caractères ordinaires', () => {
  const db = freshDb();
  run(db, [doc([free({ text: 'Que vaut 100% ?' }), free({ text: 'Fichier a_b ?' }), free({ text: 'Fichier axb ?' }), qcm({ level: 'expert' })])]);
  const search = (text: string) => listQuestions(db, { categoryId: null, levelId: null, search: text }, 1).items.length;
  assert.equal(search('%'), 1);
  assert.equal(search('a_b'), 1);
  assert.equal(search('fichier'), 3);
  assert.equal(search("' OR 1=1 --"), 0);
  assert.equal(listQuestions(db, { categoryId: 1, levelId: 5, search: null }, 1).items.length, 1);
  assert.equal(listQuestions(db, { categoryId: 2, levelId: null, search: null }, 1).items.length, 0);
});

test('catégories et niveaux : création, modification, suppression protégée', () => {
  const db = freshDb();
  assert.deepEqual(saveCategory(db, { slug: 'conteneurs', name: { fr: 'Conteneurs' }, position: 8 }, null), { ok: true });
  assert.equal(saveCategory(db, { slug: 'conteneurs', name: 'Double', position: 9 }, null).ok, false);
  assert.equal(saveCategory(db, { slug: 'Mauvais Slug', name: 'X', position: 9 }, null).ok, false);
  assert.equal(saveCategory(db, { slug: 'ok', name: '', position: 9 }, null).ok, false);
  assert.equal(saveCategory(db, { slug: 'ok', name: 'X', position: Number.NaN }, null).ok, false);
  const created = listCategories(db).find((c) => c.slug === 'conteneurs');
  assert.equal(created?.name_en, 'Conteneurs');
  assert.deepEqual(saveCategory(db, { slug: 'ignoré', name: { fr: 'Boîtes', en: 'Boxes' }, position: 1 }, created?.id ?? 0), { ok: true });
  assert.equal(listCategories(db).find((c) => c.id === created?.id)?.slug, 'conteneurs', 'identifiant inchangé');

  const level = { slug: 'neuf', name: 'Neuf', rank: 9, multiplier: 2.5, maxHints: 1, seconds: 40 };
  assert.deepEqual(saveLevel(db, level, null), { ok: true });
  assert.equal(saveLevel(db, { ...level, slug: 'autre' }, null).ok, false, 'rang déjà pris');
  assert.equal(saveLevel(db, { ...level, slug: 'autre', rank: 10, maxHints: 9 }, null).ok, false);
  assert.equal(listLevels(db).length, 6);

  run(db, [doc([qcm()])]);
  assert.equal(deleteTaxon(db, 'categories', 1).ok, false, 'catégorie utilisée');
  assert.equal(deleteTaxon(db, 'levels', 1).ok, false, 'niveau utilisé');
  assert.deepEqual(deleteTaxon(db, 'categories', created?.id ?? 0), { ok: true });
  assert.deepEqual(deleteTaxon(db, 'levels', listLevels(db).find((l) => l.slug === 'neuf')?.id ?? 0), { ok: true });
});

// --- Dossier d'import au démarrage ---

test('dossier d’import : fichiers valides importés, le reste signalé ou ignoré', () => {
  const db = freshDb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trainux-content-'));
  fs.writeFileSync(path.join(dir, '10-exemple.yaml'), EXAMPLE);
  fs.writeFileSync(path.join(dir, '20-casse.yaml'), 'category: [');
  fs.writeFileSync(path.join(dir, '30-invalide.json'), JSON.stringify(doc([qcm({ type: 'x' })])));
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'ignoré');
  fs.mkdirSync(path.join(dir, 'sous-dossier.yaml'));
  const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'trainux-out-')), 'secret.yaml');
  fs.writeFileSync(outside, JSON.stringify({ category: { slug: 'pirate', name: 'Pirate' }, questions: [] }));
  fs.symlinkSync(outside, path.join(dir, '40-lien.yaml'));

  const messages = importDirectory(db, dir);
  assert.equal(messages.length, 3);
  assert.match(messages[0] as string, /10-exemple\.yaml : 4 question/);
  assert.match(messages[1] as string, /20-casse\.yaml refusé/);
  assert.match(messages[2] as string, /30-invalide\.json refusé/);
  assert.equal(count(db, 'questions', "source = 'seed'"), 4);
  assert.equal(count(db, 'categories', "slug = 'pirate'"), 0, 'lien symbolique ignoré');

  const again = importDirectory(db, dir);
  assert.equal(again.length, 2, 'second passage : seuls les fichiers refusés sont signalés');
  assert.equal(count(db, 'questions'), 4);
  assert.match(importDirectory(db, path.join(dir, 'absent'))[0] as string, /illisible/);
});

// --- Formulaire avec fichier ---

const BOUNDARY = 'XtrainuxX';
const TYPE = `multipart/form-data; boundary=${BOUNDARY}`;
const part = (headers: string, content: string) => `--${BOUNDARY}\r\n${headers}\r\n\r\n${content}\r\n`;
const field = (name: string, value: string) => part(`Content-Disposition: form-data; name="${name}"`, value);
const END = `--${BOUNDARY}--\r\n`;

test('formulaire avec fichier : champs et fichier lus', () => {
  const body = Buffer.from(
    field('_csrf', 'jeton') +
      part('Content-Disposition: form-data; name="file"; filename="C:\\Users\\x\\..\\q é.yaml"\r\nContent-Type: text/yaml', 'a: 1\r\nb: é') +
      END,
  );
  const result = parseMultipart(body, TYPE);
  assert.equal(result['_csrf'], 'jeton');
  const file = result['file'] as UploadedFile;
  assert.equal(file.content, 'a: 1\r\nb: é');
  assert.equal(file.filename, 'q _.yaml', 'chemin retiré, caractères spéciaux remplacés');
  assert.equal(Object.getPrototypeOf(result), null);
});

test('formulaire avec fichier : contenus mal formés refusés', () => {
  const cases: Array<[string, Buffer | string, string]> = [
    ['délimiteur absent', field('a', '1') + END, 'multipart/form-data'],
    ['délimiteur invalide', field('a', '1') + END, 'multipart/form-data; boundary=<x>'],
    ['délimiteur trop long', field('a', '1') + END, `multipart/form-data; boundary=${'x'.repeat(71)}`],
    ['début invalide', `xx${field('a', '1')}${END}`, TYPE],
    ['pas de fin', field('a', '1'), TYPE],
    ['champ sans fin', `--${BOUNDARY}\r\nContent-Disposition: form-data; name="a"\r\n\r\n1`, TYPE],
    ['sans nom', part('Content-Disposition: form-data', '1') + END, TYPE],
    ['nom interdit', field('__proto__', '1') + END, TYPE],
    ['champ en double', field('a', '1') + field('a', '2') + END, TYPE],
    ['trop de champs', Array.from({ length: 21 }, (_, i) => field(`f${i}`, '1')).join('') + END, TYPE],
    ['en-tête démesuré', part(`Content-Disposition: form-data; name="a"\r\nX-Pad: ${'x'.repeat(3000)}`, '1') + END, TYPE],
    ['pas de l’UTF-8', Buffer.concat([Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="a"\r\n\r\n`), Buffer.from([0xff, 0xfe, 0xfd]), Buffer.from(`\r\n${END}`)]), TYPE],
  ];
  for (const [label, body, type] of cases) {
    assert.throws(() => parseMultipart(Buffer.from(body), type), MultipartError, label);
  }
});
