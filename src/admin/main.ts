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

await startService(
  'trainux-admin',
  buildAdminApp,
  (config) => config.adminPort,
  async (db) => {
    const result = await bootstrapAdmin(db);
    if (result === 'exists' && process.env['TRAINUX_ADMIN_PASSWORD']) {
      return 'un compte admin existe déjà : TRAINUX_ADMIN_PASSWORD est ignoré et peut être retiré.';
    }
    return MESSAGES[result];
  },
);
