// Fichiers statiques (scripts, feuilles de style, images).
// Les fichiers du dossier public/ sont lus une fois au démarrage et gardés en mémoire.
// Une requête ne touche donc jamais le disque : aucun chemin fourni par le client n'est
// utilisé pour ouvrir un fichier.

import { createHash } from 'node:crypto';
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

interface StaticFile {
  readonly type: string;
  readonly content: Buffer;
  readonly etag: string;
}

export interface StaticSet {
  readonly files: ReadonlyMap<string, StaticFile>;
  /**
   * Empreinte de l'ensemble des fichiers. Elle est ajoutée aux adresses dans les pages
   * (« /static/site.css?v=... ») : dès qu'un fichier change, l'adresse change, et le
   * navigateur ne peut pas réutiliser une ancienne copie.
   */
  readonly version: string;
}

const loaded = new Map<string, StaticSet>();

export function loadStatic(dir: string = defaultPublicDir()): StaticSet {
  const cached = loaded.get(dir);
  if (cached !== undefined) return cached;
  const files = new Map<string, StaticFile>();
  const all = createHash('sha256');
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const type = TYPES[path.extname(entry.name)];
    // Fichiers ordinaires seulement, au nom simple et d'un type connu.
    if (!entry.isFile() || type === undefined || !NAME.test(entry.name)) continue;
    const content = fs.readFileSync(path.join(dir, entry.name));
    if (content.length > MAX_BYTES) continue;
    const digest = createHash('sha256').update(content).digest('hex');
    files.set(entry.name, { type, content, etag: `"${digest.slice(0, 32)}"` });
    all.update(entry.name).update(digest);
  }
  const set = { files, version: all.digest('hex').slice(0, 12) };
  loaded.set(dir, set);
  return set;
}

export function registerStatic(app: FastifyInstance, dir: string = defaultPublicDir()): void {
  const { files } = loadStatic(dir);

  app.get<{ Params: { name: string } }>(STATIC_ROUTE, (request, reply) => {
    const file = files.get(request.params.name);
    if (file === undefined) return reply.code(404).send({ error: 'Page introuvable' });
    // « no-cache » : le navigateur peut garder le fichier, mais doit vérifier à chaque fois
    // qu'il est toujours à jour (réponse 304, sans contenu, s'il l'est).
    void reply.header('Cache-Control', 'no-cache').header('ETag', file.etag);
    if (request.headers['if-none-match'] === file.etag) return reply.code(304).send();
    return reply.type(file.type).send(file.content);
  });
}
