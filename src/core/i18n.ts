// Traductions de l'interface. Les textes sont dans locales/fr.json et locales/en.json,
// lus une fois au démarrage. Une clé absente est affichée telle quelle (et signalée par les tests).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type Locale = 'fr' | 'en';
export type Vars = Readonly<Record<string, string | number>>;
export type Translate = (key: string, vars?: Vars) => string;

export const LOCALES: readonly Locale[] = ['fr', 'en'];

export function isLocale(value: unknown): value is Locale {
  return value === 'fr' || value === 'en';
}

/** Dossier locales/ à la racine du projet (depuis dist/src/core/). */
export function defaultLocalesDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../locales');
}

export type Catalogs = Readonly<Record<Locale, ReadonlyMap<string, string>>>;

export function loadCatalogs(dir: string = defaultLocalesDir()): Catalogs {
  const load = (locale: Locale): Map<string, string> => {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, `${locale}.json`), 'utf8')) as unknown;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new Error(`Traductions : ${locale}.json doit contenir un objet clé/texte`);
    }
    const catalog = new Map<string, string>();
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value !== 'string') throw new Error(`Traductions : ${locale}.json, clé ${key} : texte attendu`);
      catalog.set(key, value);
    }
    return catalog;
  };
  return { fr: load('fr'), en: load('en') };
}

/**
 * Fonction de traduction pour une langue. Les variables s'écrivent {nom} dans le texte.
 * Le résultat est du texte brut : il est échappé par le gabarit au moment de l'affichage.
 */
export function translator(catalogs: Catalogs, locale: Locale): Translate {
  const catalog = catalogs[locale];
  return (key, vars) => {
    const text = catalog.get(key) ?? catalogs.fr.get(key) ?? key;
    if (vars === undefined) return text;
    return text.replace(/\{([a-z]+)\}/g, (match, name: string) =>
      Object.hasOwn(vars, name) ? String(vars[name]) : match,
    );
  };
}
