// Fichiers statiques (scripts, feuilles de style, images).
// Les fichiers du dossier public/ sont lus une fois au démarrage et gardés en mémoire.
// Une requête ne touche donc jamais le disque : aucun chemin fourni par le client n'est
// utilisé pour ouvrir un fichier.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';

const TYPES: Readonly<Record<string, string>> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};
const NAME = /^[a-z0-9][a-z0-9._-]{0,60}$/;
const MAX_BYTES = 512 * 1024;

export const STATIC_ROUTE = '/static/:name';

/** Dossier public/ à la racine du projet (depuis dist/src/core/). */
export function defaultPublicDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../public');
}

export function registerStatic(app: FastifyInstance, dir: string = defaultPublicDir()): void {
  const files = new Map<string, { type: string; content: Buffer }>();
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const type = TYPES[path.extname(entry.name)];
    // Fichiers ordinaires seulement, au nom simple et d'un type connu.
    if (!entry.isFile() || type === undefined || !NAME.test(entry.name)) continue;
    const content = fs.readFileSync(path.join(dir, entry.name));
    if (content.length <= MAX_BYTES) files.set(entry.name, { type, content });
  }

  app.get<{ Params: { name: string } }>(STATIC_ROUTE, (request, reply) => {
    const file = files.get(request.params.name);
    if (file === undefined) return reply.code(404).send({ error: 'Page introuvable' });
    return reply.header('Cache-Control', 'public, max-age=3600').type(file.type).send(file.content);
  });
}
