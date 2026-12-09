// Exercices du terminal simulé : état de départ et conditions de réussite.
//
// Un exercice est une description (données), jamais du code : l'état de départ liste des
// fichiers, comptes et services à créer ; les conditions décrivent l'état final attendu.
// Le joueur réussit quand toutes les conditions sont vraies après une de ses commandes.

import type { CommandDef, RunResult, ShellLimits, ShellLocale } from './shell.js';
import { DEFAULT_SHELL_LIMITS, Shell } from './shell.js';
import { Regex, RegexBudget, RegexBudgetError } from './regex.js';
import { findService, spawn, startService, stopService } from './system.js';
import { createBaseSystem, DEFAULT_LIMITS, PLAYER, syncAccountFiles, type FsLimits, type Inode, type Vfs } from './vfs.js';

export interface SetupFile {
  path: string;
  /** Un seul des trois : contenu de fichier, dossier, ou cible de lien symbolique. */
  content?: string;
  dir?: true;
  link?: string;
  mode?: number;
  owner?: string;
  group?: string;
}

export interface SetupUser {
  name: string;
  groups: string[];
  home: boolean;
  shell: string;
}

export interface SetupService {
  name: string;
  active?: boolean;
  enabled?: boolean;
  description?: string;
  port?: number;
}

export interface Setup {
  cwd: string | null;
  hostname: string | null;
  groups: string[];
  users: SetupUser[];
  files: SetupFile[];
  services: SetupService[];
  processes: Array<{ command: string; user: string }>;
}

export const EMPTY_SETUP: Setup = { cwd: null, hostname: null, groups: [], users: [], files: [], services: [], processes: [] };

/** Comparaison de texte : une seule des clés est renseignée. */
export interface TextMatch {
  equals?: string;
  contains?: string;
  not_contains?: string;
  /** Expression régulière étendue ; vraie si une ligne au moins correspond. */
  matches?: string;
}

export type Check = { label?: { fr: string; en: string } } & (
  | { type: 'exists'; path: string; kind?: 'file' | 'dir' | 'link' }
  | { type: 'absent'; path: string }
  | ({ type: 'content'; path: string } & TextMatch)
  | { type: 'mode'; path: string; mode: number }
  | { type: 'owner'; path: string; owner?: string; group?: string }
  | { type: 'link'; path: string; target: string }
  | { type: 'same_file'; path: string; other: string }
  | { type: 'user'; name: string; exists?: boolean; group?: string; groups?: string[]; not_groups?: string[]; shell?: string; home?: string; locked?: boolean }
  | { type: 'group'; name: string; exists?: boolean }
  | { type: 'service'; name: string; active?: boolean; enabled?: boolean }
  | { type: 'process'; command: string; running: boolean }
  | { type: 'hostname'; equals: string }
  | { type: 'cwd'; path: string }
  /** Porte sur la dernière ligne tapée : ce qu'elle a affiché, et la commande utilisée. */
  | ({ type: 'output'; command?: string } & TextMatch)
);

export const CHECK_TYPES = ['exists', 'absent', 'content', 'mode', 'owner', 'link', 'same_file', 'user', 'group', 'service', 'process', 'hostname', 'cwd', 'output'] as const;

/** Crée le terminal d'un exercice : système de base, puis état de départ. Lève une erreur si l'état est incohérent. */
export function buildShell(
  setup: Setup,
  commands: ReadonlyMap<string, CommandDef>,
  locale: ShellLocale,
  limits: ShellLimits = DEFAULT_SHELL_LIMITS,
  fsLimits: FsLimits = DEFAULT_LIMITS,
  options: { scripting?: boolean } = {},
): Shell {
  const fs = createBaseSystem(fsLimits);
  const root = fs.actorFor('root');
  const mkdirs = (path: string): void => {
    let current = '';
    for (const part of path.split('/').filter((p) => p !== '')) {
      current += `/${part}`;
      if (fs.exists(root, '/', current)) continue;
      fs.mkdir(root, '/', current);
      // Un dossier créé implicitement dans le dossier du joueur lui appartient, comme le reste
      // de ce dossier : sinon il ne pourrait rien y déplacer ni supprimer.
      if (current.startsWith(`/home/${PLAYER}/`)) fs.chown(root, '/', current, PLAYER, PLAYER);
    }
  };

  for (const group of setup.groups) {
    if (!fs.groups.has(group)) fs.groups.set(group, Math.max(999, ...fs.groups.values()) + 1);
  }
  const homes: Array<{ path: string; owner: string }> = [];
  for (const user of setup.users) {
    if (fs.users.has(user.name)) throw new Error(`compte « ${user.name} » déjà présent`);
    for (const group of user.groups) if (!fs.groups.has(group)) throw new Error(`groupe « ${group} » inconnu pour ${user.name}`);
    const uid = Math.max(999, ...[...fs.users.values()].map((u) => u.uid)) + 1;
    if (!fs.groups.has(user.name)) fs.groups.set(user.name, [...fs.groups.values()].includes(uid) ? Math.max(999, ...fs.groups.values()) + 1 : uid);
    fs.users.set(user.name, { name: user.name, uid, group: user.name, groups: [...user.groups], home: `/home/${user.name}`, shell: user.shell });
    if (user.home) homes.push({ path: `/home/${user.name}`, owner: user.name });
  }
  for (const home of homes) {
    fs.mkdir(root, '/', home.path, 0o700);
    fs.chown(root, '/', home.path, home.owner, home.owner);
  }
  if (setup.groups.length > 0 || setup.users.length > 0) syncAccountFiles(fs);

  for (const file of setup.files) {
    const slash = file.path.lastIndexOf('/');
    mkdirs(file.path.slice(0, slash));
    // Par défaut, ce qui est dans le dossier du joueur lui appartient ; le reste est à root.
    const mine = file.path.startsWith(`/home/${PLAYER}/`);
    const owner = file.owner ?? (mine ? PLAYER : 'root');
    const group = file.group ?? (fs.groups.has(owner) ? owner : 'root');
    if (!fs.users.has(owner)) throw new Error(`${file.path} : propriétaire « ${owner} » inconnu`);
    if (!fs.groups.has(group)) throw new Error(`${file.path} : groupe « ${group} » inconnu`);
    if (file.link !== undefined) {
      fs.symlink(root, '/', file.link, file.path);
      continue; // les droits d'un lien ne comptent pas
    }
    if (file.dir === true) {
      if (!fs.exists(root, '/', file.path)) fs.mkdir(root, '/', file.path);
    } else {
      fs.writeFile(root, '/', file.path, file.content ?? '');
    }
    fs.chown(root, '/', file.path, owner, group);
    fs.chmod(root, '/', file.path, file.mode ?? (file.dir === true ? 0o755 : 0o644));
  }

  const shell = new Shell(fs, commands, locale, limits, undefined, options);
  const sys = shell.sys;
  if (setup.hostname !== null) {
    sys.hostname = setup.hostname;
    shell.env.set('HOSTNAME', setup.hostname);
    fs.writeFile(root, '/', '/etc/hostname', `${setup.hostname}\n`);
  }
  // Un compte créé pour l'exercice a un mot de passe défini (non verrouillé).
  for (const user of setup.users) sys.shadow.push([user.name, 'P']);
  for (const item of setup.services) {
    let service = findService(sys, item.name);
    if (service === undefined) {
      if (item.description === undefined) throw new Error(`service « ${item.name} » inconnu : description obligatoire pour le créer`);
      service = {
        name: item.name,
        description: item.description,
        active: false,
        enabled: false,
        command: `/usr/sbin/${item.name}`,
        user: 'root',
        ...(item.port === undefined ? {} : { port: item.port }),
      };
      sys.services.push(service);
    }
    if (item.enabled !== undefined) service.enabled = item.enabled;
    if (item.active === true) startService(sys, service, fs.clock - 1800);
    if (item.active === false) stopService(sys, service, fs.clock - 1800);
  }
  for (const proc of setup.processes) {
    if (!fs.users.has(proc.user)) throw new Error(`processus : compte « ${proc.user} » inconnu`);
    spawn(sys, { ppid: 1, user: proc.user, tty: '?', command: proc.command });
  }
  if (setup.cwd !== null) {
    const failure = shell.changeDirectory(setup.cwd);
    if (failure !== null) throw new Error(`cwd ${setup.cwd} : ${failure}`);
    shell.env.delete('OLDPWD');
  }
  return shell;
}

function lookup(fs: Vfs, path: string, follow: boolean): Inode | null {
  try {
    return fs.resolve(fs.actorFor('root'), '/', path, follow);
  } catch {
    return null;
  }
}

const tidy = (text: string): string => text.replace(/\s+$/, '');

function textMatches(match: TextMatch, text: string): boolean {
  if (match.equals !== undefined) return tidy(text) === tidy(match.equals);
  if (match.contains !== undefined) return text.includes(match.contains);
  if (match.not_contains !== undefined) return !text.includes(match.not_contains);
  if (match.matches !== undefined) {
    try {
      const regex = Regex.compile(match.matches, { extended: true }, new RegexBudget(200_000));
      return tidy(text).split('\n').some((line) => regex.test(line));
    } catch (error) {
      if (error instanceof RegexBudgetError) return false;
      throw error;
    }
  }
  return false;
}

/** Vrai si la condition est remplie. last : résultat de la dernière ligne tapée (null avant toute commande). */
export function checkPasses(shell: Shell, check: Check, last: RunResult | null): boolean {
  const fs = shell.fs;
  const sys = shell.sys;
  switch (check.type) {
    case 'exists': {
      const inode = lookup(fs, check.path, check.kind !== 'link');
      return inode !== null && (check.kind === undefined || inode.type === check.kind);
    }
    case 'absent':
      return lookup(fs, check.path, false) === null;
    case 'content': {
      const inode = lookup(fs, check.path, true);
      return inode !== null && inode.type === 'file' && textMatches(check, inode.content);
    }
    case 'mode': {
      const inode = lookup(fs, check.path, true);
      return inode !== null && inode.mode === check.mode;
    }
    case 'owner': {
      const inode = lookup(fs, check.path, true);
      return inode !== null && (check.owner === undefined || inode.owner === check.owner) && (check.group === undefined || inode.group === check.group);
    }
    case 'link': {
      const inode = lookup(fs, check.path, false);
      return inode !== null && inode.type === 'link' && inode.target === check.target;
    }
    case 'same_file': {
      const a = lookup(fs, check.path, false);
      const b = lookup(fs, check.other, false);
      return a !== null && b !== null && a.type === 'file' && a.ino === b.ino;
    }
    case 'user': {
      const user = fs.users.get(check.name);
      if (check.exists === false) return user === undefined;
      if (user === undefined) return false;
      const all = [user.group, ...user.groups];
      const locked = new Map(sys.shadow).get(check.name) === 'L';
      return (
        (check.group === undefined || user.group === check.group) &&
        (check.groups ?? []).every((group) => all.includes(group)) &&
        (check.not_groups ?? []).every((group) => !all.includes(group)) &&
        (check.shell === undefined || user.shell === check.shell) &&
        (check.home === undefined || user.home === check.home) &&
        (check.locked === undefined || locked === check.locked)
      );
    }
    case 'group':
      return fs.groups.has(check.name) === (check.exists ?? true);
    case 'service': {
      const service = findService(sys, check.name);
      return service !== undefined && (check.active === undefined || service.active === check.active) && (check.enabled === undefined || service.enabled === check.enabled);
    }
    case 'process':
      return sys.procs.some((proc) => proc.command.includes(check.command)) === check.running;
    case 'hostname':
      return sys.hostname === check.equals;
    case 'cwd':
      return shell.cwd === check.path;
    case 'output':
      return last !== null && (check.command === undefined || last.commands.includes(check.command)) && textMatches(check, last.output);
  }
}

export function evaluate(shell: Shell, checks: readonly Check[], last: RunResult | null): boolean[] {
  return checks.map((check) => checkPasses(shell, check, last));
}

export interface Verification {
  readonly ok: boolean;
  /** Messages en français, pour l'auteur de l'exercice. */
  readonly problems: string[];
}

/**
 * Contrôle un exercice : l'état de départ se construit, les conditions ne sont pas déjà
 * remplies, et la solution donnée les remplit toutes sans sortir des limites du simulateur.
 */
export function verifyExercise(setup: Setup, checks: readonly Check[], solution: readonly string[], commands: ReadonlyMap<string, CommandDef>): Verification {
  let shell: Shell;
  try {
    shell = buildShell(setup, commands, 'fr');
  } catch (error) {
    return { ok: false, problems: [`setup : état de départ impossible (${(error as Error).message})`] };
  }
  const problems: string[] = [];
  if (evaluate(shell, checks, null).every((passed) => passed)) problems.push('checks : les conditions sont déjà remplies au départ');
  let last: RunResult | null = null;
  solution.forEach((line, index) => {
    last = shell.run(line);
    const limits = last.unsupported.filter((tag) => !tag.startsWith('danger:'));
    if (limits.length > 0) problems.push(`solution[${index + 1}] : utilise un élément non géré par le simulateur (${limits.join(', ')})`);
  });
  evaluate(shell, checks, last).forEach((passed, index) => {
    if (!passed) problems.push(`checks[${index + 1}] : condition non remplie après la solution`);
  });
  return { ok: problems.length === 0, problems };
}
