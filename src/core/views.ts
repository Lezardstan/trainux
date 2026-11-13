// Rendu des pages HTML avec Eta. Toute valeur affichée avec <%= %> est échappée.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Eta } from 'eta';
import type { FastifyReply } from 'fastify';
import type { Config } from './config.js';

export type ViewData = Record<string, unknown>;

export interface Views {
  /** Rend la page dans le gabarit commun et l'envoie. */
  send(reply: FastifyReply, name: string, data: ViewData): FastifyReply;
}

/** Dossier views/ à la racine du projet (depuis dist/src/core/). */
export function defaultViewsDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../views');
}

export function createViews(config: Config, dir: string = defaultViewsDir()): Views {
  const eta = new Eta({
    views: dir,
    autoEscape: true,
    cache: config.env === 'production',
  });
  return {
    send(reply, name, data) {
      const body = eta.render(name, data);
      const html = eta.render('layout', { title: 'Trainux', ...data, body });
      return reply.type('text/html; charset=utf-8').send(html);
    },
  };
}
