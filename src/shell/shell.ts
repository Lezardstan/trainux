// Interpréteur du faux shell.
//
// Une ligne est analysée (parser.ts), ses mots sont développés (variables, jokers), puis
// chaque commande est cherchée dans une table de fonctions écrites pour le simulateur.
// Aucun programme réel n'est lancé : une « commande » n'est qu'une fonction qui lit et
// modifie le système de fichiers simulé (vfs.ts).

import { parse, type ListItem, type Redirect, type SimpleCommand, type UnsupportedSyntax, type Word } from './parser.js';
import { RegexBudget, RegexBudgetError } from './regex.js';
import { createSystemState, type SystemState } from './system.js';
import { FsError, normalizePath, PLAYER, type Actor, type Vfs } from './vfs.js';

export type ShellLocale = 'fr' | 'en';

export interface Ctx {
  /** Arguments, sans le nom de la commande. */
  readonly args: readonly string[];
  /** Nom sous lequel la commande a été appelée. */
  readonly name: string;
  readonly stdin: string;
  readonly fs: Vfs;
  readonly actor: Actor;
  readonly shell: Shell;
  readonly cwd: string;
  /** État simulé de la machine (processus, services, réseau). */
  readonly sys: SystemState;
  /** Vrai si la sortie va à l'écran (ni tube, ni fichier). */
  readonly tty: boolean;
  /** Vrai si la commande est lancée par sudo. */
  readonly root: boolean;
  out(text: string): void;
  err(text: string): void;
  /** Signale une option existante sous Linux mais non simulée. Retourne le code de sortie. */
  unsupportedOption(option: string): number;
  /** Signale une limite du simulateur avec un texte propre à la commande. Retourne le code de sortie. */
  limitation(fr: string, en: string): number;
  /** Message d'erreur au format habituel : « cmd: chemin: raison ». */
  fail(path: string, error: unknown): void;
}

export interface CommandDef {
  /** Retourne le code de sortie (0 = réussite). */
  run(ctx: Ctx): number;
  /** Description en une ligne, pour « help » et « man ». */
  readonly summary: Readonly<Record<ShellLocale, string>>;
  /** Exemple d'utilisation affiché par « man ». */
  readonly usage?: string;
}

export interface RunResult {
  /** Ce qui s'affiche dans le terminal (sortie et erreurs, dans l'ordre). */
  readonly output: string;
  readonly status: number;
  /** Noms des commandes réellement exécutées (sert aux succès). */
  readonly commands: string[];
  /** Nombre de « | » dans la ligne. */
  readonly pipes: number;
  /** Éléments non gérés rencontrés (commande, option ou syntaxe). */
  readonly unsupported: string[];
  /** La ligne a demandé d'effacer l'écran (clear). */
  readonly clear: boolean;
  /** La ligne a demandé de quitter le terminal (exit). */
  readonly exit: boolean;
}

export interface ShellLimits {
  /** Taille maximale de la sortie d'une ligne, en caractères. */
  readonly maxOutput: number;
  /** Nombre maximal de commandes exécutées par ligne. */
  readonly maxCommands: number;
  /** Nombre maximal de résultats pour un joker. */
  readonly maxGlob: number;
  readonly maxHistory: number;
  /** Taille maximale des données passées d'une commande à la suivante, en caractères. */
  readonly maxPipe: number;
  /** Nombre de pas accordés aux expressions régulières d'une ligne. */
  readonly regexSteps: number;
}

/** Nombre maximal d'arguments d'une commande, après développement des jokers. */
const MAX_ARGS = 4096;

export const DEFAULT_SHELL_LIMITS: ShellLimits = { maxOutput: 64 * 1024, maxCommands: 64, maxGlob: 1000, maxHistory: 200, maxPipe: 1024 * 1024, regexSteps: 400_000 };

const TEXT = {
  fr: {
    unavailable: (cmd: string) => `trainux: ${cmd} : commande non disponible dans ce simulateur (tapez « help »)`,
    option: (cmd: string, option: string) => `trainux: ${cmd} : option « ${option} » non gérée par ce simulateur`,
    syntax: (what: string) => `trainux: ${what} : non géré par ce simulateur (tapez « help »)`,
    script: (path: string) => `trainux: ${path} : l'exécution de scripts et de programmes n'est pas gérée par ce simulateur`,
    truncated: '\n[trainux: sortie tronquée]\n',
    regex: (cmd: string) => `trainux: ${cmd} : expression régulière trop coûteuse, recherche arrêtée par le simulateur`,
    tooMany: 'trainux: trop de commandes sur une seule ligne',
    tooLong: 'trainux: ligne trop longue',
  },
  en: {
    unavailable: (cmd: string) => `trainux: ${cmd}: command not available in this simulator (type "help")`,
    option: (cmd: string, option: string) => `trainux: ${cmd}: option "${option}" is not handled by this simulator`,
    syntax: (what: string) => `trainux: ${what}: not handled by this simulator (type "help")`,
    script: (path: string) => `trainux: ${path}: running scripts and programs is not handled by this simulator`,
    truncated: '\n[trainux: output truncated]\n',
    regex: (cmd: string) => `trainux: ${cmd}: regular expression too costly, search stopped by the simulator`,
    tooMany: 'trainux: too many commands on one line',
    tooLong: 'trainux: line too long',
  },
} as const;

const SYNTAX_NAMES: Readonly<Record<UnsupportedSyntax, Record<ShellLocale, string>>> = {
  substitution: { fr: 'substitution de commande $(...) ou `...`', en: 'command substitution $(...) or `...`' },
  arithmetic: { fr: 'calcul $((...))', en: 'arithmetic $((...))' },
  subshell: { fr: 'sous-shell ( ... ) et fonctions', en: 'subshell ( ... ) and functions' },
  heredoc: { fr: 'document en ligne <<', en: 'here-document <<' },
  background: { fr: 'tâche de fond &', en: 'background job &' },
  braces: { fr: 'accolades { ... } et {a,b}', en: 'braces { ... } and {a,b}' },
  control: { fr: 'boucles, conditions et fonctions (for, while, if, case…)', en: 'loops, conditionals and functions (for, while, if, case…)' },
  parameter: { fr: 'forme avancée ${...}', en: 'advanced ${...} form' },
  redirect: { fr: 'cette redirection (seules <, >, >>, 2>, 2>>, 2>&1 sont gérées)', en: 'this redirection (only <, >, >>, 2>, 2>>, 2>&1 are handled)' },
};

/**
 * Commandes qui existent sous Linux mais ne sont pas simulées. Elles reçoivent un message
 * clair, et non un faux « command not found ».
 */
export const KNOWN_UNAVAILABLE: ReadonlySet<string> = new Set([
  'awk', 'gawk', 'vi', 'vim', 'nano', 'emacs', 'less', 'more', 'top', 'htop', 'bash', 'sh', 'zsh', 'su',
  'ssh', 'scp', 'sftp', 'rsync', 'curl', 'wget', 'nc', 'ncat', 'telnet', 'nmap', 'dig', 'nslookup', 'host',
  'tar', 'gzip', 'gunzip', 'zip', 'unzip', 'xz', 'bzip2', 'dnf', 'yum', 'rpm', 'apt', 'apt-get', 'dpkg',
  'python', 'python3', 'perl', 'ruby', 'node', 'gcc', 'make', 'git', 'docker', 'podman', 'mount', 'umount',
  'fdisk', 'lsblk', 'mkfs', 'dd', 'crontab', 'at', 'firewall-cmd', 'iptables', 'nft', 'setenforce',
  'getenforce', 'semanage', 'restorecon', 'chcon', 'useradd', 'usermod', 'userdel', 'groupadd', 'passwd',
  'xargs', 'tee', 'diff', 'watch', 'nohup', 'screen', 'tmux', 'reboot', 'shutdown', 'poweroff', 'free',
  'lsof', 'strace', 'ln', 'find', 'grep', 'sed', 'sort', 'uniq', 'cut', 'tr', 'wc', 'head', 'tail', 'ls',
  'touch', 'mkdir', 'rmdir', 'rm', 'cp', 'mv', 'stat', 'file', 'chmod', 'chown', 'chgrp', 'id', 'whoami',
  'groups', 'ps', 'kill', 'systemctl', 'journalctl', 'df', 'du', 'uname', 'hostname', 'date', 'ip', 'ping',
  'ss', 'man', 'history', 'which', 'sudo', 'test', '[', 'printf', 'read', 'source', '.', 'alias', 'eval', 'exec',
]);

export interface Field {
  text: string;
  /** Pour chaque caractère : vrai s'il peut servir de joker. */
  glob: boolean[];
}

export interface ShellState {
  cwd: string;
  env: Array<[string, string]>;
  history: string[];
  lastStatus: number;
  user: string;
  sys: SystemState;
}

export class Shell {
  cwd: string;
  readonly env = new Map<string, string>();
  readonly history: string[] = [];
  lastStatus = 0;
  readonly user: string;
  readonly sys: SystemState;
  private exited = false;
  /** Budget des expressions régulières, commun à toutes les commandes de la ligne en cours. */
  regexBudget = new RegexBudget(0);
  private output = '';
  private truncated = false;
  private executed: string[] = [];
  private flagged: string[] = [];
  private cleared = false;
  private budget = 0;

  constructor(
    readonly fs: Vfs,
    readonly commands: ReadonlyMap<string, CommandDef>,
    readonly locale: ShellLocale = 'fr',
    readonly limits: ShellLimits = DEFAULT_SHELL_LIMITS,
    state?: ShellState,
  ) {
    this.user = state?.user ?? PLAYER;
    this.sys = state?.sys ?? createSystemState(fs.clock);
    const home = fs.users.get(this.user)?.home ?? '/';
    this.cwd = state?.cwd ?? home;
    const defaults: Array<[string, string]> = [
      ['HOME', home],
      ['USER', this.user],
      ['LOGNAME', this.user],
      ['SHELL', '/bin/bash'],
      ['PATH', '/usr/local/bin:/usr/bin:/bin'],
      ['PWD', this.cwd],
      ['HOSTNAME', 'trainux'],
      ['LANG', 'C.UTF-8'],
    ];
    for (const [key, value] of state?.env ?? defaults) this.env.set(key, value);
    if (state) {
      this.history.push(...state.history);
      this.lastStatus = state.lastStatus;
    }
  }

  /** État à garder entre deux lignes (avec celui du système de fichiers). */
  state(): ShellState {
    return { cwd: this.cwd, env: [...this.env], history: [...this.history], lastStatus: this.lastStatus, user: this.user, sys: this.sys };
  }

  get text(): (typeof TEXT)[ShellLocale] {
    return TEXT[this.locale];
  }

  actor(root = false): Actor {
    // Avec sudo, la commande agit comme le compte root : les fichiers créés lui appartiennent.
    return this.fs.actorFor(root ? 'root' : this.user);
  }

  /** Invite affichée avant la saisie. */
  prompt(): string {
    const home = this.env.get('HOME') ?? '';
    const where = this.cwd === home ? '~' : home !== '/' && this.cwd.startsWith(`${home}/`) ? `~${this.cwd.slice(home.length)}` : this.cwd;
    return `[${this.user}@${this.sys.hostname} ${where === '/' ? '/' : (where.split('/').pop() ?? where)}]$ `;
  }

  private write(text: string): void {
    if (this.truncated) return;
    if (this.output.length + text.length > this.limits.maxOutput) {
      this.output += text.slice(0, Math.max(0, this.limits.maxOutput - this.output.length)) + this.text.truncated;
      this.truncated = true;
      return;
    }
    this.output += text;
  }

  /** Exécute une ligne saisie par le joueur. */
  run(line: string): RunResult {
    this.output = '';
    this.truncated = false;
    this.executed = [];
    this.flagged = [];
    this.cleared = false;
    this.exited = false;
    this.regexBudget = new RegexBudget(this.limits.regexSteps);
    this.budget = this.limits.maxCommands;
    const trimmed = line.trim();
    if (trimmed !== '') {
      this.history.push(trimmed.slice(0, 500));
      if (this.history.length > this.limits.maxHistory) this.history.shift();
    }

    const parsed = parse(line);
    let pipes = 0;
    if (!parsed.ok) {
      if (parsed.kind === 'unsupported') {
        const what = SYNTAX_NAMES[parsed.detail][this.locale];
        this.flagged.push(`syntax:${parsed.detail}`);
        this.write(`${this.text.syntax(what)}\n`);
      } else {
        this.write(parsed.detail === 'line too long' ? `${this.text.tooLong}\n` : `bash: ${parsed.detail}\n`);
      }
      this.lastStatus = 2;
    } else {
      pipes = parsed.items.reduce((total, item) => total + item.pipeline.length - 1, 0);
      this.runList(parsed.items);
    }
    return {
      output: this.output,
      status: this.lastStatus,
      commands: this.executed,
      pipes,
      unsupported: this.flagged,
      clear: this.cleared,
      exit: this.exited,
    };
  }

  private runList(items: readonly ListItem[]): void {
    let skip = false;
    for (const item of items) {
      if (!skip) this.lastStatus = this.runPipeline(item.pipeline);
      // « a && b » : b seulement si a réussit ; « a || b » : b seulement si a échoue.
      skip = (item.next === '&&' && this.lastStatus !== 0) || (item.next === '||' && this.lastStatus === 0);
      if (item.next === ';') skip = false;
    }
  }

  private runPipeline(pipeline: readonly SimpleCommand[]): number {
    let input = '';
    let status = 0;
    pipeline.forEach((command, index) => {
      const last = index === pipeline.length - 1;
      const result = this.runCommand(command, input, last);
      status = result.status;
      // La sortie d'une commande devient l'entrée de la suivante ; la dernière s'affiche.
      if (last) this.write(result.stdout);
      else input = result.stdout;
    });
    return status;
  }

  private runCommand(command: SimpleCommand, stdin: string, last: boolean): { stdout: string; status: number } {
    let stdout = '';
    const outFile = { path: null as string | null, append: false };
    const errFile = { path: null as string | null, append: false };
    let merge = false;
    let input = stdin;
    // Les données passées à la commande suivante sont bornées : pas de chaîne géante en mémoire.
    const out = (text: string): void => {
      if (stdout.length < this.limits.maxPipe) stdout += text.slice(0, this.limits.maxPipe - stdout.length);
    };
    const err = (text: string): void => {
      if (merge) (last && outFile.path === null ? (t: string) => this.write(t) : out)(text);
      else if (errFile.path === null) this.write(text);
      else this.redirectWrite(errFile.path, text, true);
    };

    try {
      if (this.budget-- <= 0) {
        this.write(`${this.text.tooMany}\n`);
        return { stdout: '', status: 1 };
      }
      const argv = command.words.flatMap((word) => this.expand(word));
      if (argv.length > MAX_ARGS) {
        this.write(`bash: ${argv[0] ?? ''}: Argument list too long\n`);
        return { stdout: '', status: 126 };
      }
      // Redirections : préparées avant d'exécuter, comme le fait bash (« > f » vide f tout de suite).
      for (const redirect of command.redirects) {
        const failure = this.openRedirect(redirect, outFile, errFile, (text) => (input = text));
        if (redirect.mode === 'merge') merge = true;
        if (failure !== null) {
          this.write(failure);
          return { stdout: '', status: 1 };
        }
      }

      for (const assignment of command.assignments) {
        const value = this.expand(assignment.value, false).join(' ');
        // « NOM=valeur » seul modifie le shell ; devant une commande, on l'ignore après usage.
        if (argv.length === 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(assignment.name)) this.env.set(assignment.name, value.slice(0, 4096));
      }
      if (argv.length === 0) return this.finish('', 0, outFile);

      const name = argv[0] as string;
      // Sortie vers l'écran : écrite au fur et à mesure, pour garder l'ordre avec les erreurs.
      const direct = last && outFile.path === null;
      const status = this.dispatch(name, argv.slice(1), input, direct ? (text) => this.write(text) : out, err, false, direct);
      return this.finish(stdout, status, outFile);
    } catch (error) {
      // Filet de sécurité : une erreur imprévue dans une commande ne casse pas la session.
      const reason = error instanceof FsError ? error.message : 'internal error';
      this.write(`bash: ${reason}\n`);
      return { stdout: '', status: 1 };
    }
  }

  /** Cherche et exécute une commande. sudo rappelle cette méthode avec root = vrai. */
  dispatch(
    name: string,
    args: readonly string[],
    stdin: string,
    out: (text: string) => void,
    err: (text: string) => void,
    root: boolean,
    tty: boolean,
  ): number {
    if (name.includes('/')) {
      const exists = this.fs.exists(this.actor(root), this.cwd, name);
      this.flagged.push('script');
      err(exists ? `${this.text.script(name)}\n` : `bash: ${name}: No such file or directory\n`);
      return exists ? 126 : 127;
    }
    const definition = this.commands.get(name);
    if (definition === undefined) {
      if (KNOWN_UNAVAILABLE.has(name)) {
        this.flagged.push(`command:${name}`);
        err(`${this.text.unavailable(name)}\n`);
        return 127;
      }
      err(`bash: ${name}: command not found\n`);
      return 127;
    }
    this.executed.push(name);
    const shell = this;
    const actor = this.actor(root);
    try {
      return definition.run({
      args,
      name,
      stdin,
      fs: this.fs,
      actor,
      shell,
      cwd: this.cwd,
      sys: this.sys,
      tty,
      root,
      out,
      err,
      unsupportedOption(option) {
        shell.flagged.push(`option:${name} ${option}`);
        err(`${shell.text.option(name, option)}\n`);
        return 2;
      },
      limitation(fr, en) {
        shell.flagged.push(`limit:${name}`);
        err(shell.locale === 'fr' ? `trainux: ${name} : ${fr}\n` : `trainux: ${name}: ${en}\n`);
        return 2;
      },
      fail(path, error) {
        const reason = error instanceof FsError ? error.message : 'error';
        err(`${name}: ${path === '' ? '' : `${path}: `}${reason}\n`);
      },
      });
    } catch (error) {
      if (!(error instanceof RegexBudgetError)) throw error;
      // Motif trop coûteux : la commande est arrêtée, la session continue.
      this.flagged.push(`regex:${name}`);
      err(`${this.text.regex(name)}\n`);
      return 2;
    }
  }

  /** Note un fait marquant de la ligne (limite du simulateur, geste dangereux…). */
  flag(tag: string): void {
    if (this.flagged.length < 50) this.flagged.push(tag.slice(0, 100));
  }

  /** Demande la fermeture du terminal (commande exit). */
  requestExit(): void {
    this.exited = true;
  }

  /** Demande l'effacement de l'écran (commande clear). */
  requestClear(): void {
    this.cleared = true;
  }

  private finish(stdout: string, status: number, outFile: { path: string | null; append: boolean }): { stdout: string; status: number } {
    if (outFile.path === null) return { stdout, status };
    const failure = this.redirectWrite(outFile.path, stdout, true);
    if (failure !== null) {
      this.write(failure);
      return { stdout: '', status: 1 };
    }
    return { stdout: '', status };
  }

  private redirectWrite(path: string, text: string, append: boolean): string | null {
    try {
      this.fs.writeFile(this.actor(), this.cwd, path, text, append);
      return null;
    } catch (error) {
      return `bash: ${path}: ${error instanceof FsError ? error.message : 'error'}\n`;
    }
  }

  private openRedirect(
    redirect: Redirect,
    outFile: { path: string | null; append: boolean },
    errFile: { path: string | null; append: boolean },
    setInput: (text: string) => void,
  ): string | null {
    if (redirect.target === null) return null;
    const targets = this.expand(redirect.target);
    if (targets.length !== 1) return 'bash: ambiguous redirect\n';
    const path = targets[0] as string;
    try {
      if (redirect.mode === 'read') {
        setInput(this.fs.readFile(this.actor(), this.cwd, path));
        return null;
      }
      // Création ou vidage immédiat du fichier ; le contenu est ajouté après l'exécution.
      this.fs.writeFile(this.actor(), this.cwd, path, '', redirect.mode === 'append');
      const slot = redirect.fd === 2 ? errFile : outFile;
      slot.path = path;
      slot.append = redirect.mode === 'append';
      return null;
    } catch (error) {
      return `bash: ${path}: ${error instanceof FsError ? error.message : 'error'}\n`;
    }
  }

  // --- Développement des mots ----------------------------------------------------------

  /** Valeur d'une variable ($? donne le code de sortie de la dernière commande). */
  variable(name: string): string {
    return name === '?' ? String(this.lastStatus) : (this.env.get(name) ?? '');
  }

  /**
   * Transforme un mot en arguments : remplace les variables, découpe ce qui n'est pas
   * entre guillemets, puis développe les jokers (*, ?, [abc]).
   */
  expand(word: Word, glob = true): string[] {
    const fields: Field[] = [];
    let current: Field | null = null;
    const push = (text: string, active: boolean): void => {
      current ??= { text: '', glob: [] };
      current.text += text;
      for (let i = 0; i < text.length; i++) current.glob.push(active && '*?['.includes(text[i] as string));
    };
    const cut = (): void => {
      if (current !== null) fields.push(current);
      current = null;
    };

    word.forEach((segment, index) => {
      if (segment.variable !== undefined) {
        const value = this.variable(segment.variable);
        if (segment.quoted) {
          push(value, false);
        } else {
          // Variable hors guillemets : sa valeur est découpée sur les espaces.
          const parts = value.split(/[ \t\n]+/);
          parts.forEach((part, partIndex) => {
            if (partIndex > 0) cut();
            if (part !== '') push(part, true);
          });
        }
      } else if (segment.quoted) {
        push(segment.text, false);
      } else {
        let text = segment.text;
        // « ~ » en début de mot : dossier personnel.
        if (index === 0 && (text === '~' || text.startsWith('~/'))) {
          push(this.env.get('HOME') ?? '/', false);
          text = text.slice(1);
        }
        push(text, true);
      }
    });
    cut();

    const result: string[] = [];
    for (const field of fields) {
      if (glob && field.glob.includes(true)) {
        const matches = this.glob(field);
        if (matches.length > 0) {
          result.push(...matches);
          continue;
        }
      }
      result.push(field.text);
    }
    return result;
  }

  /** Développe un joker en noms de fichiers existants (liste vide si rien ne correspond). */
  private glob(field: Field): string[] {
    const actor = this.actor();
    // Découpage en composants de chemin, en gardant l'information « joker actif » par caractère.
    const parts: Field[] = [];
    let part: Field = { text: '', glob: [] };
    for (let i = 0; i < field.text.length; i++) {
      if (field.text[i] === '/') {
        parts.push(part);
        part = { text: '', glob: [] };
      } else {
        part.text += field.text[i];
        part.glob.push(field.glob[i] as boolean);
      }
    }
    parts.push(part);
    const absolute = field.text.startsWith('/');
    let candidates: string[] = [absolute ? '/' : ''];
    parts.forEach((component, index) => {
      if (component.text === '') return; // « // » ou « / » initial
      const next: string[] = [];
      for (const base of candidates) {
        const join = (name: string): string => (base === '' ? name : base.endsWith('/') ? `${base}${name}` : `${base}/${name}`);
        if (!component.glob.includes(true)) {
          const path = join(component.text);
          if (index < parts.length - 1 || this.fs.exists(actor, this.cwd, path, false)) next.push(path);
          continue;
        }
        let names: string[];
        try {
          names = this.fs.readdir(actor, this.cwd, base === '' ? '.' : base);
        } catch {
          continue;
        }
        for (const name of names) {
          // Un fichier caché n'est trouvé que si le motif commence lui-même par un point.
          if (name.startsWith('.') && !component.text.startsWith('.')) continue;
          if (matchGlob(component, name)) next.push(join(name));
          if (next.length > this.limits.maxGlob) break;
        }
      }
      candidates = next.slice(0, this.limits.maxGlob);
    });
    return candidates.filter((path) => path !== '' && this.fs.exists(actor, this.cwd, path, false));
  }

  /** Change de dossier (commande cd). Retourne un message d'erreur, ou null. */
  changeDirectory(target: string): string | null {
    try {
      const inode = this.fs.resolve(this.actor(), this.cwd, target);
      if (inode.type !== 'dir') return 'Not a directory';
      if (!this.fs.allows(this.actor(), inode, 1)) return 'Permission denied';
      this.env.set('OLDPWD', this.cwd);
      this.cwd = normalizePath(this.cwd, target);
      this.env.set('PWD', this.cwd);
      return null;
    } catch (error) {
      return error instanceof FsError ? error.message : 'error';
    }
  }
}

/** Motif dont tous les caractères spéciaux sont actifs (pour find -name, par exemple). */
export function globField(text: string): Field {
  return { text, glob: [...text].map((c) => '*?['.includes(c)) };
}

/** Compare un nom à un motif à jokers. Les noms sont courts : un simple retour arrière suffit. */
export function matchGlob(pattern: Field, name: string): boolean {
  const p = pattern.text;
  const active = pattern.glob;
  let steps = 0;
  const match = (pi: number, ni: number): boolean => {
    if (++steps > 20_000) return false; // garde-fou contre un motif pathologique
    while (pi < p.length) {
      const c = p[pi] as string;
      if (active[pi] && c === '*') {
        // Plusieurs « * » de suite valent un seul.
        while (pi + 1 < p.length && active[pi + 1] && p[pi + 1] === '*') pi++;
        if (pi === p.length - 1) return true;
        for (let k = ni; k <= name.length; k++) if (match(pi + 1, k)) return true;
        return false;
      }
      if (ni >= name.length) return false;
      if (active[pi] && c === '?') {
        pi++;
        ni++;
      } else if (active[pi] && c === '[') {
        const end = p.indexOf(']', pi + 2);
        if (end === -1) {
          if (c !== name[ni]) return false;
          pi++;
          ni++;
          continue;
        }
        let set = p.slice(pi + 1, end);
        const negate = set.startsWith('!') || set.startsWith('^');
        if (negate) set = set.slice(1);
        let found = false;
        for (let k = 0; k < set.length; k++) {
          if (set[k + 1] === '-' && k + 2 < set.length) {
            if ((set[k] as string) <= (name[ni] as string) && (name[ni] as string) <= (set[k + 2] as string)) found = true;
            k += 2;
          } else if (set[k] === name[ni]) {
            found = true;
          }
        }
        if (found === negate) return false;
        pi = end + 1;
        ni++;
      } else {
        if (c !== name[ni]) return false;
        pi++;
        ni++;
      }
    }
    return ni === name.length;
  };
  return match(0, 0);
}
