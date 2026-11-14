// Système de fichiers simulé, entièrement en mémoire.
//
// Rien ici ne touche le vrai disque : un « fichier » est une chaîne de caractères rangée
// dans une table. Les droits (rwx), propriétaires et groupes sont vérifiés comme sous Linux.
// La taille totale et le nombre de fichiers sont bornés.

export type FsErrorCode =
  | 'ENOENT'
  | 'ENOTDIR'
  | 'EISDIR'
  | 'EACCES'
  | 'EEXIST'
  | 'ENOTEMPTY'
  | 'ELOOP'
  | 'ENOSPC'
  | 'EPERM'
  | 'EINVAL'
  | 'ENAMETOOLONG'
  | 'EBUSY';

/** Messages d'erreur, tels que les affiche un vrai système Linux. */
export const FS_MESSAGES: Readonly<Record<FsErrorCode, string>> = {
  ENOENT: 'No such file or directory',
  ENOTDIR: 'Not a directory',
  EISDIR: 'Is a directory',
  EACCES: 'Permission denied',
  EEXIST: 'File exists',
  ENOTEMPTY: 'Directory not empty',
  ELOOP: 'Too many levels of symbolic links',
  ENOSPC: 'No space left on device',
  EPERM: 'Operation not permitted',
  EINVAL: 'Invalid argument',
  ENAMETOOLONG: 'File name too long',
  EBUSY: 'Device or resource busy',
};

export class FsError extends Error {
  constructor(
    readonly code: FsErrorCode,
    readonly path: string,
  ) {
    super(FS_MESSAGES[code]);
    this.name = 'FsError';
  }
}

interface InodeBase {
  ino: number;
  /** Bits de droits, de 0 à 0o7777. */
  mode: number;
  owner: string;
  group: string;
  /** Secondes Unix. */
  mtime: number;
  nlink: number;
}

export interface DirInode extends InodeBase {
  type: 'dir';
  entries: Map<string, number>;
  parent: number;
}
export interface FileInode extends InodeBase {
  type: 'file';
  content: string;
}
export interface LinkInode extends InodeBase {
  type: 'link';
  target: string;
}
/** Périphérique spécial. Seul /dev/null existe : il avale ce qu'on y écrit. */
export interface DevInode extends InodeBase {
  type: 'dev';
}
export type Inode = DirInode | FileInode | LinkInode | DevInode;

/** Qui agit : son nom, ses groupes, et s'il a les droits de root. */
export interface Actor {
  readonly name: string;
  readonly groups: readonly string[];
  readonly root: boolean;
}

export interface FsUser {
  name: string;
  uid: number;
  group: string;
  groups: string[];
  home: string;
  shell: string;
}

export interface FsLimits {
  readonly maxInodes: number;
  readonly maxBytes: number;
}

export const DEFAULT_LIMITS: FsLimits = { maxInodes: 2000, maxBytes: 512 * 1024 };

const MAX_NAME = 255;
const MAX_PATH = 4096;
const MAX_LINK_HOPS = 40;
const ROOT_INO = 1;

export const READ = 4;
export const WRITE = 2;
export const EXEC = 1;

/** Chemin absolu normalisé (« . » et « .. » résolus sur le texte, comme le fait cd). */
export function normalizePath(cwd: string, path: string): string {
  const parts: string[] = [];
  for (const part of `${path.startsWith('/') ? '' : `${cwd}/`}${path}`.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return `/${parts.join('/')}`;
}

export class Vfs {
  private inodes = new Map<number, Inode>();
  private next = ROOT_INO + 1;
  private bytes = 0;
  readonly users = new Map<string, FsUser>();
  readonly groups = new Map<string, number>();
  /** Heure simulée, avancée d'une seconde à chaque modification pour dater les fichiers. */
  clock: number;

  constructor(
    readonly limits: FsLimits = DEFAULT_LIMITS,
    clock = 1_794_000_000,
  ) {
    this.clock = clock;
    this.inodes.set(ROOT_INO, {
      ino: ROOT_INO,
      type: 'dir',
      mode: 0o755,
      owner: 'root',
      group: 'root',
      mtime: clock,
      nlink: 2,
      entries: new Map(),
      parent: ROOT_INO,
    });
  }

  // --- Accès de base ---------------------------------------------------------

  inode(ino: number): Inode {
    const inode = this.inodes.get(ino);
    if (inode === undefined) throw new FsError('ENOENT', '');
    return inode;
  }

  usage(): { inodes: number; bytes: number } {
    return { inodes: this.inodes.size, bytes: this.bytes };
  }

  actorFor(name: string, root = false): Actor {
    const user = this.users.get(name);
    return { name, groups: user === undefined ? [] : [user.group, ...user.groups], root: root || name === 'root' };
  }

  /** Vrai si l'acteur a le droit demandé (READ, WRITE ou EXEC) sur cet élément. */
  allows(actor: Actor, inode: Inode, want: number): boolean {
    if (actor.root) {
      // root passe partout, sauf exécuter un fichier que personne ne peut exécuter.
      return want !== EXEC || inode.type !== 'file' || (inode.mode & 0o111) !== 0;
    }
    const bits =
      inode.owner === actor.name
        ? inode.mode >> 6
        : actor.groups.includes(inode.group)
          ? inode.mode >> 3
          : inode.mode;
    return (bits & want) !== 0;
  }

  private touch(inode: Inode): void {
    this.clock += 1;
    inode.mtime = this.clock;
  }

  // --- Résolution des chemins --------------------------------------------------

  /**
   * Trouve l'élément désigné par un chemin. follow : suivre un lien symbolique final.
   * Chaque dossier traversé doit être accessible (droit x).
   */
  resolve(actor: Actor, cwd: string, path: string, follow = true): Inode {
    return this.inode(this.walk(actor, cwd, path, follow, 0));
  }

  private walk(actor: Actor, cwd: string, path: string, follow: boolean, hops: number): number {
    if (path === '') throw new FsError('ENOENT', path);
    if (path.length > MAX_PATH) throw new FsError('ENAMETOOLONG', path);
    let current = path.startsWith('/') ? ROOT_INO : this.walk(actor, '/', cwd, true, hops);
    const parts = path.split('/').filter((part) => part !== '' && part !== '.');
    for (let index = 0; index < parts.length; index++) {
      const name = parts[index] as string;
      const dir = this.inode(current);
      if (dir.type !== 'dir') throw new FsError('ENOTDIR', path);
      if (!this.allows(actor, dir, EXEC)) throw new FsError('EACCES', path);
      if (name === '..') {
        current = dir.parent;
        continue;
      }
      const child = dir.entries.get(name);
      if (child === undefined) throw new FsError('ENOENT', path);
      const inode = this.inode(child);
      const last = index === parts.length - 1;
      if (inode.type === 'link' && (!last || follow)) {
        if (hops >= MAX_LINK_HOPS) throw new FsError('ELOOP', path);
        // La cible d'un lien relatif part du dossier qui contient le lien.
        const base = this.pathOf(current);
        current = this.walk(actor, base, inode.target, true, hops + 1);
      } else {
        current = child;
      }
    }
    // Un chemin terminé par « / » doit désigner un dossier.
    if (path.endsWith('/') && parts.length > 0 && this.inode(current).type !== 'dir') {
      throw new FsError('ENOTDIR', path);
    }
    return current;
  }

  /** Chemin absolu d'un dossier, reconstruit en remontant vers la racine. */
  pathOf(ino: number): string {
    const names: string[] = [];
    let current = ino;
    for (let guard = 0; current !== ROOT_INO && guard < 1000; guard++) {
      const dir = this.inode(current);
      if (dir.type !== 'dir') break;
      const parent = this.inode(dir.parent) as DirInode;
      const entry = [...parent.entries].find(([, child]) => child === current);
      if (entry === undefined) break;
      names.unshift(entry[0]);
      current = dir.parent;
    }
    return `/${names.join('/')}`;
  }

  /** Dossier parent et nom final d'un chemin (pour créer, supprimer, renommer). */
  private parentOf(actor: Actor, cwd: string, path: string): { dir: DirInode; name: string } {
    const trimmed = path.replace(/\/+$/, '');
    const slash = trimmed.lastIndexOf('/');
    const name = slash === -1 ? trimmed : trimmed.slice(slash + 1);
    const parentPath = slash === -1 ? '.' : slash === 0 ? '/' : trimmed.slice(0, slash);
    if (name === '' || name === '.' || name === '..') throw new FsError(trimmed === '' ? 'EBUSY' : 'EINVAL', path);
    if (name.length > MAX_NAME) throw new FsError('ENAMETOOLONG', path);
    const dir = this.resolve(actor, cwd, parentPath);
    if (dir.type !== 'dir') throw new FsError('ENOTDIR', path);
    if (!this.allows(actor, dir, EXEC)) throw new FsError('EACCES', path);
    return { dir, name };
  }

  /** Vrai si le chemin existe (sans suivre un lien final cassé). */
  exists(actor: Actor, cwd: string, path: string, follow = true): boolean {
    try {
      this.resolve(actor, cwd, path, follow);
      return true;
    } catch {
      return false;
    }
  }

  // --- Création et écriture ------------------------------------------------------

  private allocate<T extends Inode>(build: (ino: number) => T, size: number, path: string): T {
    if (this.inodes.size >= this.limits.maxInodes || this.bytes + size > this.limits.maxBytes) {
      throw new FsError('ENOSPC', path);
    }
    const inode = build(this.next++);
    this.inodes.set(inode.ino, inode);
    this.bytes += size;
    return inode;
  }

  private base(actor: Actor, mode: number): Omit<InodeBase, 'ino'> {
    this.clock += 1;
    const user = this.users.get(actor.name);
    return { mode, owner: actor.name, group: user?.group ?? actor.name, mtime: this.clock, nlink: 1 };
  }

  private addEntry(actor: Actor, dir: DirInode, name: string, ino: number, path: string): void {
    if (!this.allows(actor, dir, WRITE)) throw new FsError('EACCES', path);
    if (dir.entries.has(name)) throw new FsError('EEXIST', path);
    dir.entries.set(name, ino);
    this.touch(dir);
  }

  mkdir(actor: Actor, cwd: string, path: string, mode = 0o755): DirInode {
    const { dir, name } = this.parentOf(actor, cwd, path);
    if (dir.entries.has(name)) throw new FsError('EEXIST', path);
    if (!this.allows(actor, dir, WRITE)) throw new FsError('EACCES', path);
    const created = this.allocate<DirInode>(
      (ino) => ({ ino, type: 'dir', ...this.base(actor, mode), nlink: 2, entries: new Map(), parent: dir.ino }),
      0,
      path,
    );
    this.addEntry(actor, dir, name, created.ino, path);
    dir.nlink += 1;
    return created;
  }

  readFile(actor: Actor, cwd: string, path: string): string {
    const inode = this.resolve(actor, cwd, path);
    if (inode.type === 'dir') throw new FsError('EISDIR', path);
    if (!this.allows(actor, inode, READ)) throw new FsError('EACCES', path);
    return inode.type === 'file' ? inode.content : '';
  }

  /** Écrit un fichier (création, remplacement ou ajout en fin). */
  writeFile(actor: Actor, cwd: string, path: string, content: string, append = false): void {
    let inode: Inode | null = null;
    try {
      inode = this.resolve(actor, cwd, path);
    } catch (err) {
      if (!(err instanceof FsError) || err.code !== 'ENOENT') throw err;
    }
    if (inode === null) {
      // Si le chemin est un lien symbolique cassé, on écrit dans sa cible.
      let target = path;
      const link = this.exists(actor, cwd, path, false) ? this.resolve(actor, cwd, path, false) : null;
      if (link !== null && link.type === 'link') {
        const slash = path.lastIndexOf('/');
        target = link.target.startsWith('/') || slash === -1 ? link.target : `${path.slice(0, slash)}/${link.target}`;
      }
      const { dir, name } = this.parentOf(actor, cwd, target);
      if (!this.allows(actor, dir, WRITE)) throw new FsError('EACCES', path);
      const created = this.allocate<FileInode>(
        (ino) => ({ ino, type: 'file', ...this.base(actor, 0o644), content }),
        content.length,
        path,
      );
      this.addEntry(actor, dir, name, created.ino, path);
      return;
    }
    if (inode.type === 'dir') throw new FsError('EISDIR', path);
    if (!this.allows(actor, inode, WRITE)) throw new FsError('EACCES', path);
    if (inode.type !== 'file') return; // /dev/null : rien n'est gardé
    const next = append ? inode.content + content : content;
    if (this.bytes - inode.content.length + next.length > this.limits.maxBytes) throw new FsError('ENOSPC', path);
    this.bytes += next.length - inode.content.length;
    inode.content = next;
    this.touch(inode);
  }

  /** Met à jour la date d'un fichier, ou le crée vide (commande touch). */
  touchPath(actor: Actor, cwd: string, path: string): void {
    if (!this.exists(actor, cwd, path)) {
      this.writeFile(actor, cwd, path, '');
      return;
    }
    const inode = this.resolve(actor, cwd, path);
    if (!this.allows(actor, inode, WRITE) && inode.owner !== actor.name) throw new FsError('EACCES', path);
    this.touch(inode);
  }

  symlink(actor: Actor, cwd: string, target: string, path: string): void {
    const { dir, name } = this.parentOf(actor, cwd, path);
    if (dir.entries.has(name)) throw new FsError('EEXIST', path);
    const created = this.allocate<LinkInode>(
      (ino) => ({ ino, type: 'link', ...this.base(actor, 0o777), target }),
      target.length,
      path,
    );
    this.addEntry(actor, dir, name, created.ino, path);
  }

  /** Lien physique : un second nom pour le même fichier. Interdit sur un dossier. */
  link(actor: Actor, cwd: string, existing: string, path: string): void {
    const inode = this.resolve(actor, cwd, existing, false);
    if (inode.type === 'dir') throw new FsError('EPERM', existing);
    const { dir, name } = this.parentOf(actor, cwd, path);
    this.addEntry(actor, dir, name, inode.ino, path);
    inode.nlink += 1;
  }

  // --- Suppression et renommage ----------------------------------------------------

  private release(inode: Inode): void {
    inode.nlink -= 1;
    if (inode.type !== 'dir' && inode.nlink > 0) return;
    if (inode.type === 'file') this.bytes -= inode.content.length;
    if (inode.type === 'link') this.bytes -= inode.target.length;
    this.inodes.delete(inode.ino);
  }

  /** Droit de retirer un nom d'un dossier. Dans un dossier « sticky » (/tmp), seul le propriétaire peut. */
  private checkRemove(actor: Actor, dir: DirInode, inode: Inode, path: string): void {
    if (!this.allows(actor, dir, WRITE)) throw new FsError('EACCES', path);
    if ((dir.mode & 0o1000) !== 0 && !actor.root && inode.owner !== actor.name && dir.owner !== actor.name) {
      throw new FsError('EPERM', path);
    }
  }

  /** Supprime un fichier ou un lien (pas un dossier). */
  unlink(actor: Actor, cwd: string, path: string): void {
    const { dir, name } = this.parentOf(actor, cwd, path);
    const ino = dir.entries.get(name);
    if (ino === undefined) throw new FsError('ENOENT', path);
    const inode = this.inode(ino);
    if (inode.type === 'dir') throw new FsError('EISDIR', path);
    this.checkRemove(actor, dir, inode, path);
    dir.entries.delete(name);
    this.touch(dir);
    this.release(inode);
  }

  /** Supprime un dossier vide. */
  rmdir(actor: Actor, cwd: string, path: string): void {
    const { dir, name } = this.parentOf(actor, cwd, path);
    const ino = dir.entries.get(name);
    if (ino === undefined) throw new FsError('ENOENT', path);
    const inode = this.inode(ino);
    if (inode.type !== 'dir') throw new FsError('ENOTDIR', path);
    if (inode.entries.size > 0) throw new FsError('ENOTEMPTY', path);
    this.checkRemove(actor, dir, inode, path);
    dir.entries.delete(name);
    dir.nlink -= 1;
    this.touch(dir);
    this.release(inode);
  }

  /** Renomme ou déplace. La destination ne doit pas être un dossier existant non vide. */
  rename(actor: Actor, cwd: string, from: string, to: string): void {
    const source = this.parentOf(actor, cwd, from);
    const ino = source.dir.entries.get(source.name);
    if (ino === undefined) throw new FsError('ENOENT', from);
    const moved = this.inode(ino);
    const target = this.parentOf(actor, cwd, to);
    this.checkRemove(actor, source.dir, moved, from);
    if (!this.allows(actor, target.dir, WRITE)) throw new FsError('EACCES', to);
    // Un dossier ne peut pas être déplacé dans lui-même.
    if (moved.type === 'dir') {
      for (let up: number = target.dir.ino, guard = 0; guard < 1000; guard++) {
        if (up === moved.ino) throw new FsError('EINVAL', to);
        if (up === ROOT_INO) break;
        up = (this.inode(up) as DirInode).parent;
      }
    }
    const existing = target.dir.entries.get(target.name);
    if (existing === ino) return;
    if (existing !== undefined) {
      const old = this.inode(existing);
      if (old.type === 'dir') {
        if (moved.type !== 'dir') throw new FsError('EISDIR', to);
        if (old.entries.size > 0) throw new FsError('ENOTEMPTY', to);
        target.dir.nlink -= 1;
      } else if (moved.type === 'dir') {
        throw new FsError('ENOTDIR', to);
      }
      target.dir.entries.delete(target.name);
      this.release(old);
    }
    source.dir.entries.delete(source.name);
    target.dir.entries.set(target.name, ino);
    if (moved.type === 'dir') {
      moved.parent = target.dir.ino;
      source.dir.nlink -= 1;
      target.dir.nlink += 1;
    }
    this.touch(source.dir);
    this.touch(target.dir);
  }

  // --- Droits et propriétaires --------------------------------------------------------

  chmod(actor: Actor, cwd: string, path: string, mode: number): void {
    const inode = this.resolve(actor, cwd, path);
    if (!actor.root && inode.owner !== actor.name) throw new FsError('EPERM', path);
    inode.mode = mode & 0o7777;
    this.clock += 1;
  }

  /** Change le propriétaire (root seulement) ou le groupe (root, ou propriétaire membre du groupe). */
  chown(actor: Actor, cwd: string, path: string, owner: string | null, group: string | null): void {
    const inode = this.resolve(actor, cwd, path);
    if (owner !== null && owner !== inode.owner && !actor.root) throw new FsError('EPERM', path);
    if (group !== null && !actor.root && (inode.owner !== actor.name || !actor.groups.includes(group))) {
      throw new FsError('EPERM', path);
    }
    if (owner !== null) inode.owner = owner;
    if (group !== null) inode.group = group;
    this.clock += 1;
  }

  /** Noms contenus dans un dossier, triés. */
  readdir(actor: Actor, cwd: string, path: string): string[] {
    const inode = this.resolve(actor, cwd, path);
    if (inode.type !== 'dir') throw new FsError('ENOTDIR', path);
    if (!this.allows(actor, inode, READ)) throw new FsError('EACCES', path);
    return [...inode.entries.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  // --- Enregistrement ---------------------------------------------------------------------

  /** État complet, sous une forme qui se range en JSON. */
  toJSON(): SerializedFs {
    return {
      next: this.next,
      clock: this.clock,
      limits: this.limits,
      users: [...this.users.values()],
      groups: [...this.groups],
      inodes: [...this.inodes.values()].map((inode) =>
        inode.type === 'dir' ? { ...inode, entries: [...inode.entries] } : { ...inode },
      ),
    };
  }

  static fromJSON(data: SerializedFs): Vfs {
    const fs = new Vfs(data.limits, data.clock);
    fs.inodes = new Map();
    fs.bytes = 0;
    for (const raw of data.inodes) {
      const inode: Inode = raw.type === 'dir' ? { ...raw, entries: new Map(raw.entries) } : { ...raw };
      fs.inodes.set(inode.ino, inode);
      if (inode.type === 'file') fs.bytes += inode.content.length;
      if (inode.type === 'link') fs.bytes += inode.target.length;
    }
    fs.next = data.next;
    for (const user of data.users) fs.users.set(user.name, { ...user, groups: [...user.groups] });
    for (const [name, gid] of data.groups) fs.groups.set(name, gid);
    if (fs.inodes.get(ROOT_INO)?.type !== 'dir') throw new Error('État du système de fichiers invalide');
    return fs;
  }

  /** Crée un périphérique spécial (utilisé pour /dev/null à la construction). */
  mknodNull(actor: Actor, cwd: string, path: string): void {
    const { dir, name } = this.parentOf(actor, cwd, path);
    const created = this.allocate<DevInode>((ino) => ({ ino, type: 'dev', ...this.base(actor, 0o666) }), 0, path);
    this.addEntry(actor, dir, name, created.ino, path);
  }
}

type SerializedInode =
  | (Omit<DirInode, 'entries'> & { entries: Array<[string, number]> })
  | FileInode
  | LinkInode
  | DevInode;

export interface SerializedFs {
  next: number;
  clock: number;
  limits: FsLimits;
  users: FsUser[];
  groups: Array<[string, number]>;
  inodes: SerializedInode[];
}

// ---------------------------------------------------------------------------
// Système de départ
// ---------------------------------------------------------------------------

export const PLAYER = 'eleve';

/** Réécrit /etc/passwd et /etc/group à partir des comptes simulés. */
export function syncAccountFiles(fs: Vfs): void {
  const root = fs.actorFor('root');
  const passwd = [...fs.users.values()]
    .map((u) => `${u.name}:x:${u.uid}:${fs.groups.get(u.group) ?? u.uid}::${u.home}:${u.shell}`)
    .join('\n');
  const group = [...fs.groups]
    .map(([name, gid]) => {
      const members = [...fs.users.values()].filter((u) => u.groups.includes(name)).map((u) => u.name);
      return `${name}:x:${gid}:${members.join(',')}`;
    })
    .join('\n');
  fs.writeFile(root, '/', '/etc/passwd', `${passwd}\n`);
  fs.writeFile(root, '/', '/etc/group', `${group}\n`);
}

/** Petit système Linux de départ : arborescence classique, root et le joueur « eleve ». */
export function createBaseSystem(limits: FsLimits = DEFAULT_LIMITS): Vfs {
  const fs = new Vfs(limits);
  fs.groups.set('root', 0);
  fs.groups.set('wheel', 10);
  fs.groups.set(PLAYER, 1000);
  fs.users.set('root', { name: 'root', uid: 0, group: 'root', groups: [], home: '/root', shell: '/bin/bash' });
  fs.users.set(PLAYER, {
    name: PLAYER,
    uid: 1000,
    group: PLAYER,
    groups: ['wheel'],
    home: `/home/${PLAYER}`,
    shell: '/bin/bash',
  });
  const root = fs.actorFor('root');
  for (const dir of ['/bin', '/dev', '/etc', '/home', '/opt', '/root', '/tmp', '/usr', '/var', '/var/log']) {
    fs.mkdir(root, '/', dir);
  }
  fs.chmod(root, '/', '/root', 0o700);
  fs.chmod(root, '/', '/tmp', 0o1777);
  fs.mknodNull(root, '/', '/dev/null');
  fs.writeFile(root, '/', '/etc/hostname', 'trainux\n');
  fs.writeFile(root, '/', '/etc/hosts', '127.0.0.1   localhost\n192.168.1.10 trainux\n');
  fs.writeFile(
    root,
    '/',
    '/etc/os-release',
    'NAME="Rocky Linux"\nVERSION="10.0 (Red Quartz)"\nID="rocky"\nPRETTY_NAME="Rocky Linux 10.0 (Red Quartz)"\n',
  );
  fs.writeFile(root, '/', '/etc/shadow', `root:!locked::0:99999:7:::\n${PLAYER}:!locked::0:99999:7:::\n`);
  fs.chmod(root, '/', '/etc/shadow', 0o000);
  syncAccountFiles(fs);
  fs.mkdir(root, '/', `/home/${PLAYER}`, 0o700);
  fs.chown(root, '/', `/home/${PLAYER}`, PLAYER, PLAYER);
  return fs;
}
