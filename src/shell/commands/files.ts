// Commandes sur les fichiers et les dossiers.

import { globField, matchGlob, type CommandDef, type Ctx } from '../shell.js';
import { formatTime } from '../system.js';
import { FsError, normalizePath, type Inode } from '../vfs.js';
import { baseName, human, joinPath, modeString, options, reason, sizeOf, toInt } from './util.js';

const q = (path: string): string => `'${path}'`;

function isDir(ctx: Ctx, path: string): boolean {
  try {
    return ctx.fs.resolve(ctx.actor, ctx.cwd, path).type === 'dir';
  } catch {
    return false;
  }
}

// --- ls ------------------------------------------------------------------------------

const ls: CommandDef = {
  summary: { fr: 'liste le contenu d\'un dossier', en: 'list the content of a directory' },
  usage: 'ls [-l] [-a] [-h] [-R] [-t] [-S] [-r] [-d] [-i] [-1] [chemin...]',
  run(ctx) {
    const o = options(ctx, 'laAdhRtSri1', '', { all: 'a', 'almost-all': 'A', recursive: 'R', reverse: 'r', 'human-readable': 'h', directory: 'd', inode: 'i' });
    if (o === null) return 2;
    const long = o.has('l');
    let status = 0;
    interface Row {
      name: string;
      inode: Inode;
    }
    const order = (rows: Row[]): Row[] => {
      rows.sort((a, b) =>
        o.has('t') ? b.inode.mtime - a.inode.mtime : o.has('S') ? sizeOf(b.inode) - sizeOf(a.inode) : a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      );
      return o.has('r') ? rows.reverse() : rows;
    };
    const print = (rows: Row[], total: boolean): void => {
      const size = (inode: Inode): string => (o.has('h') ? human(sizeOf(inode)) : String(sizeOf(inode)));
      if (!long) {
        const names = rows.map((row) => (o.has('i') ? `${row.inode.ino} ${row.name}` : row.name));
        if (names.length > 0) ctx.out(ctx.tty && !o.has('1') ? `${names.join('  ')}\n` : `${names.join('\n')}\n`);
        return;
      }
      if (total) ctx.out(`total ${rows.reduce((sum, row) => sum + Math.ceil(sizeOf(row.inode) / 4096) * 4, 0)}\n`);
      const width = (pick: (row: Row) => string): number => Math.max(0, ...rows.map((row) => pick(row).length));
      const wl = width((r) => String(r.inode.nlink));
      const wo = width((r) => r.inode.owner);
      const wg = width((r) => r.inode.group);
      const ws = width((r) => size(r.inode));
      for (const { name, inode } of rows) {
        const target = inode.type === 'link' ? ` -> ${inode.target}` : '';
        ctx.out(
          `${o.has('i') ? `${inode.ino} ` : ''}${modeString(inode)} ${String(inode.nlink).padStart(wl)} ${inode.owner.padEnd(wo)} ${inode.group.padEnd(wg)} ${size(inode).padStart(ws)} ${formatTime(inode.mtime, 'ls')} ${name}${target}\n`,
        );
      }
    };
    const listDir = (path: string, header: boolean): void => {
      let names: string[];
      try {
        names = ctx.fs.readdir(ctx.actor, ctx.cwd, path);
      } catch (error) {
        ctx.err(`ls: cannot open directory ${q(path)}: ${reason(error)}\n`);
        status = 2;
        return;
      }
      if (header) ctx.out(`${path}:\n`);
      names = names.filter((name) => o.has('a') || o.has('A') || !name.startsWith('.'));
      if (o.has('a')) names = ['.', '..', ...names];
      const rows: Row[] = [];
      for (const name of names) {
        try {
          rows.push({ name, inode: ctx.fs.resolve(ctx.actor, ctx.cwd, joinPath(path, name), false) });
        } catch (error) {
          ctx.err(`ls: cannot access ${q(joinPath(path, name))}: ${reason(error)}\n`);
          status = 1;
        }
      }
      print(order(rows), true);
      if (o.has('R')) {
        for (const row of rows) {
          if (row.inode.type === 'dir' && row.name !== '.' && row.name !== '..') {
            ctx.out('\n');
            listDir(joinPath(path, row.name), true);
          }
        }
      }
    };

    const operands = o.rest.length === 0 ? ['.'] : o.rest;
    const files: Row[] = [];
    const dirs: string[] = [];
    for (const path of operands) {
      try {
        const inode = ctx.fs.resolve(ctx.actor, ctx.cwd, path, !long && !o.has('d'));
        if (inode.type === 'dir' && !o.has('d')) dirs.push(path);
        else files.push({ name: path, inode });
      } catch (error) {
        ctx.err(`ls: cannot access ${q(path)}: ${reason(error)}\n`);
        status = 2;
      }
    }
    print(order(files), false);
    dirs.sort();
    dirs.forEach((path, index) => {
      if (files.length > 0 || index > 0) ctx.out('\n');
      listDir(path, operands.length > 1 || o.has('R'));
    });
    return status;
  },
};

// --- Création ------------------------------------------------------------------------

const touch: CommandDef = {
  summary: { fr: 'crée un fichier vide ou met à jour sa date', en: 'create an empty file or update its date' },
  usage: 'touch [-c] fichier...',
  run(ctx) {
    const o = options(ctx, 'c', '', { 'no-create': 'c' });
    if (o === null) return 2;
    if (o.rest.length === 0) {
      ctx.err('touch: missing file operand\n');
      return 1;
    }
    let status = 0;
    for (const path of o.rest) {
      try {
        if (o.has('c') && !ctx.fs.exists(ctx.actor, ctx.cwd, path)) continue;
        ctx.fs.touchPath(ctx.actor, ctx.cwd, path);
      } catch (error) {
        ctx.err(`touch: cannot touch ${q(path)}: ${reason(error)}\n`);
        status = 1;
      }
    }
    return status;
  },
};

const mkdir: CommandDef = {
  summary: { fr: 'crée des dossiers', en: 'create directories' },
  usage: 'mkdir [-p] [-m droits] [-v] dossier...',
  run(ctx) {
    const o = options(ctx, 'pv', 'm', { parents: 'p', verbose: 'v', mode: 'm' });
    if (o === null) return 2;
    if (o.rest.length === 0) {
      ctx.err('mkdir: missing operand\n');
      return 1;
    }
    const modeText = o.value('m');
    if (modeText !== undefined && !/^[0-7]{1,4}$/.test(modeText)) return ctx.unsupportedOption(`-m ${modeText}`);
    const mode = modeText === undefined ? 0o755 : parseInt(modeText, 8);
    let status = 0;
    for (const path of o.rest) {
      try {
        if (o.has('p')) {
          const parts = path.split('/').filter((part) => part !== '');
          let current = path.startsWith('/') ? '/' : '';
          for (const part of parts) {
            current = current === '' ? part : joinPath(current, part);
            if (isDir(ctx, current)) continue;
            ctx.fs.mkdir(ctx.actor, ctx.cwd, current, mode);
            if (o.has('v')) ctx.out(`mkdir: created directory ${q(current)}\n`);
          }
        } else {
          ctx.fs.mkdir(ctx.actor, ctx.cwd, path, mode);
          if (o.has('v')) ctx.out(`mkdir: created directory ${q(path)}\n`);
        }
      } catch (error) {
        ctx.err(`mkdir: cannot create directory ${q(path)}: ${reason(error)}\n`);
        status = 1;
      }
    }
    return status;
  },
};

const rmdir: CommandDef = {
  summary: { fr: 'supprime des dossiers vides', en: 'remove empty directories' },
  usage: 'rmdir dossier...',
  run(ctx) {
    const o = options(ctx, 'v', '', { verbose: 'v' });
    if (o === null) return 2;
    if (o.rest.length === 0) {
      ctx.err('rmdir: missing operand\n');
      return 1;
    }
    let status = 0;
    for (const path of o.rest) {
      try {
        ctx.fs.rmdir(ctx.actor, ctx.cwd, path);
        if (o.has('v')) ctx.out(`rmdir: removing directory, ${q(path)}\n`);
      } catch (error) {
        ctx.err(`rmdir: failed to remove ${q(path)}: ${reason(error)}\n`);
        status = 1;
      }
    }
    return status;
  },
};

// --- Suppression, copie, déplacement ---------------------------------------------------

/** Supprime un fichier ou toute une arborescence. Retourne faux si un élément a résisté. */
export function removeTree(ctx: Ctx, path: string, verbose: boolean): boolean {
  let ok = true;
  try {
    const inode = ctx.fs.resolve(ctx.actor, ctx.cwd, path, false);
    if (inode.type === 'dir') {
      for (const name of ctx.fs.readdir(ctx.actor, ctx.cwd, path)) ok = removeTree(ctx, joinPath(path, name), verbose) && ok;
      if (!ok) return false;
      ctx.fs.rmdir(ctx.actor, ctx.cwd, path);
      if (verbose) ctx.out(`removed directory ${q(path)}\n`);
    } else {
      ctx.fs.unlink(ctx.actor, ctx.cwd, path);
      if (verbose) ctx.out(`removed ${q(path)}\n`);
    }
  } catch (error) {
    ctx.err(`rm: cannot remove ${q(path)}: ${reason(error)}\n`);
    return false;
  }
  return ok;
}

const rm: CommandDef = {
  summary: { fr: 'supprime des fichiers ou des dossiers', en: 'remove files or directories' },
  usage: 'rm [-r] [-f] [-v] chemin...',
  run(ctx) {
    const o = options(ctx, 'rRfvd', '', { recursive: 'r', force: 'f', verbose: 'v', dir: 'd', 'no-preserve-root': 'X' });
    if (o === null) return 2;
    const recursive = o.has('r') || o.has('R');
    if (o.rest.length === 0) {
      if (o.has('f')) return 0;
      ctx.err('rm: missing operand\n');
      return 1;
    }
    let status = 0;
    for (const path of o.rest) {
      if (recursive && normalizePath(ctx.cwd, path) === '/') {
        // Geste dangereux : refusé comme sous Linux, et noté (succès « tentative de casse »).
        ctx.shell.flag('danger:rm-root');
        if (o.has('X')) {
          ctx.limitation('la suppression de / est refusée par le simulateur', 'removing / is refused by the simulator');
        } else {
          ctx.err("rm: it is dangerous to operate recursively on '/'\nrm: use --no-preserve-root to override this failsafe\n");
        }
        status = 1;
        continue;
      }
      let inode: Inode;
      try {
        inode = ctx.fs.resolve(ctx.actor, ctx.cwd, path, false);
      } catch (error) {
        if (!(o.has('f') && error instanceof FsError && error.code === 'ENOENT')) {
          ctx.err(`rm: cannot remove ${q(path)}: ${reason(error)}\n`);
          status = 1;
        }
        continue;
      }
      if (inode.type === 'dir' && !recursive) {
        if (o.has('d')) {
          try {
            ctx.fs.rmdir(ctx.actor, ctx.cwd, path);
          } catch (error) {
            ctx.err(`rm: cannot remove ${q(path)}: ${reason(error)}\n`);
            status = 1;
          }
        } else {
          ctx.err(`rm: cannot remove ${q(path)}: Is a directory\n`);
          status = 1;
        }
        continue;
      }
      if (!removeTree(ctx, path, o.has('v'))) status = 1;
    }
    return status;
  },
};

/** Copie un fichier ou une arborescence. */
function copyTree(ctx: Ctx, from: string, to: string, recursive: boolean, keepLinks: boolean, verbose: boolean, depth = 0): boolean {
  try {
    const source = ctx.fs.resolve(ctx.actor, ctx.cwd, from, !keepLinks);
    if (source.type === 'dir') {
      if (!recursive) {
        ctx.err(`cp: -r not specified; omitting directory ${q(from)}\n`);
        return false;
      }
      const a = normalizePath(ctx.cwd, from);
      const b = normalizePath(ctx.cwd, to);
      if (depth === 0 && (b === a || b.startsWith(`${a === '/' ? '' : a}/`))) {
        ctx.err(`cp: cannot copy a directory, ${q(from)}, into itself, ${q(to)}\n`);
        return false;
      }
      const names = ctx.fs.readdir(ctx.actor, ctx.cwd, from);
      if (!isDir(ctx, to)) ctx.fs.mkdir(ctx.actor, ctx.cwd, to, source.mode & 0o777);
      if (verbose) ctx.out(`${q(from)} -> ${q(to)}\n`);
      let ok = true;
      for (const name of names) ok = copyTree(ctx, joinPath(from, name), joinPath(to, name), true, keepLinks, verbose, depth + 1) && ok;
      return ok;
    }
    if (source.type === 'link') {
      if (ctx.fs.exists(ctx.actor, ctx.cwd, to, false)) ctx.fs.unlink(ctx.actor, ctx.cwd, to);
      ctx.fs.symlink(ctx.actor, ctx.cwd, source.target, to);
    } else {
      const existed = ctx.fs.exists(ctx.actor, ctx.cwd, to);
      if (existed && ctx.fs.resolve(ctx.actor, ctx.cwd, to) === source) {
        ctx.err(`cp: ${q(from)} and ${q(to)} are the same file\n`);
        return false;
      }
      ctx.fs.writeFile(ctx.actor, ctx.cwd, to, ctx.fs.readFile(ctx.actor, ctx.cwd, from));
      // Un nouveau fichier reprend les droits de l'original (sans les bits spéciaux).
      if (!existed) ctx.fs.chmod(ctx.actor, ctx.cwd, to, source.mode & 0o777);
    }
    if (verbose) ctx.out(`${q(from)} -> ${q(to)}\n`);
    return true;
  } catch (error) {
    ctx.err(`cp: cannot copy ${q(from)} to ${q(to)}: ${reason(error)}\n`);
    return false;
  }
}

const cp: CommandDef = {
  summary: { fr: 'copie des fichiers ou des dossiers', en: 'copy files or directories' },
  usage: 'cp [-r] [-a] [-v] source... destination',
  run(ctx) {
    const o = options(ctx, 'rRapvf', '', { recursive: 'r', archive: 'a', verbose: 'v', force: 'f' });
    if (o === null) return 2;
    if (o.rest.length < 2) {
      ctx.err(o.rest.length === 0 ? 'cp: missing file operand\n' : `cp: missing destination file operand after ${q(o.rest[0] as string)}\n`);
      return 1;
    }
    const target = o.rest.at(-1) as string;
    const sources = o.rest.slice(0, -1);
    const into = isDir(ctx, target);
    if (sources.length > 1 && !into) {
      ctx.err(`cp: target ${q(target)} is not a directory\n`);
      return 1;
    }
    let status = 0;
    for (const source of sources) {
      const to = into ? joinPath(target, baseName(source)) : target;
      if (!copyTree(ctx, source, to, o.has('r') || o.has('R') || o.has('a'), o.has('a'), o.has('v'))) status = 1;
    }
    return status;
  },
};

const mv: CommandDef = {
  summary: { fr: 'déplace ou renomme', en: 'move or rename' },
  usage: 'mv [-v] source... destination',
  run(ctx) {
    const o = options(ctx, 'fvn', '', { force: 'f', verbose: 'v', 'no-clobber': 'n' });
    if (o === null) return 2;
    if (o.rest.length < 2) {
      ctx.err(o.rest.length === 0 ? 'mv: missing file operand\n' : `mv: missing destination file operand after ${q(o.rest[0] as string)}\n`);
      return 1;
    }
    const target = o.rest.at(-1) as string;
    const sources = o.rest.slice(0, -1);
    const into = isDir(ctx, target);
    if (sources.length > 1 && !into) {
      ctx.err(`mv: target ${q(target)} is not a directory\n`);
      return 1;
    }
    let status = 0;
    for (const source of sources) {
      const to = into ? joinPath(target, baseName(source)) : target;
      try {
        if (!ctx.fs.exists(ctx.actor, ctx.cwd, source, false)) {
          ctx.err(`mv: cannot stat ${q(source)}: No such file or directory\n`);
          status = 1;
          continue;
        }
        if (o.has('n') && ctx.fs.exists(ctx.actor, ctx.cwd, to, false)) continue;
        ctx.fs.rename(ctx.actor, ctx.cwd, source, to);
        if (o.has('v')) ctx.out(`renamed ${q(source)} -> ${q(to)}\n`);
      } catch (error) {
        ctx.err(`mv: cannot move ${q(source)} to ${q(to)}: ${reason(error)}\n`);
        status = 1;
      }
    }
    return status;
  },
};

const ln: CommandDef = {
  summary: { fr: 'crée un lien (symbolique avec -s)', en: 'create a link (symbolic with -s)' },
  usage: 'ln [-s] [-f] cible [nom_du_lien]',
  run(ctx) {
    const o = options(ctx, 'sfv', '', { symbolic: 's', force: 'f', verbose: 'v' });
    if (o === null) return 2;
    const target = o.rest[0];
    if (target === undefined || o.rest.length > 2) {
      ctx.err(target === undefined ? 'ln: missing file operand\n' : 'ln: too many operands for this simulator\n');
      return 1;
    }
    let name = o.rest[1] ?? baseName(target);
    if (isDir(ctx, name) && o.rest[1] !== undefined) name = joinPath(name, baseName(target));
    try {
      if (o.has('f') && ctx.fs.exists(ctx.actor, ctx.cwd, name, false)) ctx.fs.unlink(ctx.actor, ctx.cwd, name);
      if (o.has('s')) ctx.fs.symlink(ctx.actor, ctx.cwd, target, name);
      else ctx.fs.link(ctx.actor, ctx.cwd, target, name);
      if (o.has('v')) ctx.out(`${q(name)} ${o.has('s') ? '->' : '=>'} ${q(target)}\n`);
      return 0;
    } catch (error) {
      const message = error instanceof FsError && error.code === 'EPERM' ? 'hard link not allowed for directory' : reason(error);
      ctx.err(`ln: failed to create ${o.has('s') ? 'symbolic' : 'hard'} link ${q(name)}: ${message}\n`);
      return 1;
    }
  },
};

// --- find ------------------------------------------------------------------------------

type Test = (path: string, inode: Inode, depth: number) => boolean;

const find: CommandDef = {
  summary: { fr: 'cherche des fichiers dans une arborescence', en: 'search for files in a directory tree' },
  usage: 'find [chemin...] [-name motif] [-iname motif] [-type f|d|l] [-user u] [-group g] [-size [+-]N[ckM]] [-perm droits] [-empty] [-newer f] [-maxdepth n] [-mindepth n] [-print] [-delete]',
  run(ctx) {
    const paths: string[] = [];
    let i = 0;
    while (i < ctx.args.length && !/^[-!(]/.test(ctx.args[i] as string)) paths.push(ctx.args[i++] as string);
    if (paths.length === 0) paths.push('.');
    const tests: Test[] = [];
    let maxDepth = Infinity;
    let minDepth = 0;
    let remove = false;
    while (i < ctx.args.length) {
      const key = ctx.args[i++] as string;
      const value = (): string | null => {
        const v = ctx.args[i++];
        if (v === undefined) ctx.err(`find: missing argument to \`${key}'\n`);
        return v ?? null;
      };
      if (key === '-print' || key === '-a' || key === '-and') continue;
      if (key === '-delete') {
        remove = true;
      } else if (key === '-empty') {
        tests.push((_p, inode) => (inode.type === 'file' && inode.content === '') || (inode.type === 'dir' && inode.entries.size === 0));
      } else if (key === '-name' || key === '-iname') {
        const v = value();
        if (v === null) return 1;
        const field = globField(key === '-iname' ? v.toLowerCase() : v);
        tests.push((path) => matchGlob(field, key === '-iname' ? baseName(path).toLowerCase() : baseName(path)));
      } else if (key === '-type') {
        const v = value();
        if (v === null) return 1;
        const type = { f: 'file', d: 'dir', l: 'link', c: 'dev' }[v];
        if (type === undefined) return ctx.unsupportedOption(`-type ${v}`);
        tests.push((_p, inode) => inode.type === type);
      } else if (key === '-user' || key === '-group') {
        const v = value();
        if (v === null) return 1;
        tests.push((_p, inode) => (key === '-user' ? inode.owner : inode.group) === v);
      } else if (key === '-maxdepth' || key === '-mindepth') {
        const n = toInt(value() ?? undefined, 1000);
        if (n === null) return 1;
        if (key === '-maxdepth') maxDepth = n;
        else minDepth = n;
      } else if (key === '-size') {
        const v = value();
        if (v === null) return 1;
        const m = /^([+-]?)(\d{1,9})([ckMb]?)$/.exec(v);
        if (m === null) return ctx.unsupportedOption(`-size ${v}`);
        const unit = { c: 1, k: 1024, M: 1024 * 1024, b: 512, '': 512 }[m[3] as string] as number;
        const n = Number(m[2]);
        tests.push((_p, inode) => {
          const blocks = Math.ceil(sizeOf(inode) / unit);
          return m[1] === '+' ? blocks > n : m[1] === '-' ? blocks < n : blocks === n;
        });
      } else if (key === '-perm') {
        const v = value();
        if (v === null) return 1;
        const m = /^([-/]?)([0-7]{1,4})$/.exec(v);
        if (m === null) return ctx.unsupportedOption(`-perm ${v}`);
        const bits = parseInt(m[2] as string, 8);
        tests.push((_p, inode) => (m[1] === '-' ? (inode.mode & bits) === bits : m[1] === '/' ? (inode.mode & bits) !== 0 : inode.mode === bits));
      } else if (key === '-newer') {
        const v = value();
        if (v === null) return 1;
        let reference: Inode;
        try {
          reference = ctx.fs.resolve(ctx.actor, ctx.cwd, v);
        } catch (error) {
          ctx.err(`find: ${q(v)}: ${reason(error)}\n`);
          return 1;
        }
        tests.push((_p, inode) => inode.mtime > reference.mtime);
      } else {
        return ctx.unsupportedOption(key);
      }
    }

    let status = 0;
    let visited = 0;
    const visit = (path: string, depth: number): void => {
      if (++visited > 5000) return;
      let inode: Inode;
      try {
        inode = ctx.fs.resolve(ctx.actor, ctx.cwd, path, false);
      } catch (error) {
        ctx.err(`find: ${q(path)}: ${reason(error)}\n`);
        status = 1;
        return;
      }
      const matches = depth >= minDepth && tests.every((test) => test(path, inode, depth));
      if (matches && !remove) ctx.out(`${path}\n`);
      if (inode.type === 'dir' && depth < maxDepth) {
        try {
          for (const name of ctx.fs.readdir(ctx.actor, ctx.cwd, path)) visit(joinPath(path, name), depth + 1);
        } catch (error) {
          ctx.err(`find: ${q(path)}: ${reason(error)}\n`);
          status = 1;
        }
      }
      // -delete agit après la visite du contenu : un dossier est vidé avant d'être supprimé.
      if (matches && remove && normalizePath(ctx.cwd, path) !== normalizePath(ctx.cwd, '.')) {
        try {
          if (inode.type === 'dir') ctx.fs.rmdir(ctx.actor, ctx.cwd, path);
          else ctx.fs.unlink(ctx.actor, ctx.cwd, path);
        } catch (error) {
          ctx.err(`find: cannot delete ${q(path)}: ${reason(error)}\n`);
          status = 1;
        }
      }
    };
    for (const path of paths) visit(path, 0);
    return status;
  },
};

// --- Informations ------------------------------------------------------------------------

const TYPE_NAMES = { file: 'regular file', dir: 'directory', link: 'symbolic link', dev: 'character special file' } as const;

const stat: CommandDef = {
  summary: { fr: 'affiche les informations d\'un fichier', en: 'show information about a file' },
  usage: 'stat [-c format] fichier...   (format : %n %s %a %A %U %G %u %g %F %h %i %y)',
  run(ctx) {
    const o = options(ctx, 'L', 'c', { format: 'c', dereference: 'L' });
    if (o === null) return 2;
    if (o.rest.length === 0) {
      ctx.err('stat: missing operand\n');
      return 1;
    }
    let status = 0;
    for (const path of o.rest) {
      let inode: Inode;
      try {
        inode = ctx.fs.resolve(ctx.actor, ctx.cwd, path, o.has('L'));
      } catch (error) {
        ctx.err(`stat: cannot statx ${q(path)}: ${reason(error)}\n`);
        status = 1;
        continue;
      }
      const uid = ctx.fs.users.get(inode.owner)?.uid ?? 0;
      const gid = ctx.fs.groups.get(inode.group) ?? 0;
      const octal = inode.mode.toString(8).padStart(4, '0');
      const kind = inode.type === 'file' && inode.content === '' ? 'regular empty file' : TYPE_NAMES[inode.type];
      const format = o.value('c');
      if (format !== undefined) {
        const fields: Record<string, string> = {
          n: path, s: String(sizeOf(inode)), a: inode.mode.toString(8), A: modeString(inode), U: inode.owner, G: inode.group,
          u: String(uid), g: String(gid), F: kind, h: String(inode.nlink), i: String(inode.ino), y: formatTime(inode.mtime, 'iso'), '%': '%',
        };
        ctx.out(`${format.replace(/%([a-zA-Z%])/g, (all, key: string) => (Object.hasOwn(fields, key) ? (fields[key] as string) : all))}\n`);
        continue;
      }
      const name = inode.type === 'link' ? `${path} -> ${inode.target}` : path;
      ctx.out(
        `  File: ${name}\n  Size: ${String(sizeOf(inode)).padEnd(10)}\tBlocks: ${String(Math.ceil(sizeOf(inode) / 512)).padEnd(10)} IO Block: 4096   ${kind}\n` +
          `Device: fd00h/64768d\tInode: ${String(inode.ino).padEnd(11)} Links: ${inode.nlink}\n` +
          `Access: (${octal}/${modeString(inode)})  Uid: (${String(uid).padStart(5)}/${inode.owner.padStart(8)})   Gid: (${String(gid).padStart(5)}/${inode.group.padStart(8)})\n` +
          `Modify: ${formatTime(inode.mtime, 'iso')}.000000000 +0000\n`,
      );
    }
    return status;
  },
};

const file: CommandDef = {
  summary: { fr: 'indique le type d\'un fichier', en: 'tell the type of a file' },
  usage: 'file fichier...',
  run(ctx) {
    const o = options(ctx, '');
    if (o === null) return 2;
    if (o.rest.length === 0) {
      ctx.err('Usage: file file...\n');
      return 1;
    }
    for (const path of o.rest) {
      let kind: string;
      try {
        const inode = ctx.fs.resolve(ctx.actor, ctx.cwd, path, false);
        if (inode.type === 'dir') kind = 'directory';
        else if (inode.type === 'link') kind = `${ctx.fs.exists(ctx.actor, ctx.cwd, path) ? '' : 'broken '}symbolic link to ${inode.target}`;
        else if (inode.type === 'dev') kind = 'character special (1/3)';
        else if (!ctx.fs.allows(ctx.actor, inode, 4)) kind = 'regular file, no read permission';
        else if (inode.content === '') kind = 'empty';
        else if (inode.content.startsWith('#!')) kind = 'Bourne-Again shell script, ASCII text executable';
        // eslint-disable-next-line no-control-regex
        else kind = /^[\x00-\x7f]*$/.test(inode.content) ? 'ASCII text' : 'Unicode text, UTF-8 text';
      } catch (error) {
        kind = `cannot open \`${path}' (${reason(error)})`;
      }
      ctx.out(`${path}: ${kind}\n`);
    }
    return 0;
  },
};

const basename: CommandDef = {
  summary: { fr: 'garde le dernier élément d\'un chemin', en: 'keep the last part of a path' },
  usage: 'basename chemin [suffixe]',
  run(ctx) {
    const path = ctx.args[0];
    if (path === undefined) {
      ctx.err('basename: missing operand\n');
      return 1;
    }
    let name = baseName(path);
    const suffix = ctx.args[1];
    if (suffix !== undefined && name.endsWith(suffix) && name !== suffix) name = name.slice(0, -suffix.length);
    ctx.out(`${name}\n`);
    return 0;
  },
};

const dirname: CommandDef = {
  summary: { fr: 'garde le dossier d\'un chemin', en: 'keep the directory part of a path' },
  usage: 'dirname chemin',
  run(ctx) {
    const path = ctx.args[0];
    if (path === undefined) {
      ctx.err('dirname: missing operand\n');
      return 1;
    }
    const trimmed = path.replace(/\/+$/, '');
    const slash = trimmed.lastIndexOf('/');
    ctx.out(`${slash === -1 ? '.' : slash === 0 ? '/' : trimmed.slice(0, slash)}\n`);
    return 0;
  },
};

export const FILE_COMMANDS: ReadonlyArray<[string, CommandDef]> = [
  ['ls', ls],
  ['touch', touch],
  ['mkdir', mkdir],
  ['rmdir', rmdir],
  ['rm', rm],
  ['cp', cp],
  ['mv', mv],
  ['ln', ln],
  ['find', find],
  ['stat', stat],
  ['file', file],
  ['basename', basename],
  ['dirname', dirname],
];
