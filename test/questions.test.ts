// Étape 10 : questions de départ du quizz (data/questions/*.yaml) et leur chargement.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parseContent, toYaml } from '../src/core/content.js';
import { questionsDir, seedQuestions } from '../src/core/seed-questions.js';
import { count, freshDb } from './helpers.js';

interface RawQuestion {
  level: string;
  type: 'qcm' | 'free';
  text: string | { fr: string; en: string };
  choices?: Array<{ text: string | { fr: string; en: string }; correct?: boolean }>;
  answer?: string;
  hints?: unknown[];
  explanation?: string | { fr: string; en: string };
}

const LEVELS = ['bac', 'bac+2', 'bac+3', 'pro', 'expert'];
const MAX_HINTS: Record<string, number> = { bac: 3, 'bac+2': 2, 'bac+3': 2, pro: 1, expert: 0 };
const files = fs.readdirSync(questionsDir()).filter((name) => name.endsWith('.yaml')).sort();
const fr = (value: RawQuestion['text']): string => (typeof value === 'string' ? value : value.fr);
const en = (value: RawQuestion['text']): string => (typeof value === 'string' ? value : value.en);

test('questions de départ : au moins un lot présent', () => {
  assert.ok(files.length >= 1);
});

for (const name of files) {
  test(`questions de départ : contenu de ${name}`, () => {
    const [doc] = parseContent(fs.readFileSync(path.join(questionsDir(), name), 'utf8')) as Array<{ category: { slug: string }; questions: RawQuestion[] }>;
    assert.ok(doc !== undefined);
    assert.equal(`${doc.category.slug}.yaml`, name, 'un fichier par catégorie, nommé comme elle');
    const questions = doc.questions;
    // 100 questions, 20 par niveau.
    assert.equal(questions.length, 100);
    for (const level of LEVELS) assert.equal(questions.filter((q) => q.level === level).length, 20, level);
    for (const [index, q] of questions.entries()) {
      const where = `${name} question ${index + 1} (${fr(q.text).slice(0, 50)})`;
      // Deux langues réellement traduites, explication présente dans les deux.
      assert.ok(typeof q.text === 'object' && q.text.fr !== q.text.en, `${where} : texte non traduit`);
      assert.ok(q.explanation !== undefined && typeof q.explanation === 'object' && q.explanation.fr !== '' && q.explanation.en !== '', `${where} : explication`);
      // Pas plus d'indices que le niveau n'en autorise (ils ne seraient jamais montrés).
      assert.ok((q.hints ?? []).length <= (MAX_HINTS[q.level] ?? 0), `${where} : trop d'indices pour le niveau`);
      // Expert : chrono de 20 s, énoncé court.
      if (q.level === 'expert') assert.ok(fr(q.text).length <= 120, `${where} : énoncé trop long pour 20 s`);
      if (q.type === 'free') {
        // Réponse libre comparée à l'identique : un seul mot, sans espace ni majuscule ambiguë.
        assert.match(q.answer ?? '', /^[^\s]{1,40}$/, `${where} : réponse libre en un seul mot`);
      } else {
        const good = (q.choices ?? []).filter((choice) => choice.correct === true).length;
        const announced = /\((\d) réponses\)/.exec(fr(q.text));
        if (good > 1) assert.equal(Number(announced?.[1]), good, `${where} : nombre de bonnes réponses à annoncer`);
        else assert.equal(announced, null, `${where} : annonce de plusieurs réponses en trop`);
        if (announced !== null) assert.match(en(q.text), new RegExp(`\\(${good} answers\\)`), `${where} : annonce en anglais`);
      }
    }
  });
}

test('questions de départ : aucun énoncé en double entre les lots', () => {
  const seen = new Map<string, string>();
  for (const name of files) {
    const [doc] = parseContent(fs.readFileSync(path.join(questionsDir(), name), 'utf8')) as Array<{ questions: RawQuestion[] }>;
    for (const q of doc?.questions ?? []) {
      const key = fr(q.text).toLowerCase();
      assert.ok(!seen.has(key), `« ${fr(q.text)} » dans ${name} et ${seen.get(key)}`);
      seen.set(key, name);
    }
  }
});

test('chargement : une seule fois par fichier, sans retour après suppression', () => {
  const db = freshDb();
  const first = seedQuestions(db);
  assert.equal(first.length, files.length);
  for (const message of first) assert.match(message, /^questions de départ [a-z0-9_-]+\.yaml : 100 créée\(s\), 0 mise\(s\) à jour$/);
  assert.equal(count(db, 'questions'), 100 * files.length);
  assert.deepEqual(seedQuestions(db), []);
  db.prepare('DELETE FROM questions').run();
  assert.deepEqual(seedQuestions(db), []);
  assert.equal(count(db, 'questions'), 0);
  db.close();
});

test('chargement : nouveau lot ajouté plus tard, fichier invalide, lien symbolique', () => {
  const db = freshDb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trainux-questions-'));
  const batch = (slug: string, text: string) =>
    toYaml([{ category: { slug }, questions: [{ level: 'bac', type: 'free', text: { fr: text, en: `${text} (en)` }, answer: 'ls' }] }]);
  fs.writeFileSync(path.join(dir, 'fichiers.yaml'), batch('fichiers', 'Premier lot'));
  assert.deepEqual(seedQuestions(db, dir), ['questions de départ fichiers.yaml : 1 créée(s), 0 mise(s) à jour']);
  // Lot suivant livré avec une mise à jour : chargé à son tour, le premier n'est pas relu.
  fs.writeFileSync(path.join(dir, 'droits.yaml'), batch('droits', 'Deuxième lot'));
  assert.deepEqual(seedQuestions(db, dir), ['questions de départ droits.yaml : 1 créée(s), 0 mise(s) à jour']);
  // Fichier invalide : signalé, rien d'enregistré, réessayé au démarrage suivant.
  fs.writeFileSync(path.join(dir, 'reseau.yaml'), 'category: { slug: reseau }\nquestions:\n  - level: bac\n');
  const refused = seedQuestions(db, dir);
  assert.match(refused[0] ?? '', /^questions de départ reseau\.yaml refusées \(\d+ erreur\(s\)\)/);
  assert.equal(seedQuestions(db, dir).length, 1);
  fs.writeFileSync(path.join(dir, 'reseau.yaml'), 'a: [1');
  assert.match(seedQuestions(db, dir)[0] ?? '', /illisibles/);
  fs.rmSync(path.join(dir, 'reseau.yaml'));
  // Lien symbolique et noms inattendus : ignorés.
  fs.symlinkSync(path.join(dir, 'fichiers.yaml'), path.join(dir, 'texte.yaml'));
  fs.writeFileSync(path.join(dir, 'Notes.YAML'), batch('texte', 'Ignoré'));
  fs.writeFileSync(path.join(dir, 'lisez-moi.txt'), 'texte');
  assert.deepEqual(seedQuestions(db, dir), []);
  assert.equal(count(db, 'questions'), 2);
  assert.deepEqual(seedQuestions(db, path.join(dir, 'absent')), []);
  fs.rmSync(dir, { recursive: true });
  db.close();
});
