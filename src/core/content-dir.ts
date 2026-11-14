// Import des fichiers d'un dossier au démarrage de la console (TRAINUX_CONTENT_DIR).
// Un fichier invalide est signalé et ignoré ; il ne bloque pas le démarrage.
// L'import met à jour les questions déjà présentes : relancer le service ne crée pas de doublon.

import fs from 'node:fs';
import path from 'node:path';
import { ContentError, importDocuments, LIMITS, parseContent } from './content.js';
import type { Db } from './db.js';
import { importExercises, isExerciseDocument } from './exercises.js';

const MAX_FILES = 100;
const EXTENSIONS = new Set(['.yaml', '.yml', '.json']);

/** Retourne une ligne de compte rendu par fichier. */
export function importDirectory(db: Db, dir: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [`dossier d'import illisible : ${dir}`];
  }
  // Fichiers ordinaires seulement : les liens symboliques et sous-dossiers sont ignorés.
  const files = entries
    .filter((entry) => entry.isFile() && EXTENSIONS.has(path.extname(entry.name).toLowerCase()))
    .map((entry) => entry.name)
    .sort()
    .slice(0, MAX_FILES);

  const messages: string[] = [];
  for (const name of files) {
    const file = path.join(dir, name);
    try {
      if (fs.statSync(file).size > LIMITS.fileBytes) throw new ContentError('fichier trop gros');
      const documents = parseContent(fs.readFileSync(file, 'utf8'));
      // Fichier d'exercices du Test live (clé « exercises ») : même dossier, autre contrôle.
      if (documents.every(isExerciseDocument)) {
        const result = importExercises(db, documents, { source: 'seed', dryRun: false });
        if (!result.ok) messages.push(`import de ${name} refusé (${result.errorCount} erreur(s)) : ${result.errors[0]}`);
        else if (result.created > 0) messages.push(`import de ${name} : ${result.created} exercice(s) créé(s)`);
        continue;
      }
      const report = importDocuments(db, documents, {
        source: 'seed',
        dryRun: false,
      });
      if (!report.ok) {
        messages.push(`import de ${name} refusé (${report.errorCount} erreur(s)) : ${report.errors[0]}`);
      } else if (report.questionsCreated > 0 || report.categoriesCreated > 0 || report.levelsCreated > 0) {
        messages.push(`import de ${name} : ${report.questionsCreated} question(s) créée(s)`);
      }
    } catch (err) {
      messages.push(`import de ${name} refusé : ${(err as Error).message}`);
    }
  }
  return messages;
}
