// Console admin : paramètres du jeu.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { audit } from '../core/audit.js';
import type { Db } from '../core/db.js';
import { getSettings, saveSettings, SETTING_KEYS, SETTING_SPECS } from '../core/settings.js';
import type { Views } from '../core/views.js';

export function registerSettingsRoutes(app: FastifyInstance, db: Db, views: Views): void {
  const page = (request: FastifyRequest, errors: string[], saved: boolean) => {
    const settings = getSettings(db);
    return {
      title: 'Paramètres',
      csrf: request.session?.data.csrf ?? '',
      errors,
      saved,
      fields: SETTING_KEYS.map((key) => ({
        key,
        label: SETTING_SPECS[key].label,
        min: SETTING_SPECS[key].min,
        max: SETTING_SPECS[key].max,
        value: settings[key],
      })),
    };
  };

  app.get('/settings', (request, reply) => views.send(reply, 'admin/settings', page(request, [], false)));

  app.post('/settings', (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const values: Record<string, number> = {};
    for (const key of SETTING_KEYS) {
      const raw = body[key];
      // Un champ absent ou non numérique est transmis tel quel pour être refusé avec un message.
      values[key] = typeof raw === 'string' && /^[0-9]{1,4}$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN;
    }
    const errors = saveSettings(db, values);
    if (errors.length > 0) return views.send(reply.code(400), 'admin/settings', page(request, errors, false));
    audit(db, {
      scope: 'admin',
      action: 'settings_updated',
      actorId: request.user?.id ?? null,
      actorName: request.user?.username ?? null,
      ip: request.ip,
      detail: SETTING_KEYS.map((key) => `${key}=${values[key]}`).join(' '),
    });
    return views.send(reply, 'admin/settings', page(request, [], true));
  });
}
