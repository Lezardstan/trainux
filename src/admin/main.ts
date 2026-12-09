import { autoBackupIfDue, ensureBackupDir } from '../core/backup.js';
import { importDirectory } from '../core/content-dir.js';
import { parseContent } from '../core/content.js';
import { seedChallengeLots } from '../core/daily-challenges.js';
import { seedExerciseLots, seedExercises } from '../core/exercises.js';
import { seedQuestions } from '../core/seed-questions.js';
import { seedWhy } from '../core/maxwell/seed-why.js';
import { getSettings } from '../core/settings.js';
import { startService } from '../core/start.js';
import { bootstrapAdmin } from '../core/users.js';
import { buildAdminApp } from './app.js';

const MESSAGES = {
  created:
    'premier compte admin créé. Retirez TRAINUX_ADMIN_PASSWORD du fichier de configuration.',
  exists: null,
  missing:
    'aucun compte admin. Définissez TRAINUX_ADMIN_USER et TRAINUX_ADMIN_PASSWORD puis relancez.',
  invalid_username: 'TRAINUX_ADMIN_USER invalide (3 à 32 caractères : lettres, chiffres, . _ -).',
  weak_password:
    'TRAINUX_ADMIN_PASSWORD refusé : 16 caractères minimum avec minuscule, majuscule, chiffre et caractère spécial.',
} as const;

const HOUR_MS = 60 * 60 * 1000;

await startService(
  'trainux-admin',
  buildAdminApp,
  (config) => config.adminPort,
  async (db, config) => {
    const messages: string[] = [];
    const result = await bootstrapAdmin(db);
    if (result === 'exists' && process.env['TRAINUX_ADMIN_PASSWORD']) {
      messages.push('un compte admin existe déjà : TRAINUX_ADMIN_PASSWORD est ignoré et peut être retiré.');
    }
    const message = MESSAGES[result];
    if (message !== null) messages.push(message);
    // Exercices de départ du Test live : chargés une seule fois.
    const seeded = seedExercises(db, parseContent);
    if (seeded !== null) messages.push(seeded);
    messages.push(...seedExerciseLots(db, parseContent));
    // Défis du jour livrés avec le site (data/defis/) : chaque fichier une seule fois.
    messages.push(...seedChallengeLots(db, parseContent));
    messages.push(...seedQuestions(db));
    // Explications « why » de Maxwell : après les questions, une seule fois par fichier.
    messages.push(...seedWhy(db));
    if (config.contentDir !== null) messages.push(...importDirectory(db, config.contentDir));
    return messages;
  },
  (db, config, app) => {
    const dir = config.backupDir;
    if (dir === null) return null;
    // Sauvegarde quotidienne : vérifiée au démarrage puis toutes les heures. Elle est faite
    // dès que la dernière sauvegarde automatique a plus de 24 h.
    const run = (): void => {
      try {
        ensureBackupDir(dir);
        const name = autoBackupIfDue(db, dir, getSettings(db).backup_keep);
        if (name !== null) app.log.info(`trainux-admin : sauvegarde automatique ${name}`);
      } catch (err) {
        app.log.error({ err }, 'trainux-admin : sauvegarde automatique impossible');
      }
    };
    run();
    const timer = setInterval(run, HOUR_MS);
    timer.unref();
    return timer;
  },
);
