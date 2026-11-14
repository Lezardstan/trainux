// Questions de départ du quizz : un fichier par catégorie dans data/questions/.
//
// Chaque fichier est importé une seule fois, au premier démarrage de trainux-admin qui le
// trouve (drapeau « questions_seeded:<nom> » dans la table settings). Un nouveau lot livré
// avec une mise à jour est donc chargé à son tour. Ensuite l'admin est libre de modifier ou
// supprimer ces questions : elles ne reviennent pas au redémarrage.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { importDocuments, parseContent } from './content.js';
import type { Db } from './db.js';

const FILE = /^[a-z0-9][a-z0-9_-]{0,40}\.yaml$/;

export function questionsDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../data/questions');
}

/** Importe les fichiers pas encore chargés. Retourne un message par fichier traité. */
export function seedQuestions(db: Db, dir: string = questionsDir()): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((name) => FILE.test(name)).sort();
  } catch {
    return [];
  }
  const messages: string[] = [];
  for (const name of names) {
    const flag = `questions_seeded:${name}`;
    if (db.prepare('SELECT 1 FROM settings WHERE key = ?').get(flag) !== undefined) continue;
    const file = path.join(dir, name);
    // Fichier ordinaire seulement : un lien symbolique déposé là est ignoré.
    if (!fs.lstatSync(file).isFile()) continue;
    let report;
    try {
      report = importDocuments(db, parseContent(fs.readFileSync(file, 'utf8')), { source: 'seed', dryRun: false });
    } catch (err) {
      messages.push(`questions de départ ${name} illisibles : ${(err as Error).message}`);
      continue;
    }
    if (!report.ok) {
      messages.push(`questions de départ ${name} refusées (${report.errorCount} erreur(s)) : ${report.errors[0] ?? ''}`);
      continue;
    }
    db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run(flag, '1', Date.now());
    messages.push(`questions de départ ${name} : ${report.questionsCreated} créée(s), ${report.questionsUpdated} mise(s) à jour`);
  }
  return messages;
}
