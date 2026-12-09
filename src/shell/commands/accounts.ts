// Droits, propriétaires et comptes simulés.

import type { CommandDef, Ctx } from '../shell.js';
import { FsError, PLAYER, syncAccountFiles, type Inode } from '../vfs.js';
import { removeTree } from './files.js';
import { joinPath, options, reason, withCtx } from './util.js';

const q = (path: string): string => `'${path}'`;
const NAME = /^[a-z_][a-z0-9_-]{0,31}$/;
const MAX_ACCOUNTS = 50;

/** Applique une action à un chemin et, avec -R, à tout ce qu'il contient. */
function eachPath(ctx: Ctx, path: string, recursive: boolean, action: (path: string, inode: Inode) => void, onError: (path: string, error: unknown) => void, depth = 0): void {
  try {
    const inode = ctx.fs.resolve(ctx.actor, ctx.cwd, path, depth === 0);
    if (inode.type === 'link') return; // jamais suivi pendant un parcours récursif
    action(path, inode);
    if (recursive && inode.type === 'dir' && depth < 100) {
      for (const name of ctx.fs.readdir(ctx.actor, ctx.cwd, path)) eachPath(ctx, joinPath(path, name), true, action, onError, depth + 1);
    }
  } catch (error) {
    onError(path, error);
  }
}

/** Calcule de nouveaux droits à partir d'un mode octal (644) ou symbolique (u+x,go-w). */
export function applyMode(spec: string, current: number, isDir: boolean): number | null {
  if (/^[0-7]{1,4}$/.test(spec)) return parseInt(spec, 8);
  let mode = current;
  for (const clause of spec.split(',')) {
    const m = /^([ugoa]*)([+\-=])([rwxXst]*)$/.exec(clause);
    if (m === null) return null;
    const who = m[1] === '' || m[1]?.includes('a') ? 'ugo' : (m[1] as string);
    const perms = m[3] as string;
    let bits = 0;
    let special = 0;
    for (const target of who) {
      const shift = target === 'u' ? 6 : target === 'g' ? 3 : 0;
      if (perms.includes('r')) bits |= 4 << shift;
      if (perms.includes('w')) bits |= 2 << shift;
      if (perms.includes('x') || (perms.includes('X') && (isDir || (current & 0o111) !== 0))) bits |= 1 << shift;
      if (perms.includes('s') && target === 'u') special |= 0o4000;
      if (perms.includes('s') && target === 'g') special |= 0o2000;
    }
    if (perms.includes('t')) special |= 0o1000;
    if (m[2] === '+') mode |= bits | special;
    else if (m[2] === '-') mode &= ~(bits | special);
    else {
      let keep = 0o7777;
      for (const target of who) keep &= ~(7 << (target === 'u' ? 6 : target === 'g' ? 3 : 0));
      mode = (mode & keep) | bits | special;
    }
  }
  return mode & 0o7777;
}

const chmod: CommandDef = {
  summary: { fr: 'change les droits d\'un fichier', en: 'change the permissions of a file' },
  usage: 'chmod [-R] droits fichier...   (ex. chmod 640 f ; chmod u+x,go-w f)',
  run(ctx) {
    // Lecture à la main : « chmod -x f » est un mode, pas une option.
    let recursive = false;
    let spec: string | undefined;
    const files: string[] = [];
    for (const arg of ctx.args) {
      if (arg === '-R' || arg === '--recursive') recursive = true;
      else if (arg === '-v' || arg === '-c' || arg === '-f') continue;
      else if (spec === undefined) {
        if (arg.startsWith('--')) return ctx.unsupportedOption(arg);
        spec = arg;
      } else files.push(arg);
    }
    if (spec === undefined || files.length === 0) {
      ctx.err(spec === undefined ? 'chmod: missing operand\n' : `chmod: missing operand after ${q(spec)}\n`);
      return 1;
    }
    if (applyMode(spec, 0, false) === null) {
      ctx.err(`chmod: invalid mode: ${q(spec)}\n`);
      return 1;
    }
    const wanted = spec;
    let status = 0;
    for (const file of files) {
      eachPath(
        ctx,
        file,
        recursive,
        (path, inode) => ctx.fs.chmod(ctx.actor, ctx.cwd, path, applyMode(wanted, inode.mode, inode.type === 'dir') ?? inode.mode),
        (path, error) => {
          const denied = error instanceof FsError && error.code === 'EPERM';
          ctx.err(denied ? `chmod: changing permissions of ${q(path)}: Operation not permitted\n` : `chmod: cannot access ${q(path)}: ${reason(error)}\n`);
          status = 1;
        },
      );
    }
    return status;
  },
};

function changeOwner(ctx: Ctx, owner: string | null, group: string | null, files: readonly string[], recursive: boolean): number {
  let status = 0;
  for (const file of files) {
    eachPath(
      ctx,
      file,
      recursive,
      (path) => ctx.fs.chown(ctx.actor, ctx.cwd, path, owner, group),
      (path, error) => {
        const denied = error instanceof FsError && error.code === 'EPERM';
        ctx.err(
          denied
            ? `${ctx.name}: changing ${ctx.name === 'chgrp' ? 'group' : 'ownership'} of ${q(path)}: Operation not permitted\n`
            : `${ctx.name}: cannot access ${q(path)}: ${reason(error)}\n`,
        );
        status = 1;
      },
    );
  }
  return status;
}

const chown: CommandDef = {
  summary: { fr: 'change le propriétaire (et le groupe) d\'un fichier', en: 'change the owner (and group) of a file' },
  usage: 'chown [-R] propriétaire[:groupe] fichier...',
  run(ctx) {
    const o = options(ctx, 'Rvf', '', { recursive: 'R' });
    if (o === null) return 2;
    const spec = o.rest[0];
    if (spec === undefined || o.rest.length < 2) {
      ctx.err(spec === undefined ? 'chown: missing operand\n' : `chown: missing operand after ${q(spec)}\n`);
      return 1;
    }
    const colon = spec.indexOf(':');
    const owner = colon === -1 ? spec : spec.slice(0, colon);
    const group = colon === -1 ? '' : spec.slice(colon + 1);
    if (owner !== '' && !ctx.fs.users.has(owner)) {
      ctx.err(`chown: invalid user: ${q(spec)}\n`);
      return 1;
    }
    if (group !== '' && !ctx.fs.groups.has(group)) {
      ctx.err(`chown: invalid group: ${q(spec)}\n`);
      return 1;
    }
    return changeOwner(ctx, owner === '' ? null : owner, group === '' ? null : group, o.rest.slice(1), o.has('R'));
  },
};

const chgrp: CommandDef = {
  summary: { fr: 'change le groupe d\'un fichier', en: 'change the group of a file' },
  usage: 'chgrp [-R] groupe fichier...',
  run(ctx) {
    const o = options(ctx, 'Rvf', '', { recursive: 'R' });
    if (o === null) return 2;
    const group = o.rest[0];
    if (group === undefined || o.rest.length < 2) {
      ctx.err(group === undefined ? 'chgrp: missing operand\n' : `chgrp: missing operand after ${q(group)}\n`);
      return 1;
    }
    if (!ctx.fs.groups.has(group)) {
      ctx.err(`chgrp: invalid group: ${q(group)}\n`);
      return 1;
    }
    return changeOwner(ctx, null, group, o.rest.slice(1), o.has('R'));
  },
};

// --- Identité --------------------------------------------------------------------------

function groupsOf(ctx: Ctx, name: string): string[] {
  const user = ctx.fs.users.get(name);
  return user === undefined ? [] : [...new Set([user.group, ...user.groups])];
}

const id: CommandDef = {
  summary: { fr: 'affiche l\'identité et les groupes d\'un compte', en: 'show the identity and groups of an account' },
  usage: 'id [-u] [-g] [-G] [-n] [compte]',
  run(ctx) {
    const o = options(ctx, 'ugGn', '', { user: 'u', group: 'g', groups: 'G', name: 'n' });
    if (o === null) return 2;
    const name = o.rest[0] ?? ctx.actor.name;
    const user = ctx.fs.users.get(name);
    if (user === undefined) {
      ctx.err(`id: ${q(name)}: no such user\n`);
      return 1;
    }
    const gid = (group: string): number => ctx.fs.groups.get(group) ?? 0;
    const all = groupsOf(ctx, name);
    if (o.has('u')) ctx.out(`${o.has('n') ? name : user.uid}\n`);
    else if (o.has('g')) ctx.out(`${o.has('n') ? user.group : gid(user.group)}\n`);
    else if (o.has('G')) ctx.out(`${all.map((group) => (o.has('n') ? group : gid(group))).join(' ')}\n`);
    else ctx.out(`uid=${user.uid}(${name}) gid=${gid(user.group)}(${user.group}) groups=${all.map((group) => `${gid(group)}(${group})`).join(',')}\n`);
    return 0;
  },
};

const whoami: CommandDef = {
  summary: { fr: 'affiche le nom du compte courant', en: 'print the current account name' },
  run(ctx) {
    ctx.out(`${ctx.actor.name}\n`);
    return 0;
  },
};

const groups: CommandDef = {
  summary: { fr: 'affiche les groupes d\'un compte', en: 'print the groups of an account' },
  usage: 'groups [compte]',
  run(ctx) {
    const name = ctx.args[0] ?? ctx.actor.name;
    if (!ctx.fs.users.has(name)) {
      ctx.err(`groups: ${q(name)}: no such user\n`);
      return 1;
    }
    ctx.out(`${ctx.args[0] === undefined ? '' : `${name} : `}${groupsOf(ctx, name).join(' ')}\n`);
    return 0;
  },
};

// --- Gestion des comptes ------------------------------------------------------------------

/** Réécrit /etc/passwd, /etc/group et /etc/shadow d'après les comptes simulés. */
function syncAccounts(ctx: Ctx): void {
  syncAccountFiles(ctx.fs);
  const root = ctx.fs.actorFor('root');
  const state = new Map(ctx.sys.shadow);
  const text = [...ctx.fs.users.keys()]
    .map((name) => {
      const s = state.get(name) ?? 'L';
      return `${name}:${s === 'L' ? '!!' : s === 'P' ? '$6$simule$motdepassemasque' : ''}::0:99999:7:::`;
    })
    .join('\n');
  ctx.fs.writeFile(root, '/', '/etc/shadow', `${text}\n`);
}

function setShadow(ctx: Ctx, name: string, state: 'L' | 'P' | 'NP' | null): void {
  ctx.sys.shadow = ctx.sys.shadow.filter(([user]) => user !== name);
  if (state !== null) ctx.sys.shadow.push([name, state]);
}

/** Les commandes de gestion des comptes exigent root, comme sous Linux. */
function needRoot(ctx: Ctx): boolean {
  if (ctx.actor.root) return true;
  ctx.err(`${ctx.name}: Permission denied.\n${ctx.name}: cannot lock /etc/passwd; try again later.\n`);
  return false;
}

function parseGroups(ctx: Ctx, text: string | undefined): string[] | null {
  if (text === undefined) return [];
  const list = text.split(',').filter((group) => group !== '');
  for (const group of list) {
    if (!ctx.fs.groups.has(group)) {
      ctx.err(`${ctx.name}: group '${group}' does not exist\n`);
      return null;
    }
  }
  return list;
}

function nextId(used: Iterable<number>): number {
  return Math.max(999, ...[...used].filter((n) => n < 60000)) + 1;
}

const useradd: CommandDef = {
  summary: { fr: 'crée un compte (root)', en: 'create an account (root)' },
  usage: 'useradd [-m] [-M] [-g groupe] [-G groupes] [-s shell] [-d dossier] [-u uid] compte',
  run(ctx) {
    const o = options(ctx, 'mMr', 'gGsdcu', { 'create-home': 'm', 'no-create-home': 'M', gid: 'g', groups: 'G', shell: 's', 'home-dir': 'd', comment: 'c', uid: 'u' });
    if (o === null) return 2;
    const name = o.rest[0];
    if (name === undefined || o.rest.length > 1) {
      ctx.err('Usage: useradd [options] LOGIN\n');
      return 2;
    }
    if (!needRoot(ctx)) return 1;
    if (!NAME.test(name)) {
      ctx.err(`useradd: invalid user name '${name}': use --badname to ignore\n`);
      return 3;
    }
    if (ctx.fs.users.has(name)) {
      ctx.err(`useradd: user '${name}' already exists\n`);
      return 9;
    }
    if (ctx.fs.users.size >= MAX_ACCOUNTS) return ctx.limitation('nombre maximal de comptes atteint dans ce simulateur', 'maximum number of accounts reached in this simulator');
    const extra = parseGroups(ctx, o.value('G'));
    if (extra === null) return 6;
    const primary = o.value('g');
    if (primary !== undefined && !ctx.fs.groups.has(primary)) {
      ctx.err(`useradd: group '${primary}' does not exist\n`);
      return 6;
    }
    const uidText = o.value('u');
    const uid = uidText === undefined ? nextId([...ctx.fs.users.values()].map((u) => u.uid)) : Number(uidText);
    if (!Number.isInteger(uid) || uid < 1 || uid > 59999 || [...ctx.fs.users.values()].some((u) => u.uid === uid)) {
      ctx.err(`useradd: UID ${uidText} is not unique\n`);
      return 4;
    }
    const home = o.value('d') ?? `/home/${name}`;
    const shell = o.value('s') ?? '/bin/bash';
    if (!home.startsWith('/') || home.length > 200 || shell.length > 100 || /[:\n]/.test(home + shell)) {
      ctx.err('useradd: invalid home directory or shell\n');
      return 3;
    }
    if (primary === undefined && !ctx.fs.groups.has(name)) ctx.fs.groups.set(name, [...ctx.fs.groups.values()].includes(uid) ? nextId(ctx.fs.groups.values()) : uid);
    ctx.fs.users.set(name, { name, uid, group: primary ?? name, groups: extra, home, shell });
    setShadow(ctx, name, 'L');
    // Sur Rocky Linux, le dossier personnel est créé par défaut (sauf avec -M).
    if (!o.has('M') && !ctx.fs.exists(ctx.actor, '/', home)) {
      try {
        ctx.fs.mkdir(ctx.actor, '/', home, 0o700);
        ctx.fs.chown(ctx.actor, '/', home, name, primary ?? name);
      } catch (error) {
        ctx.err(`useradd: cannot create directory ${home}: ${reason(error)}\n`);
      }
    }
    syncAccounts(ctx);
    return 0;
  },
};

const usermod: CommandDef = {
  summary: { fr: 'modifie un compte (root)', en: 'modify an account (root)' },
  usage: 'usermod [-aG groupes] [-G groupes] [-g groupe] [-s shell] [-d dossier] [-L] [-U] compte',
  run(ctx) {
    const o = options(ctx, 'aLU', 'Ggsdc', { append: 'a', groups: 'G', gid: 'g', shell: 's', home: 'd', lock: 'L', unlock: 'U', comment: 'c' });
    if (o === null) return 2;
    const name = o.rest[0];
    if (name === undefined || o.rest.length > 1) {
      ctx.err('Usage: usermod [options] LOGIN\n');
      return 2;
    }
    if (!needRoot(ctx)) return 1;
    const user = ctx.fs.users.get(name);
    if (user === undefined) {
      ctx.err(`usermod: user '${name}' does not exist\n`);
      return 6;
    }
    const list = parseGroups(ctx, o.value('G'));
    if (list === null) return 6;
    const primary = o.value('g');
    if (primary !== undefined && !ctx.fs.groups.has(primary)) {
      ctx.err(`usermod: group '${primary}' does not exist\n`);
      return 6;
    }
    if (o.has('a') && o.value('G') === undefined) {
      ctx.err('usermod: -a flag is ONLY allowed with the -G flag\n');
      return 2;
    }
    const shell = o.value('s');
    const home = o.value('d');
    if ((home !== undefined && (!home.startsWith('/') || home.length > 200)) || /[:\n]/.test(`${home ?? ''}${shell ?? ''}`) || (shell?.length ?? 0) > 100) {
      ctx.err('usermod: invalid home directory or shell\n');
      return 3;
    }
    if (o.value('G') !== undefined) user.groups = o.has('a') ? [...new Set([...user.groups, ...list])] : list;
    if (primary !== undefined) user.group = primary;
    if (shell !== undefined) user.shell = shell;
    if (home !== undefined) user.home = home;
    if (o.has('L')) setShadow(ctx, name, 'L');
    if (o.has('U')) setShadow(ctx, name, 'P');
    syncAccounts(ctx);
    return 0;
  },
};

const userdel: CommandDef = {
  summary: { fr: 'supprime un compte (root)', en: 'delete an account (root)' },
  usage: 'userdel [-r] compte',
  run(ctx) {
    const o = options(ctx, 'rf', '', { remove: 'r', force: 'f' });
    if (o === null) return 2;
    const name = o.rest[0];
    if (name === undefined) {
      ctx.err('Usage: userdel [options] LOGIN\n');
      return 2;
    }
    if (!needRoot(ctx)) return 1;
    const user = ctx.fs.users.get(name);
    if (user === undefined) {
      ctx.err(`userdel: user '${name}' does not exist\n`);
      return 6;
    }
    if (name === 'root' || name === PLAYER) {
      ctx.shell.flag('danger:userdel');
      return ctx.limitation('ce compte ne peut pas être supprimé dans ce simulateur', 'this account cannot be deleted in this simulator');
    }
    ctx.fs.users.delete(name);
    setShadow(ctx, name, null);
    // Le groupe du même nom disparaît s'il n'est plus utilisé.
    if (ctx.fs.groups.has(name) && ![...ctx.fs.users.values()].some((u) => u.group === name)) ctx.fs.groups.delete(name);
    if (o.has('r') && user.home !== '/' && ctx.fs.exists(ctx.actor, '/', user.home, false)) removeTree(withCtx(ctx, { cwd: '/' }), user.home, false);
    syncAccounts(ctx);
    return 0;
  },
};

const groupadd: CommandDef = {
  summary: { fr: 'crée un groupe (root)', en: 'create a group (root)' },
  usage: 'groupadd [-g gid] groupe',
  run(ctx) {
    const o = options(ctx, 'rf', 'g', { gid: 'g' });
    if (o === null) return 2;
    const name = o.rest[0];
    if (name === undefined) {
      ctx.err('Usage: groupadd [options] GROUP\n');
      return 2;
    }
    if (!needRoot(ctx)) return 1;
    if (!NAME.test(name)) {
      ctx.err(`groupadd: '${name}' is not a valid group name\n`);
      return 3;
    }
    if (ctx.fs.groups.has(name)) {
      ctx.err(`groupadd: group '${name}' already exists\n`);
      return 9;
    }
    if (ctx.fs.groups.size >= MAX_ACCOUNTS * 2) return ctx.limitation('nombre maximal de groupes atteint dans ce simulateur', 'maximum number of groups reached in this simulator');
    const gidText = o.value('g');
    const gid = gidText === undefined ? nextId(ctx.fs.groups.values()) : Number(gidText);
    if (!Number.isInteger(gid) || gid < 1 || gid > 59999 || [...ctx.fs.groups.values()].includes(gid)) {
      ctx.err(`groupadd: GID '${gidText}' already exists\n`);
      return 4;
    }
    ctx.fs.groups.set(name, gid);
    syncAccounts(ctx);
    return 0;
  },
};

const groupdel: CommandDef = {
  summary: { fr: 'supprime un groupe (root)', en: 'delete a group (root)' },
  usage: 'groupdel groupe',
  run(ctx) {
    const name = ctx.args[0];
    if (name === undefined || name.startsWith('-')) return name === undefined ? 2 : ctx.unsupportedOption(name);
    if (!needRoot(ctx)) return 1;
    if (!ctx.fs.groups.has(name)) {
      ctx.err(`groupdel: group '${name}' does not exist\n`);
      return 6;
    }
    const owner = [...ctx.fs.users.values()].find((u) => u.group === name);
    if (owner !== undefined || name === 'root' || name === 'wheel') {
      ctx.err(`groupdel: cannot remove the primary group of user '${owner?.name ?? 'root'}'\n`);
      return 8;
    }
    ctx.fs.groups.delete(name);
    for (const user of ctx.fs.users.values()) user.groups = user.groups.filter((group) => group !== name);
    syncAccounts(ctx);
    return 0;
  },
};

const passwd: CommandDef = {
  summary: { fr: 'verrouille, déverrouille ou affiche l\'état d\'un mot de passe', en: 'lock, unlock or show the state of a password' },
  usage: 'passwd -l compte | passwd -u compte | passwd -d compte | passwd -S [compte]',
  run(ctx) {
    const o = options(ctx, 'ludS', '', { lock: 'l', unlock: 'u', delete: 'd', status: 'S' });
    if (o === null) return 2;
    const name = o.rest[0] ?? ctx.actor.name;
    if (!o.has('l') && !o.has('u') && !o.has('d') && !o.has('S')) {
      return ctx.limitation(
        'la saisie d\'un mot de passe n\'est pas simulée (options gérées : -l, -u, -d, -S)',
        'typing a password is not simulated (handled options: -l, -u, -d, -S)',
      );
    }
    if (!ctx.actor.root) {
      ctx.err('passwd: Only root can do that.\n');
      return 1;
    }
    if (!ctx.fs.users.has(name)) {
      ctx.err(`passwd: Unknown user name '${name}'.\n`);
      return 1;
    }
    if (o.has('S')) {
      const state = new Map(ctx.sys.shadow).get(name) ?? 'L';
      ctx.out(`${name} ${state === 'L' ? 'LK' : state === 'P' ? 'PS' : 'NP'} 2026-11-13 0 99999 7 -1\n`);
      return 0;
    }
    setShadow(ctx, name, o.has('l') ? 'L' : o.has('u') ? 'P' : 'NP');
    syncAccounts(ctx);
    ctx.out(`${o.has('l') ? 'Locking' : o.has('u') ? 'Unlocking' : 'Removing'} password for user ${name}.\npasswd: Success\n`);
    return 0;
  },
};

export const ACCOUNT_COMMANDS: ReadonlyArray<[string, CommandDef]> = [
  ['chmod', chmod],
  ['chown', chown],
  ['chgrp', chgrp],
  ['id', id],
  ['whoami', whoami],
  ['groups', groups],
  ['useradd', useradd],
  ['usermod', usermod],
  ['userdel', userdel],
  ['groupadd', groupadd],
  ['groupdel', groupdel],
  ['passwd', passwd],
];
