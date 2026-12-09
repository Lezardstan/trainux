// Outils communs aux commandes : lecture des options, mise en forme.

import type { Ctx } from '../shell.js';
import { FsError, type Inode } from '../vfs.js';

/**
 * Copie de ctx avec quelques champs changés. Pas de { ...ctx } : la copie lirait ctx.stdin,
 * qui vide l'entrée standard (celle d'une boucle « while read », par exemple).
 */
export function withCtx(ctx: Ctx, changes: Partial<Ctx>): Ctx {
  return Object.assign(Object.create(ctx) as Ctx, changes);
}

export interface Opts {
  has(letter: string): boolean;
  value(letter: string): string | undefined;
  values(letter: string): string[];
  /** Arguments qui ne sont pas des options. */
  readonly rest: string[];
}

/**
 * Lit les options d'une commande.
 * flags : lettres sans valeur ; valued : lettres suivies d'une valeur ;
 * long : options longues (« recursive » → « r »).
 * Une option inconnue est annoncée comme non gérée et la fonction retourne null.
 */
export function options(ctx: Ctx, flags: string, valued = '', long: Readonly<Record<string, string>> = {}): Opts | null {
  const seen = new Set<string>();
  const values = new Map<string, string[]>();
  const rest: string[] = [];
  const add = (letter: string, value: string): void => {
    values.set(letter, [...(values.get(letter) ?? []), value]);
    seen.add(letter);
  };
  for (let i = 0; i < ctx.args.length; i++) {
    const arg = ctx.args[i] as string;
    if (arg === '--') {
      rest.push(...ctx.args.slice(i + 1));
      break;
    }
    if (arg === '-' || !arg.startsWith('-')) {
      rest.push(arg);
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = arg.slice(2, eq === -1 ? undefined : eq);
      const letter = Object.hasOwn(long, name) ? long[name] : undefined;
      if (letter === undefined) {
        ctx.unsupportedOption(`--${name}`);
        return null;
      }
      if (valued.includes(letter)) {
        const value = eq === -1 ? ctx.args[++i] : arg.slice(eq + 1);
        if (value === undefined) {
          ctx.err(`${ctx.name}: option '--${name}' requires an argument\n`);
          return null;
        }
        add(letter, value);
      } else {
        seen.add(letter);
      }
      continue;
    }
    for (let j = 1; j < arg.length; j++) {
      const letter = arg[j] as string;
      if (valued.includes(letter)) {
        const value = j + 1 < arg.length ? arg.slice(j + 1) : ctx.args[++i];
        if (value === undefined) {
          ctx.err(`${ctx.name}: option requires an argument -- '${letter}'\n`);
          return null;
        }
        add(letter, value);
        break;
      }
      if (!flags.includes(letter)) {
        ctx.unsupportedOption(`-${letter}`);
        return null;
      }
      seen.add(letter);
    }
  }
  return {
    has: (letter) => seen.has(letter),
    value: (letter) => values.get(letter)?.at(-1),
    values: (letter) => values.get(letter) ?? [],
    rest,
  };
}

/** Lignes d'un texte, sans la ligne vide due au dernier retour à la ligne. */
export function lines(text: string): string[] {
  if (text === '') return [];
  return (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n');
}

export function joinPath(dir: string, name: string): string {
  return dir.endsWith('/') ? `${dir}${name}` : `${dir}/${name}`;
}

export function baseName(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  return trimmed === '' ? '/' : trimmed.slice(trimmed.lastIndexOf('/') + 1);
}

export function reason(error: unknown): string {
  return error instanceof FsError ? error.message : 'error';
}

export function sizeOf(inode: Inode): number {
  return inode.type === 'file' ? inode.content.length : inode.type === 'link' ? inode.target.length : inode.type === 'dir' ? 4096 : 0;
}

/** Droits au format de ls : drwxr-xr-x. */
export function modeString(inode: Inode): string {
  const type = inode.type === 'dir' ? 'd' : inode.type === 'link' ? 'l' : inode.type === 'dev' ? 'c' : '-';
  const m = inode.mode;
  const triplet = (shift: number, special: number, letter: string): string => {
    const x = (m >> shift) & 1;
    const s = (m & special) !== 0;
    return `${(m >> (shift + 2)) & 1 ? 'r' : '-'}${(m >> (shift + 1)) & 1 ? 'w' : '-'}${s ? (x ? letter : letter.toUpperCase()) : x ? 'x' : '-'}`;
  };
  return `${type}${triplet(6, 0o4000, 's')}${triplet(3, 0o2000, 's')}${triplet(0, 0o1000, 't')}`;
}

/** Taille lisible : 512, 1.5K, 2.0M. */
export function human(bytes: number): string {
  if (bytes < 1024) return String(bytes);
  const units = ['K', 'M', 'G', 'T'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value < 10 ? value.toFixed(1) : Math.ceil(value)}${units[unit]}`;
}

/** Nombre entier positif borné, ou null. */
export function toInt(text: string | undefined, max = 1_000_000): number | null {
  if (text === undefined || !/^\d{1,9}$/.test(text)) return null;
  const n = Number(text);
  return n <= max ? n : null;
}
