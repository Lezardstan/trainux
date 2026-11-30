// Explications « why » de départ : ce que Maxwell dit quand le joueur coche une mauvaise
// réponse d'un QCM. Un fichier par catégorie dans data/why/.
//
// Les questions de départ ne sont chargées qu'une fois : les why sont donc livrés à part et
// appliqués aux questions déjà en base. Chaque fichier est appliqué une seule fois (drapeau
// « why_seeded:<nom> »), et seulement aux réponses dont le why est vide : une explication
// écrite ou modifiée par l'admin n'est jamais écrasée. Une question modifiée ou supprimée
// entre-temps est simplement ignorée.
//
// Format :
//   category: fichiers
//   questions:
//     - text: Énoncé français exact de la question
//       why:
//         - { choice: texte français exact de la réponse, fr: ..., en: ... }

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isObject, parseContent, readText } from '../content.js';
import { now, type Db } from '../db.js';
import { HTML_PATTERN } from './engine.js';

const FILE = /^[a-z0-9][a-z0-9_-]{0,40}\.yaml$/;

export function whyDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../data/why');
}

export interface WhyReport {
  readonly ok: boolean;
  readonly errors: string[];
  /** Explications écrites en base. */
  readonly applied: number;
  /** Explications sans question ou réponse correspondante, ou déjà remplies. */
  readonly skipped: number;
}

interface WhyEntry {
  readonly text: string;
  readonly choice: string;
  readonly fr: string;
  readonly en: string;
}

/** Valide un document de why. Tout ou rien. */
export function validateWhy(raw: unknown, errors: string[]): { category: string; entries: WhyEntry[] } | null {
  if (!isObject(raw) || typeof raw['category'] !== 'string' || !Array.isArray(raw['questions'])) {
    errors.push('document : « category » et « questions » attendus');
    return null;
  }
  const entries: WhyEntry[] = [];
  raw['questions'].forEach((question, index) => {
    const at = `questions[${index + 1}]`;
    if (!isObject(question) || !Array.isArray(question['why'])) {
      errors.push(`${at} : { text, why: [...] } attendu`);
      return;
    }
    const text = readText(question['text'], `${at}.text`, 2000, errors);
    question['why'].forEach((item, n) => {
      const where = `${at}.why[${n + 1}]`;
      if (!isObject(item)) {
        errors.push(`${where} : { choice, fr, en } attendu`);
        return;
      }
      const choice = readText(typeof item['choice'] === 'number' ? String(item['choice']) : item['choice'], `${where}.choice`, 2000, errors);
      const fr = readText(item['fr'], `${where}.fr`, 2000, errors);
      const en = readText(item['en'], `${where}.en`, 2000, errors);
      if (fr === null || en === null || text === null || choice === null) return;
      if (HTML_PATTERN.test(fr) || HTML_PATTERN.test(en)) {
        errors.push(`${where} : HTML refusé (texte brut seulement)`);
        return;
      }
      entries.push({ text, choice, fr, en });
    });
  });
  return errors.length > 0 ? null : { category: raw['category'], entries };
}

/** Applique un document : remplit les why vides des réponses fausses correspondantes. */
export function applyWhy(db: Db, raw: unknown): WhyReport {
  const errors: string[] = [];
  const doc = validateWhy(raw, errors);
  if (doc === null) return { ok: false, errors: errors.slice(0, 50), applied: 0, skipped: 0 };
  let applied = 0;
  let skipped = 0;
  const update = db.prepare(
    `UPDATE choices SET why_fr = ?, why_en = ?
     WHERE is_correct = 0 AND why_fr = '' AND text_fr = ? AND question_id IN
       (SELECT q.id FROM questions q JOIN categories c ON c.id = q.category_id
        WHERE c.slug = ? AND q.type = 'qcm' AND q.text_fr = ?)`,
  );
  db.transaction(() => {
    for (const entry of doc.entries) {
      const changes = update.run(entry.fr, entry.en, entry.choice, doc.category, entry.text).changes;
      if (changes > 0) applied += changes;
      else skipped += 1;
    }
  }).immediate();
  return { ok: true, errors: [], applied, skipped };
}

/** Applique les fichiers pas encore appliqués (au démarrage de trainux-admin, après les questions). */
export function seedWhy(db: Db, dir: string = whyDir()): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((name) => FILE.test(name)).sort();
  } catch {
    return [];
  }
  const messages: string[] = [];
  for (const name of names) {
    const flag = `why_seeded:${name}`;
    if (db.prepare('SELECT 1 FROM settings WHERE key = ?').get(flag) !== undefined) continue;
    const file = path.join(dir, name);
    if (!fs.lstatSync(file).isFile()) continue;
    let documents: unknown[];
    try {
      documents = parseContent(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      messages.push(`explications why ${name} illisibles : ${(err as Error).message}`);
      continue;
    }
    const report = documents.length === 1 ? applyWhy(db, documents[0]) : { ok: false, errors: ['un seul document attendu'], applied: 0, skipped: 0 };
    if (!report.ok) {
      messages.push(`explications why ${name} refusées : ${report.errors[0] ?? ''}`);
      continue;
    }
    db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run(flag, '1', now());
    messages.push(`explications why ${name} : ${report.applied} ajoutée(s), ${report.skipped} ignorée(s)`);
  }
  return messages;
}
