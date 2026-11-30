// Maxwell : explications « why » de départ (data/why), appliquées aux questions de départ.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { applyWhy, seedWhy, whyDir } from '../src/core/maxwell/seed-why.js';
import { HTML_PATTERN } from '../src/core/maxwell/engine.js';
import { seedQuestions } from '../src/core/seed-questions.js';
import { freshDb } from './helpers.js';

test('why de départ : chaque mauvaise réponse des 700 questions a son explication FR/EN', () => {
  const db = freshDb();
  seedQuestions(db);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM questions').get() as { n: number }).n, 700);
  const messages = seedWhy(db);
  assert.equal(messages.length, 7);
  for (const message of messages) assert.match(message, /^explications why [a-z]+\.yaml : [0-9]+ ajoutée\(s\), 0 ignorée\(s\)$/, message);
  const missing = db
    .prepare(
      `SELECT q.text_fr AS question, c.text_fr AS choice FROM choices c JOIN questions q ON q.id = c.question_id
       WHERE q.type = 'qcm' AND c.is_correct = 0 AND (c.why_fr = '' OR c.why_en = '')`,
    )
    .all();
  assert.deepEqual(missing, [], 'mauvaises réponses sans explication');
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM choices WHERE is_correct = 1 AND why_fr <> ''").get() as { n: number }).n, 0);
  const texts = db.prepare("SELECT why_fr, why_en FROM choices WHERE why_fr <> ''").all() as Array<{ why_fr: string; why_en: string }>;
  assert.ok(texts.length > 1700, `${texts.length} explications`);
  for (const { why_fr, why_en } of texts) {
    assert.ok(!HTML_PATTERN.test(why_fr) && !HTML_PATTERN.test(why_en), why_fr);
    assert.ok(why_fr.length <= 300 && why_en.length <= 300, why_fr);
  }
  // Une seule fois par fichier.
  assert.deepEqual(seedWhy(db), []);
  db.close();
});

test('why de départ : jamais écrasés, questions modifiées ignorées, fichier invalide refusé', () => {
  const db = freshDb();
  seedQuestions(db);
  const choice = db
    .prepare("SELECT c.id FROM choices c JOIN questions q ON q.id = c.question_id WHERE q.text_fr = 'Quelle commande affiche le chemin du dossier courant ?' AND c.text_fr = 'cd'")
    .get() as { id: number };
  db.prepare("UPDATE choices SET why_fr = 'Texte de l''admin', why_en = 'Admin text' WHERE id = ?").run(choice.id);
  db.prepare("UPDATE questions SET text_fr = 'Énoncé réécrit' WHERE text_fr = 'Quelle commande liste le contenu d''un dossier ?'").run();
  assert.equal(seedWhy(db).length, 7);
  const report = applyWhy(db, { category: 'fichiers', questions: [] });
  assert.deepEqual(report, { ok: true, errors: [], applied: 0, skipped: 0 });
  assert.deepEqual(db.prepare('SELECT why_fr FROM choices WHERE id = ?').get(choice.id), { why_fr: 'Texte de l\'admin' }, 'jamais écrasé');
  const other = db.prepare("SELECT why_fr FROM choices c JOIN questions q ON q.id = c.question_id WHERE q.text_fr = 'Énoncé réécrit' AND c.text_fr = 'cat'").get() as { why_fr: string };
  assert.equal(other.why_fr, '', 'question modifiée par l’admin : ignorée');
  assert.deepEqual(seedWhy(db), [], 'une seule fois');

  // Dossier de test : un fichier invalide est refusé sans poser de drapeau.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trainux-why-'));
  fs.writeFileSync(path.join(dir, 'piege.yaml'), 'category: fichiers\nquestions:\n  - text: Q\n    why:\n      - { choice: cd, fr: "<b>x</b>", en: x }\n');
  const db2 = freshDb();
  assert.match(seedWhy(db2, dir)[0] ?? '', /explications why piege\.yaml refusées : .*HTML refusé/);
  assert.match(seedWhy(db2, dir)[0] ?? '', /refusées/, 'réessayé au démarrage suivant');
  assert.match(applyWhy(db2, { category: 'x' }).errors[0] ?? '', /« category » et « questions » attendus/);
  fs.rmSync(dir, { recursive: true });
  assert.ok(fs.existsSync(whyDir()));
  db.close();
  db2.close();
});
