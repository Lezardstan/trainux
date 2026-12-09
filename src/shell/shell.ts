// Interpréteur du faux shell.
//
// Une ligne est analysée (parser.ts), ses mots sont développés (variables, jokers), puis
// chaque commande est cherchée dans une table de fonctions écrites pour le simulateur.
// Aucun programme réel n'est lancé : une « commande » n'est qu'une fonction qui lit et
// modifie le système de fichiers simulé (vfs.ts).

import { ArithError, evaluate, type ArithScope } from './arith.js';
import { parse, type ListItem, type Redirect, type SimpleCommand, type UnsupportedSyntax, type Word } from './parser.js';
import { Regex, RegexBudget, RegexBudgetError } from './regex.js';
import { parseScript, type Assignment, type CondExpr, type Heredoc, type Node, type Param, type ScriptUnsupported, type Seg, type SRedirect, type SWord } from './script-parser.js';
import { createSystemState, type SystemState } from './system.js';
import { EXEC, FsError, normalizePath, PLAYER, READ, WRITE, type Actor, type Inode, type Vfs } from './vfs.js';

export type ShellLocale = 'fr' | 'en';

export interface Ctx {
  /** Arguments, sans le nom de la commande. */
  readonly args: readonly string[];
  /** Nom sous lequel la commande a été appelée. */
  readonly name: string;
  /** Entrée standard, lue d'un coup (la lecture vide le flux). */
  readonly stdin: string;
  /** Entrée standard comme flux (lecture ligne par ligne : read). */
  readonly input: InStream;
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
  /** Mode script : durée maximale d'une exécution, en millisecondes. */
  readonly maxMillis?: number;
}

/** Nombre maximal d'arguments d'une commande, après développement des jokers. */
const MAX_ARGS = 4096;

export const DEFAULT_SHELL_LIMITS: ShellLimits = { maxOutput: 64 * 1024, maxCommands: 64, maxGlob: 1000, maxHistory: 200, maxPipe: 1024 * 1024, regexSteps: 400_000 };

/** Mode script : une exécution peut compter des milliers d'étapes (boucles). */
export const SCRIPT_SHELL_LIMITS: ShellLimits = { ...DEFAULT_SHELL_LIMITS, maxCommands: 100_000, regexSteps: 2_000_000, maxMillis: 2000 };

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
    tooManySteps: 'trainux: trop d\'étapes (boucle infinie ?), exécution arrêtée par le simulateur',
    tooSlow: 'trainux: exécution trop longue, arrêtée par le simulateur',
    interpreter: (path: string, interp: string) => `trainux: ${path} : interpréteur « ${interp} » non géré (seul bash est simulé)`,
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
    tooManySteps: 'trainux: too many steps (endless loop?), stopped by the simulator',
    tooSlow: 'trainux: run took too long, stopped by the simulator',
    interpreter: (path: string, interp: string) => `trainux: ${path}: interpreter "${interp}" not handled (only bash is simulated)`,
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

const SCRIPT_SYNTAX_NAMES: Readonly<Record<ScriptUnsupported, Record<ShellLocale, string>>> = {
  background: { fr: 'tâche de fond &', en: 'background job &' },
  procsubst: { fr: 'substitution de processus <(...) >(...)', en: 'process substitution <(...) >(...)' },
  select: { fr: 'select', en: 'select' },
  coproc: { fr: 'coproc', en: 'coproc' },
  time: { fr: 'time', en: 'time' },
  redirect: { fr: 'cette redirection', en: 'this redirection' },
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
  'trap', 'getopts', 'expr', 'bc', 'wait', 'jobs',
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
  /** Mode script : tableaux et fonctions gardés entre deux lignes. */
  arrays?: Array<[string, string[]]>;
  functions?: Array<[string, Node]>;
}

/** Entrée standard d'une commande : lue d'un coup, ou ligne par ligne (read). */
export class InStream {
  private pos = 0;
  constructor(private readonly text: string) {}
  /** Tout ce qui reste. */
  rest(): string {
    const out = this.text.slice(this.pos);
    this.pos = this.text.length;
    return out;
  }
  /** Ligne suivante (sans le séparateur), ou null à la fin. complete : séparateur trouvé. */
  line(delimiter = '\n'): { text: string; complete: boolean } | null {
    if (this.pos >= this.text.length) return null;
    const end = this.text.indexOf(delimiter, this.pos);
    if (end === -1) {
      const text = this.text.slice(this.pos);
      this.pos = this.text.length;
      return { text, complete: false };
    }
    const text = this.text.slice(this.pos, end);
    this.pos = end + delimiter.length;
    return { text, complete: true };
  }
  /** n caractères au plus. */
  chars(n: number): string | null {
    if (this.pos >= this.text.length) return null;
    const text = this.text.slice(this.pos, this.pos + n);
    this.pos += text.length;
    return text;
  }
}

type Sink = (text: string) => void;

interface IO {
  readonly stdin: InStream;
  readonly out: Sink;
  readonly err: Sink;
  /** Vrai si la sortie va à l'écran. */
  readonly tty: boolean;
}

/** Signaux du mode script : ils traversent les commandes jusqu'à la construction concernée. */
export class ControlSignal extends Error {}
export class LoopSignal extends ControlSignal {
  constructor(
    public levels: number,
    readonly next: boolean,
  ) {
    super('loop');
  }
}
export class ReturnSignal extends ControlSignal {
  constructor(readonly status: number) {
    super('return');
  }
}
export class ExitSignal extends ControlSignal {
  constructor(readonly status: number) {
    super('exit');
  }
}
/** Garde-fou atteint : tout s'arrête. */
class AbortSignal extends ControlSignal {}
/** Erreur de développement (${x:?}, calcul invalide…) : la commande échoue. */
class ExpansionError extends ControlSignal {}

const EMPTY_IO_TEXT = '';
const PID = 4242;
const MAX_FUNCTION_DEPTH = 100;
const MAX_SUBST_DEPTH = 20;
const MAX_VARS = 1000;

interface Snapshot {
  cwd: string;
  env: Map<string, string>;
  arrays: Map<string, string[]>;
  functions: Map<string, Node>;
  positional: string[];
  readonly: Set<string>;
  options: { errexit: boolean; nounset: boolean; xtrace: boolean };
}

export class Shell {
  cwd: string;
  readonly env = new Map<string, string>();
  readonly history: string[] = [];
  lastStatus = 0;
  readonly user: string;
  readonly sys: SystemState;
  /** Mode script : boucles, conditions, fonctions, $(...)… (défi du jour). */
  readonly scripting: boolean;
  readonly arrays = new Map<string, string[]>();
  readonly functions = new Map<string, Node>();
  private readonlyVars = new Set<string>();
  positional: string[] = [];
  /** Valeur de $0. */
  scriptName = 'bash';
  readonly options = { errexit: false, nounset: false, xtrace: false };
  private exited = false;
  /** Budget des expressions régulières, commun à toutes les commandes de la ligne en cours. */
  regexBudget = new RegexBudget(0);
  private output = '';
  private truncated = false;
  private executed: string[] = [];
  private flagged: string[] = [];
  private cleared = false;
  private budget = 0;
  private deadline = 0;
  private aborted = false;
  private condDepth = 0;
  private loopDepth = 0;
  private functionDepth = 0;
  private substDepth = 0;
  /** > 0 pendant l'exécution d'un script (exit termine le script, pas le terminal). */
  private scriptDepth = 0;
  private subshellDepth = 0;
  private localFrames: Array<Map<string, string | undefined>> = [];
  /** Code de la dernière substitution de commande (pour « x=$(cmd) »). */
  private substStatus: number | null = null;
  /** La dernière liste && / || ne s'est pas terminée par sa dernière commande (set -e l'ignore). */
  private shortCircuit = false;
  private random = 12345;
  private currentErr: Sink = () => {};
  private currentLine = 0;

  constructor(
    readonly fs: Vfs,
    readonly commands: ReadonlyMap<string, CommandDef>,
    readonly locale: ShellLocale = 'fr',
    readonly limits: ShellLimits = DEFAULT_SHELL_LIMITS,
    state?: ShellState,
    options: { scripting?: boolean } = {},
  ) {
    this.scripting = options.scripting === true;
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
      for (const [key, value] of state.arrays ?? []) this.arrays.set(key, [...value]);
      for (const [key, value] of state.functions ?? []) this.functions.set(key, value);
    }
  }

  /** État à garder entre deux lignes (avec celui du système de fichiers). */
  state(): ShellState {
    const base: ShellState = { cwd: this.cwd, env: [...this.env], history: [...this.history], lastStatus: this.lastStatus, user: this.user, sys: this.sys };
    if (!this.scripting) return base;
    return { ...base, arrays: [...this.arrays].map(([k, v]) => [k, [...v]]), functions: [...this.functions] };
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

  private begin(): void {
    this.output = '';
    this.truncated = false;
    this.executed = [];
    this.flagged = [];
    this.cleared = false;
    this.exited = false;
    this.aborted = false;
    this.regexBudget = new RegexBudget(this.limits.regexSteps);
    this.budget = this.limits.maxCommands;
    this.deadline = Date.now() + (this.limits.maxMillis ?? 2000);
    this.condDepth = 0;
    this.loopDepth = 0;
    this.functionDepth = 0;
    this.substDepth = 0;
    this.subshellDepth = 0;
    this.localFrames = [];
    this.shortCircuit = false;
  }

  private result(pipes: number): RunResult {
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

  private screen(): IO {
    const write = (text: string): void => this.write(text);
    return { stdin: new InStream(EMPTY_IO_TEXT), out: write, err: write, tty: true };
  }

  /** Exécute une ligne saisie par le joueur. */
  run(line: string): RunResult {
    this.begin();
    const trimmed = line.trim();
    if (trimmed !== '') {
      this.history.push(trimmed.slice(0, 500));
      if (this.history.length > this.limits.maxHistory) this.history.shift();
    }

    let program: Node | null = null;
    if (this.scripting) {
      const parsed = parseScript(line);
      if (parsed.ok) program = parsed.program;
      else this.parseFailure(parsed, null);
    } else {
      const parsed = parse(line);
      if (!parsed.ok) {
        if (parsed.kind === 'unsupported') {
          const what = SYNTAX_NAMES[parsed.detail][this.locale];
          this.flagged.push(`syntax:${parsed.detail}`);
          this.write(`${this.text.syntax(what)}\n`);
        } else {
          this.write(parsed.detail === 'line too long' ? `${this.text.tooLong}\n` : `bash: ${parsed.detail}\n`);
        }
        this.lastStatus = 2;
      } else program = fromLine(parsed.items);
    }
    if (program === null) return this.result(0);
    this.execTop(program, this.screen(), false);
    return this.result(countPipes(program));
  }

  /**
   * Exécute un script complet, comme « bash script.sh arg1 arg2 » : exit arrête le script,
   * les erreurs de syntaxe sont signalées avec leur numéro de ligne.
   */
  runScript(source: string, args: readonly string[] = [], name = 'script.sh'): RunResult {
    this.begin();
    const parsed = parseScript(source);
    if (!parsed.ok) {
      this.parseFailure(parsed, name);
      return this.result(0);
    }
    const saved = { positional: this.positional, name: this.scriptName };
    this.positional = [...args];
    this.scriptName = name;
    this.scriptDepth++;
    try {
      this.execTop(parsed.program, this.screen(), true);
    } finally {
      this.scriptDepth--;
      this.positional = saved.positional;
      this.scriptName = saved.name;
    }
    return this.result(countPipes(parsed.program));
  }

  private parseFailure(parsed: Extract<ReturnType<typeof parseScript>, { ok: false }>, file: string | null, err: Sink = (t) => this.write(t)): void {
    const where = file === null ? 'bash' : `${file}: line ${parsed.line}`;
    if (parsed.kind === 'unsupported') {
      this.flagged.push(`syntax:${parsed.detail}`);
      const what = SCRIPT_SYNTAX_NAMES[parsed.detail][this.locale];
      err(`${this.text.syntax(what)}${file === null ? '' : ` (${file}, ${this.locale === 'fr' ? 'ligne' : 'line'} ${parsed.line})`}\n`);
    } else {
      err(parsed.detail === 'script too long' ? `${this.text.tooLong}\n` : `${where}: ${parsed.detail}\n`);
    }
    this.lastStatus = 2;
  }

  private execTop(program: Node, io: IO, script: boolean): void {
    try {
      this.lastStatus = this.exec(program, io);
    } catch (error) {
      if (error instanceof ExitSignal) this.lastStatus = error.status;
      else if (error instanceof AbortSignal) this.lastStatus = 1;
      else if (error instanceof ReturnSignal) this.lastStatus = error.status;
      else if (error instanceof LoopSignal) this.lastStatus = 0;
      else if (error instanceof ExpansionError) this.lastStatus = 1;
      else throw error;
      if (error instanceof ExitSignal && !script && this.subshellDepth === 0) this.exited = true;
    }
  }

  // --- Exécution de l'arbre ------------------------------------------------------------------

  /** Compte une étape ; arrête tout si un garde-fou est atteint. */
  private step(io: IO): boolean {
    if (this.aborted) throw new AbortSignal('abort');
    if (this.budget-- <= 0) {
      if (!this.scripting) {
        io.err(`${this.text.tooMany}\n`);
        return false;
      }
      this.aborted = true;
      this.flag('limit:steps');
      this.write(`${this.text.tooManySteps}\n`);
      throw new AbortSignal('steps');
    }
    if (this.scripting && Date.now() > this.deadline) {
      this.aborted = true;
      this.flag('limit:time');
      this.write(`${this.text.tooSlow}\n`);
      throw new AbortSignal('time');
    }
    return true;
  }

  private cond<T>(fn: () => T): T {
    this.condDepth++;
    try {
      return fn();
    } finally {
      this.condDepth--;
    }
  }

  private exec(node: Node, io: IO): number {
    switch (node.type) {
      case 'list': {
        let status = this.lastStatus;
        for (const item of node.items) {
          this.shortCircuit = false;
          status = this.exec(item, io);
          this.lastStatus = status;
          if (status !== 0 && this.options.errexit && this.condDepth === 0 && !this.shortCircuit && this.scripting) throw new ExitSignal(status);
        }
        return status;
      }
      case 'andor': {
        const nodes = [node.first, ...node.rest.map((r) => r.node)];
        let status = this.cond(() => this.exec(node.first, io));
        this.lastStatus = status;
        let lastRan = 0;
        node.rest.forEach((link, index) => {
          if ((link.op === '&&' && status === 0) || (link.op === '||' && status !== 0)) {
            const final = index === node.rest.length - 1;
            status = final ? this.exec(link.node, io) : this.cond(() => this.exec(link.node, io));
            this.lastStatus = status;
            lastRan = index + 1;
          }
        });
        this.shortCircuit = lastRan !== nodes.length - 1;
        return status;
      }
      case 'pipeline':
        return this.execPipeline(node, io);
      case 'simple':
        return this.execSimple(node, io);
      case 'func':
        this.functions.set(node.name, node.body);
        return 0;
      default:
        return this.withRedirects(node.redirects, io, (inner) => this.execCompound(node, inner));
    }
  }

  private execPipeline(node: Extract<Node, { type: 'pipeline' }>, io: IO): number {
    let status = 0;
    let input: InStream = io.stdin;
    const run = (): void => {
      node.commands.forEach((command, index) => {
        const last = index === node.commands.length - 1;
        if (last) {
          status = this.stage(command, { ...io, stdin: input }, node.commands.length > 1);
          return;
        }
        let buffer = '';
        const out: Sink = (text) => {
          if (buffer.length < this.limits.maxPipe) buffer += text.slice(0, this.limits.maxPipe - buffer.length);
        };
        this.stage(command, { stdin: input, out, err: io.err, tty: false }, true);
        input = new InStream(buffer);
      });
    };
    if (node.negate) this.cond(run);
    else run();
    if (node.negate) {
      this.shortCircuit = true;
      return status === 0 ? 1 : 0;
    }
    return status;
  }

  /** Une commande d'un tube : en mode script, elle tourne dans un sous-shell. */
  private stage(command: Node, io: IO, piped: boolean): number {
    if (!piped || !this.scripting) return this.exec(command, io);
    return this.subshell(() => this.exec(command, io));
  }

  private snapshot(): Snapshot {
    return {
      cwd: this.cwd,
      env: new Map(this.env),
      arrays: new Map([...this.arrays].map(([k, v]) => [k, [...v]])),
      functions: new Map(this.functions),
      positional: [...this.positional],
      readonly: new Set(this.readonlyVars),
      options: { ...this.options },
    };
  }

  private restore(snapshot: Snapshot): void {
    this.cwd = snapshot.cwd;
    this.env.clear();
    for (const [k, v] of snapshot.env) this.env.set(k, v);
    this.arrays.clear();
    for (const [k, v] of snapshot.arrays) this.arrays.set(k, v);
    this.functions.clear();
    for (const [k, v] of snapshot.functions) this.functions.set(k, v);
    this.positional = snapshot.positional;
    this.readonlyVars = snapshot.readonly;
    Object.assign(this.options, snapshot.options);
  }

  /** Exécute fn dans un sous-shell : les changements de variables et de dossier sont oubliés. */
  private subshell(fn: () => number): number {
    const saved = this.snapshot();
    const frames = this.localFrames;
    this.localFrames = [];
    this.subshellDepth++;
    try {
      return fn();
    } catch (error) {
      if (error instanceof ExitSignal) return error.status;
      if (error instanceof ReturnSignal) return error.status;
      if (error instanceof LoopSignal) return 0;
      throw error;
    } finally {
      this.subshellDepth--;
      this.localFrames = frames;
      this.restore(saved);
    }
  }

  private execCompound(node: Exclude<Node, { type: 'list' | 'andor' | 'pipeline' | 'simple' | 'func' }>, io: IO): number {
    switch (node.type) {
      case 'group':
        return this.exec(node.body, io);
      case 'subshell':
        return this.subshell(() => this.exec(node.body, io));
      case 'if': {
        for (const clause of node.clauses) {
          const status = this.cond(() => this.exec(clause.cond, io));
          if (status === 0) return this.exec(clause.body, io);
        }
        return node.otherwise === null ? 0 : this.exec(node.otherwise, io);
      }
      case 'for': {
        const values = node.words === null ? [...this.positional] : this.expandWords(node.words);
        return this.loop(io, (body) => {
          for (const value of values) {
            this.setVar(node.name, value);
            if (!body()) break;
          }
        }, node.body);
      }
      case 'cfor': {
        this.arith(node.init, io);
        return this.loop(io, (body) => {
          for (;;) {
            if (this.expandString(node.cond).trim() !== '' && this.arith(node.cond, io) === 0n) break;
            if (!body()) break;
            this.arith(node.step, io);
          }
        }, node.body);
      }
      case 'while':
        return this.loop(io, (body) => {
          for (;;) {
            const status = this.cond(() => this.exec(node.cond, io));
            if (node.until ? status === 0 : status !== 0) break;
            if (!body()) break;
          }
        }, node.body);
      case 'case': {
        const value = this.expandString(node.word);
        for (const item of node.items) {
          if (item.patterns.some((pattern) => matchGlob(this.expandPattern(pattern), value))) {
            return item.body === null ? 0 : this.exec(item.body, io);
          }
        }
        return 0;
      }
      case 'arith': {
        this.currentLine = node.line;
        if (!this.step(io)) return 1;
        try {
          return this.arith(node.expr, io) !== 0n ? 0 : 1;
        } catch (error) {
          if (error instanceof ExpansionError) return 1;
          throw error;
        }
      }
      case 'cond': {
        this.currentLine = node.line;
        if (!this.step(io)) return 1;
        this.currentErr = io.err;
        try {
          return this.evalCond(node.expr) ? 0 : 1;
        } catch (error) {
          if (error instanceof ExpansionError) return 2;
          throw error;
        }
      }
    }
  }

  /**
   * Boucle : drive appelle body() à chaque tour ; body() retourne faux pour sortir (break).
   * Le code de sortie est celui de la dernière commande du corps.
   */
  private loop(io: IO, drive: (body: () => boolean) => void, bodyNode: Node): number {
    let status = 0;
    this.loopDepth++;
    try {
      drive(() => {
        if (!this.step(io)) return false;
        try {
          status = this.exec(bodyNode, io);
          return true;
        } catch (error) {
          if (!(error instanceof LoopSignal)) throw error;
          if (error.levels > 1) {
            error.levels--;
            throw error;
          }
          status = 0;
          return error.next;
        }
      });
    } finally {
      this.loopDepth--;
    }
    return status;
  }

  /** Commandes break et continue. */
  breakLoop(levels: number, next: boolean): never | number {
    if (this.loopDepth === 0) return 0;
    throw new LoopSignal(Math.min(levels, this.loopDepth), next);
  }

  get inLoop(): boolean {
    return this.loopDepth > 0;
  }

  get inFunction(): boolean {
    return this.functionDepth > 0;
  }

  /** Vrai dans un script ou un sous-shell : exit n'y ferme pas le terminal. */
  get inScript(): boolean {
    return this.scriptDepth > 0 || this.subshellDepth > 0;
  }

  private execSimple(node: Extract<Node, { type: 'simple' }>, io: IO): number {
    this.currentLine = node.line;
    if (!this.step(io)) return 1;
    this.currentErr = io.err;
    this.substStatus = null;
    let argv: string[];
    try {
      argv = this.expandWords(node.words);
    } catch (error) {
      if (error instanceof ExpansionError) return 1;
      throw error;
    }
    if (argv.length > MAX_ARGS) {
      io.err(`${this.prefix()}: ${argv[0] ?? ''}: Argument list too long\n`);
      return 126;
    }
    return this.withRedirects(node.redirects, io, (inner) => {
      try {
        if (argv.length === 0) {
          for (const assignment of node.assignments) this.assign(assignment, inner);
          return this.substStatus ?? 0;
        }
        // NOM=valeur devant une commande : visible par la commande seulement.
        const saved: Array<[string, string | undefined]> = [];
        for (const assignment of node.assignments) {
          if (!NAME_RE.test(assignment.name)) continue;
          saved.push([assignment.name, this.env.get(assignment.name)]);
          this.assign(assignment, inner);
        }
        try {
          if (this.options.xtrace) inner.err(`+ ${argv.join(' ')}\n`);
          return this.invoke(argv, inner);
        } finally {
          for (const [name, value] of saved) {
            if (value === undefined) this.env.delete(name);
            else this.env.set(name, value);
          }
        }
      } catch (error) {
        if (error instanceof ExpansionError) return 1;
        throw error;
      }
    });
  }

  private invoke(argv: string[], io: IO): number {
    const name = argv[0] as string;
    const args = argv.slice(1);
    if (this.scripting) {
      const fn = this.functions.get(name);
      if (fn !== undefined) return this.callFunction(name, fn, args, io);
    }
    return this.dispatch(name, args, io.stdin, io.out, io.err, false, io.tty);
  }

  private callFunction(name: string, body: Node, args: string[], io: IO): number {
    if (this.functionDepth >= MAX_FUNCTION_DEPTH) {
      io.err(`${this.prefix()}: ${name}: maximum function nesting level exceeded (${MAX_FUNCTION_DEPTH})\n`);
      this.aborted = true;
      throw new AbortSignal('depth');
    }
    this.executed.length < 1000 && this.executed.push(name);
    const saved = this.positional;
    this.positional = args;
    this.functionDepth++;
    this.localFrames.push(new Map());
    try {
      return this.exec(body, io);
    } catch (error) {
      if (error instanceof ReturnSignal) return error.status;
      throw error;
    } finally {
      const frame = this.localFrames.pop() as Map<string, string | undefined>;
      for (const [key, value] of frame) {
        if (value === undefined) this.env.delete(key);
        else this.env.set(key, value);
      }
      this.functionDepth--;
      this.positional = saved;
    }
  }

  /** Commande return. */
  returnFrom(status: number): never {
    throw new ReturnSignal(status & 255);
  }

  /** Commande exit dans un script ou un sous-shell. */
  exitScript(status: number): never {
    throw new ExitSignal(status & 255);
  }

  /** Commande local : la variable retrouve son ancienne valeur à la fin de la fonction. */
  declareLocal(name: string, value: string | undefined): void {
    const frame = this.localFrames[this.localFrames.length - 1];
    if (frame !== undefined && !frame.has(name)) frame.set(name, this.env.get(name));
    if (value !== undefined) this.setVar(name, value);
    else if (frame !== undefined) this.env.set(name, this.env.get(name) ?? '');
  }

  // --- Redirections ----------------------------------------------------------------------------

  private withRedirects(redirects: readonly SRedirect[], io: IO, fn: (io: IO) => number): number {
    if (redirects.length === 0) return fn(io);
    let { stdin, out, err, tty } = io;
    const files: Array<{ path: string; text: string }> = [];
    const fileSink = (path: string): Sink => {
      const entry = { path, text: '' };
      files.push(entry);
      return (text) => {
        if (entry.text.length < this.limits.maxPipe) entry.text += text.slice(0, this.limits.maxPipe - entry.text.length);
      };
    };
    for (const redirect of redirects) {
      try {
        switch (redirect.mode) {
          case 'dup':
            if (redirect.fd === 2 && redirect.to === 1) err = out;
            else if (redirect.fd === 1 && redirect.to === 2) {
              out = err;
              tty = false;
            }
            break;
          case 'heredoc':
            stdin = new InStream(this.expandString((redirect.heredoc as Heredoc).body));
            break;
          case 'herestring':
            stdin = new InStream(`${this.expandString(redirect.target as SWord)}\n`);
            break;
          default: {
            const targets = this.expandWords([redirect.target as SWord]);
            if (targets.length !== 1) {
              io.err('bash: ambiguous redirect\n');
              return 1;
            }
            const path = targets[0] as string;
            try {
              if (redirect.mode === 'read') {
                stdin = new InStream(this.fs.readFile(this.actor(), this.cwd, path));
                break;
              }
              const append = redirect.mode === 'append' || redirect.mode === 'bothAppend';
              // Création ou vidage immédiat du fichier ; le contenu est ajouté après l'exécution.
              this.fs.writeFile(this.actor(), this.cwd, path, '', append);
              const sink = fileSink(path);
              if (redirect.mode === 'both' || redirect.mode === 'bothAppend') {
                out = sink;
                err = sink;
                tty = false;
              } else if (redirect.fd === 2) err = sink;
              else {
                out = sink;
                tty = false;
              }
            } catch (error) {
              io.err(`${this.prefix()}: ${path}: ${error instanceof FsError ? error.message : 'error'}\n`);
              return 1;
            }
          }
        }
      } catch (error) {
        if (error instanceof ExpansionError) return 1;
        throw error;
      }
    }
    let status: number;
    try {
      status = fn({ stdin, out, err, tty });
    } finally {
      for (const file of files) {
        try {
          if (file.text !== '') this.fs.writeFile(this.actor(), this.cwd, file.path, file.text, true);
        } catch (error) {
          io.err(`${this.prefix()}: ${file.path}: ${error instanceof FsError ? error.message : 'error'}\n`);
        }
      }
    }
    return status;
  }

  /** Cherche et exécute une commande. sudo rappelle cette méthode avec root = vrai. */
  dispatch(
    name: string,
    args: readonly string[],
    stdin: string | InStream,
    out: (text: string) => void,
    err: (text: string) => void,
    root: boolean,
    tty: boolean,
  ): number {
    const stream = typeof stdin === 'string' ? new InStream(stdin) : stdin;
    if (name.includes('/')) {
      if (this.scripting) return this.runFile(name, args, { stdin: stream, out, err, tty }, false, name, root);
      const exists = this.fs.exists(this.actor(root), this.cwd, name);
      this.flagged.push('script');
      err(exists ? `${this.text.script(name)}\n` : `${this.prefix()}: ${name}: No such file or directory\n`);
      return exists ? 126 : 127;
    }
    const definition = this.commands.get(name);
    if (definition === undefined) {
      if (KNOWN_UNAVAILABLE.has(name)) {
        this.flagged.push(`command:${name}`);
        err(`${this.text.unavailable(name)}\n`);
        return 127;
      }
      err(`${this.prefix()}: ${name}: command not found\n`);
      return 127;
    }
    if (this.executed.length < 1000) this.executed.push(name);
    const shell = this;
    const actor = this.actor(root);
    let input: string | null = null;
    try {
      return definition.run({
        args,
        name,
        get stdin(): string {
          input ??= stream.rest();
          return input;
        },
        input: stream,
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
      if (error instanceof ControlSignal) throw error;
      if (error instanceof RegexBudgetError) {
        // Motif trop coûteux : la commande est arrêtée, la session continue.
        this.flagged.push(`regex:${name}`);
        err(`${this.text.regex(name)}\n`);
        return 2;
      }
      if (error instanceof ArithError) {
        err(`${this.prefix()}: ${name}: ${error.message}\n`);
        return 1;
      }
      // Filet de sécurité : une erreur imprévue dans une commande ne casse pas la session.
      const reason = error instanceof FsError ? error.message : 'internal error';
      err(`bash: ${reason}\n`);
      return 1;
    }
  }

  /**
   * Lance un fichier script : « ./x.sh », « bash x.sh » ou « source x.sh » (inPlace : dans le
   * shell courant, sans sous-shell).
   */
  runFile(path: string, args: readonly string[], io: IO, inPlace: boolean, shown: string = path, root = false): number {
    const actor = this.actor(root);
    let inode: Inode;
    try {
      inode = this.fs.resolve(actor, this.cwd, path);
    } catch (error) {
      io.err(`${this.prefix()}: ${shown}: ${error instanceof FsError ? error.message : 'error'}\n`);
      return 127;
    }
    if (inode.type === 'dir') {
      io.err(`${this.prefix()}: ${shown}: Is a directory\n`);
      return 126;
    }
    const direct = !inPlace && shown === path && path.includes('/');
    if (direct && !this.fs.allows(actor, inode, EXEC)) {
      io.err(`${this.prefix()}: ${shown}: Permission denied\n`);
      return 126;
    }
    let source: string;
    try {
      source = this.fs.readFile(actor, this.cwd, path);
    } catch (error) {
      io.err(`${this.prefix()}: ${shown}: ${error instanceof FsError ? error.message : 'error'}\n`);
      return 126;
    }
    if (direct && source.startsWith('#!')) {
      const interpreter = (source.split('\n')[0] as string).slice(2).trim();
      if (!/^(\/usr)?\/bin\/(env\s+)?(ba)?sh\b/.test(interpreter)) {
        io.err(`${this.text.interpreter(shown, interpreter)}\n`);
        return 126;
      }
    }
    const parsed = parseScript(source);
    if (!parsed.ok) {
      this.parseFailure(parsed, shown, io.err);
      return 2;
    }
    if (this.scriptDepth > 20) {
      io.err(`${this.prefix()}: ${shown}: too many nested scripts\n`);
      return 1;
    }
    this.executed.length < 1000 && this.executed.push(shown);
    const savedPositional = this.positional;
    const savedName = this.scriptName;
    this.scriptDepth++;
    try {
      if (inPlace) {
        if (args.length > 0) this.positional = [...args];
        try {
          return this.exec(parsed.program, io);
        } catch (error) {
          if (error instanceof ReturnSignal) return error.status;
          throw error;
        }
      }
      return this.subshell(() => {
        this.positional = [...args];
        this.scriptName = shown;
        const frames = this.functionDepth;
        this.functionDepth = 0;
        try {
          return this.exec(parsed.program, io);
        } finally {
          this.functionDepth = frames;
        }
      });
    } finally {
      this.scriptDepth--;
      if (inPlace && args.length > 0) this.positional = savedPositional;
      this.scriptName = savedName;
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

  // --- Variables ---------------------------------------------------------------------------------

  /** Valeur d'une variable ($? donne le code de sortie de la dernière commande). */
  variable(name: string): string {
    const special = this.special(name);
    if (special !== null) return special;
    const array = this.arrays.get(name);
    if (array !== undefined) return array[0] ?? '';
    return this.env.get(name) ?? '';
  }

  private special(name: string): string | null {
    switch (name) {
      case '?':
        return String(this.lastStatus);
      case '#':
        return String(this.positional.length);
      case '@':
      case '*':
        return this.positional.join(' ');
      case '$':
        return String(PID);
      case '!':
        return '';
      case '-':
        return `${this.options.errexit ? 'e' : ''}${this.options.nounset ? 'u' : ''}${this.options.xtrace ? 'x' : ''}hB`;
      case '0':
        return this.scriptName;
      case 'RANDOM':
        if (!this.scripting) return null;
        this.random = (this.random * 1103515245 + 12345) % 2147483648;
        return String(Math.floor(this.random / 65536) % 32768);
      case 'LINENO':
        return this.scripting ? String(this.currentLine) : null;
      case 'UID':
      case 'EUID':
        return this.scripting ? String(this.fs.users.get(this.user)?.uid ?? 1000) : null;
      default:
        if (/^[1-9][0-9]*$/.test(name)) return this.positional[Number(name) - 1] ?? '';
        return null;
    }
  }

  /** Vrai si la variable existe (même vide). */
  isSet(name: string): boolean {
    if (name === '@' || name === '*') return this.positional.length > 0;
    if (/^[1-9][0-9]*$/.test(name)) return Number(name) <= this.positional.length;
    if (this.special(name) !== null) return true;
    return this.env.has(name) || this.arrays.has(name);
  }

  /** Donne une valeur à une variable (affectation, read, for…). */
  setVar(name: string, value: string, index?: number): void {
    if (this.readonlyVars.has(name)) this.readonlyError(name);
    const max = this.scripting ? 64 * 1024 : 4096;
    if (!this.env.has(name) && !this.arrays.has(name) && this.env.size + this.arrays.size >= MAX_VARS) return;
    if (index !== undefined || this.arrays.has(name)) {
      const array = this.arrays.get(name) ?? (this.env.has(name) ? [this.env.get(name) as string] : []);
      const at = index ?? 0;
      if (at < 0 || at > 100_000) throw this.expansionError(`${name}[${at}]: bad array subscript`);
      array[at] = value.slice(0, max);
      this.arrays.set(name, array);
      this.env.delete(name);
      return;
    }
    this.env.set(name, value.slice(0, max));
  }

  setArray(name: string, values: string[], append = false): void {
    if (this.readonlyVars.has(name)) this.readonlyError(name);
    const base = append ? (this.arrays.get(name) ?? (this.env.has(name) ? [this.env.get(name) as string] : [])) : [];
    this.env.delete(name);
    this.arrays.set(name, [...base, ...values].slice(0, 100_000));
  }

  unsetVar(name: string): void {
    if (this.readonlyVars.has(name)) {
      this.currentErr(`${this.prefix()}: unset: ${name}: cannot unset: readonly variable\n`);
      return;
    }
    this.env.delete(name);
    this.arrays.delete(name);
  }

  markReadonly(name: string): void {
    this.readonlyVars.add(name);
  }

  /** Début des messages d'erreur : « bash » au terminal, « script.sh: line 3 » dans un script. */
  prefix(): string {
    return this.scriptDepth > 0 ? `${this.scriptName}: line ${this.currentLine}` : 'bash';
  }

  private readonlyError(name: string): never {
    this.currentErr(`${this.prefix()}: ${name}: readonly variable\n`);
    if (this.inScript) throw new ExitSignal(1);
    throw new ExpansionError('readonly');
  }

  private expansionError(message: string): ExpansionError {
    this.currentErr(`${this.prefix()}: ${message}\n`);
    return new ExpansionError(message);
  }

  private assign(assignment: Assignment, io: IO): void {
    if (assignment.array !== undefined) {
      const values = this.expandWords(assignment.array);
      this.setArray(assignment.name, values, assignment.append);
      return;
    }
    const value = this.expandString(assignment.value, true);
    if (assignment.index !== undefined) {
      const index = Number(this.arith(assignment.index, io));
      const old = assignment.append ? (this.arrays.get(assignment.name)?.[index] ?? '') : '';
      this.setVar(assignment.name, old + value, index);
      return;
    }
    const old = assignment.append ? this.variable(assignment.name) : '';
    if (!this.scripting && !NAME_RE.test(assignment.name)) return;
    this.setVar(assignment.name, old + value);
  }

  /** Commande shift. */
  shift(n: number): boolean {
    if (n > this.positional.length) return false;
    this.positional = this.positional.slice(n);
    return true;
  }

  // --- Calcul et conditions ----------------------------------------------------------------------

  private arithScope(): ArithScope {
    return {
      get: (name) => this.variable(name),
      set: (name, value) => this.setVar(name, value),
    };
  }

  /** Évalue une expression entière (texte déjà développé ou mot à développer). */
  arithmetic(expression: string): bigint {
    return evaluate(expression, this.arithScope());
  }

  private arith(word: SWord, io: IO): bigint {
    const text = this.expandString(word);
    try {
      return evaluate(text, this.arithScope());
    } catch (error) {
      if (!(error instanceof ArithError)) throw error;
      io.err(`${this.prefix()}: ${text.trimStart()}: ${error.message}\n`);
      throw new ExpansionError('arith');
    }
  }

  private evalCond(expr: CondExpr): boolean {
    switch (expr.type) {
      case 'not':
        return !this.evalCond(expr.expr);
      case 'and':
        return this.evalCond(expr.left) && this.evalCond(expr.right);
      case 'or':
        return this.evalCond(expr.left) || this.evalCond(expr.right);
      case 'word':
        return this.expandString(expr.word) !== '';
      case 'unary':
        return testUnary(this, expr.op, this.expandString(expr.arg));
      case 'binary': {
        const left = this.expandString(expr.left);
        if (expr.op === '==' || expr.op === '!=') {
          const found = matchGlob(this.expandPattern(expr.right), left);
          return expr.op === '==' ? found : !found;
        }
        if (expr.op === '=~') {
          const pattern = this.expandRegex(expr.right);
          let regex: Regex;
          try {
            regex = Regex.compile(pattern, { extended: true }, this.regexBudget);
          } catch {
            this.currentErr(`${this.prefix()}: syntax error in regular expression: ${pattern}\n`);
            throw new ExpansionError('regex');
          }
          const match = regex.exec(left);
          if (match === null) {
            this.arrays.delete('BASH_REMATCH');
            return false;
          }
          this.arrays.set('BASH_REMATCH', match.groups.map((g) => g ?? ''));
          return true;
        }
        const right = this.expandString(expr.right);
        if (expr.op === '<') return left < right;
        if (expr.op === '>') return left > right;
        const result = testBinary(this, left, expr.op, right);
        if (result === null) {
          this.currentErr(`${this.prefix()}: ${left}: integer expression expected\n`);
          throw new ExpansionError('cond');
        }
        return result;
      }
    }
  }

  /** Motif à droite de =~ : les parties entre guillemets sont prises à la lettre. */
  private expandRegex(word: SWord): string {
    let out = '';
    for (const segment of word) {
      const value = this.segmentText(segment);
      out += segment.quoted ? value.replace(/[\\^$.|?*+()[\]{}]/g, '\\$&') : value;
    }
    return out;
  }

  // --- Développement des mots ----------------------------------------------------------------------

  private segmentText(segment: Seg): string {
    if (segment.variable !== undefined || segment.param !== undefined) {
      const { values } = this.paramValues(segment);
      return values.join(segment.param?.index === '*' || segment.variable === '*' ? this.ifsJoin() : ' ');
    }
    if (segment.subst !== undefined) return this.commandSubstitution(segment.subst);
    if (segment.arith !== undefined) return String(this.arith(segment.arith, { stdin: new InStream(''), out: () => {}, err: this.currentErr, tty: false }));
    return segment.text;
  }

  private ifsJoin(): string {
    const ifs = this.env.get('IFS');
    return ifs === undefined ? ' ' : (ifs[0] ?? '');
  }

  /**
   * Développe un mot sans découpage ni joker (affectation, case, [[ ]], document en ligne).
   * tilde : « ~ » en tête est remplacé (affectations).
   */
  expandString(word: SWord, tilde = false): string {
    let out = '';
    word.forEach((segment, index) => {
      if (tilde && index === 0 && !segment.quoted && segment.variable === undefined && segment.param === undefined && segment.subst === undefined && segment.arith === undefined && (segment.text === '~' || segment.text.startsWith('~/'))) {
        out += (this.env.get('HOME') ?? '/') + segment.text.slice(1);
        return;
      }
      out += this.segmentText(segment);
    });
    return out;
  }

  /** Motif (case, [[ == ]], ${x#motif}) : seules les parties hors guillemets sont des jokers. */
  private expandPattern(word: SWord): Field {
    const field: Field = { text: '', glob: [] };
    for (const segment of word) {
      const value = this.segmentText(segment);
      const active = !segment.quoted && (segment.subst === undefined || true);
      // Antislash hors guillemets : le caractère suivant est pris à la lettre.
      field.text += value;
      for (let i = 0; i < value.length; i++) field.glob.push(active && '*?['.includes(value[i] as string));
    }
    return field;
  }

  /** Développe une liste de mots en arguments (accolades, variables, découpage, jokers). */
  expandWords(words: readonly SWord[]): string[] {
    const out: string[] = [];
    for (const word of words) {
      const expanded = this.scripting ? braceExpand(word) : [word];
      for (const item of expanded) out.push(...this.expand(item));
      if (out.length > MAX_ARGS * 2) break;
    }
    return out;
  }

  /**
   * Transforme un mot en arguments : remplace les variables, découpe ce qui n'est pas
   * entre guillemets, puis développe les jokers (*, ?, [abc]).
   */
  expand(word: Word | SWord, glob = true): string[] {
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
    const ifs = this.env.get('IFS') ?? ' \t\n';
    const split = (value: string): void => {
      if (ifs === '') {
        if (value !== '') push(value, true);
        return;
      }
      const white = [...ifs].filter((c) => ' \t\n'.includes(c)).join('');
      const hard = [...ifs].filter((c) => !' \t\n'.includes(c));
      let part = '';
      let pendingCut = false;
      let i = 0;
      // Les blancs du début sont ignorés.
      while (i < value.length && white.includes(value[i] as string)) {
        i++;
        pendingCut = true;
      }
      if (pendingCut && current !== null) cut();
      pendingCut = false;
      for (; i < value.length; i++) {
        const c = value[i] as string;
        if (white.includes(c) || hard.includes(c)) {
          if (part !== '') push(part, true);
          part = '';
          // Séparateur dur : il délimite un champ, même vide.
          if (hard.includes(c)) {
            current ??= { text: '', glob: [] };
            cut();
            while (i + 1 < value.length && white.includes(value[i + 1] as string)) i++;
          } else {
            pendingCut = true;
            while (i + 1 < value.length && white.includes(value[i + 1] as string)) i++;
            if (i + 1 < value.length && hard.includes(value[i + 1] as string)) continue;
            cut();
          }
        } else {
          part += c;
        }
      }
      if (part !== '') push(part, true);
    };

    // "$@" ou "${t[@]}" sans aucune valeur ne donne aucun mot : le "" qui ferme les guillemets
    // (segment vide ajouté par l'analyse) ne doit pas en créer un.
    let skipClosingQuote = false;
    word.forEach((segment: Seg, index) => {
      const afterEmptyMulti = skipClosingQuote;
      skipClosingQuote = false;
      if (segment.variable !== undefined || segment.param !== undefined) {
        const { values, multi } = this.paramValues(segment);
        if (segment.quoted) {
          if (multi) {
            if (values.length === 0 && current === null) skipClosingQuote = true;
            values.forEach((value, i) => {
              if (i > 0) cut();
              push(value, false);
            });
          } else push(values.join(segment.variable === '*' || segment.param?.index === '*' || segment.param?.name === '*' ? this.ifsJoin() : ' '), false);
        } else if (this.scripting) {
          values.forEach((value, i) => {
            if (i > 0 && multi) cut();
            split(value);
          });
        } else {
          // Variable hors guillemets : sa valeur est découpée sur les espaces.
          const parts = values.join(' ').split(/[ \t\n]+/);
          parts.forEach((part, partIndex) => {
            if (partIndex > 0) cut();
            if (part !== '') push(part, true);
          });
        }
      } else if (segment.subst !== undefined || segment.arith !== undefined) {
        const value = this.segmentText(segment);
        if (segment.quoted) push(value, false);
        else split(value);
      } else if (segment.quoted) {
        if (afterEmptyMulti && segment.text === '') return;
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

  /** Valeurs d'un paramètre ($x, ${x:-y}, "$@", ${tab[@]}…). multi : un champ par valeur. */
  private paramValues(segment: Seg): { values: string[]; multi: boolean } {
    if (segment.variable !== undefined) {
      const name = segment.variable;
      if (name === '@' || name === '*') return { values: [...this.positional], multi: name === '@' || !segment.quoted };
      this.checkSet(name);
      return { values: [this.variable(name)], multi: false };
    }
    const p = segment.param as Param;
    if (p.indirect) {
      if (p.index === '@' || p.index === '*') {
        const array = this.arrays.get(p.name);
        const keys = array === undefined ? (this.env.has(p.name) ? ['0'] : []) : Object.keys(array);
        return { values: keys, multi: p.index === '@' || !segment.quoted };
      }
      const target = this.variable(p.name);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$|^[1-9][0-9]*$/.test(target)) throw this.expansionError(`${p.name}: invalid indirect expansion`);
      return this.paramValues({ text: '', quoted: segment.quoted, param: { ...p, name: target, indirect: false } });
    }
    // Valeurs de base.
    let values: string[];
    let multi = false;
    let isSet: boolean;
    if (p.name === '@' || p.name === '*' || p.index === '@' || p.index === '*') {
      if (p.name === '@' || p.name === '*') values = [...this.positional];
      else if (this.arrays.has(p.name)) values = (this.arrays.get(p.name) as string[]).filter((v) => v !== undefined);
      else values = this.env.has(p.name) ? [this.env.get(p.name) as string] : [];
      multi = (p.name === '@' || p.index === '@') || !segment.quoted;
      isSet = values.length > 0;
      if (p.length) return { values: [String(values.length)], multi: false };
    } else if (p.index !== undefined) {
      const index = Number(this.arith(p.index as SWord, { stdin: new InStream(''), out: () => {}, err: this.currentErr, tty: false }));
      const array = this.arrays.get(p.name);
      let value: string | undefined;
      if (array !== undefined) value = index < 0 ? array[array.length + index] : array[index];
      else if (index === 0) value = this.env.get(p.name);
      isSet = value !== undefined;
      values = [value ?? ''];
    } else {
      isSet = this.isSet(p.name);
      values = [this.variable(p.name)];
    }
    if (p.length) return { values: [String([...(values[0] ?? '')].length)], multi: false };
    const op = p.op;
    if (op === undefined) {
      if (!isSet) this.checkSet(p.name);
      return { values, multi };
    }
    const empty = !isSet || (values.length === 1 && values[0] === '') || values.length === 0;
    const arg = (): string => this.expandString(p.arg ?? [], true);
    switch (op) {
      case ':-':
      case '-':
        return (op === ':-' ? empty : !isSet) ? { values: [arg()], multi: false } : { values, multi };
      case ':=':
      case '=':
        if (op === ':=' ? empty : !isSet) {
          const value = arg();
          this.setVar(p.name, value);
          return { values: [value], multi: false };
        }
        return { values, multi };
      case ':+':
      case '+':
        return (op === ':+' ? empty : !isSet) ? { values: [], multi: false } : { values: [arg()], multi: false };
      case ':?':
      case '?':
        if (op === ':?' ? empty : !isSet) {
          const message = arg() || (op === ':?' ? 'parameter null or not set' : 'parameter not set');
          this.currentErr(`${this.prefix()}: ${p.name}: ${message}\n`);
          if (this.inScript) throw new ExitSignal(1);
          throw new ExpansionError('unset');
        }
        return { values, multi };
      case ':': {
        const io: IO = { stdin: new InStream(''), out: () => {}, err: this.currentErr, tty: false };
        const offset = Number(this.arith(p.arg ?? [], io));
        const length = p.arg2 === undefined ? null : Number(this.arith(p.arg2, io));
        const cut = (text: string): string => {
          const chars = [...text];
          let start = offset < 0 ? Math.max(0, chars.length + offset) : Math.min(offset, chars.length);
          let end = length === null ? chars.length : length < 0 ? chars.length + length : start + length;
          if (end < start) {
            if (length !== null && length < 0) throw this.expansionError(`${length}: substring expression < 0`);
            end = start;
          }
          start = Math.max(0, start);
          return chars.slice(start, end).join('');
        };
        if (multi) {
          const start = offset < 0 ? Math.max(0, values.length + offset) : offset;
          const end = length === null ? values.length : start + length;
          return { values: values.slice(start, end), multi };
        }
        return { values: values.map(cut), multi };
      }
      case '^^':
      case '^':
      case ',,':
      case ',': {
        const upper = op.startsWith('^');
        const all = op.length === 2;
        const conv = (v: string): string => {
          const f = upper ? (c: string) => c.toUpperCase() : (c: string) => c.toLowerCase();
          return all ? f(v) : f(v.slice(0, 1)) + v.slice(1);
        };
        return { values: values.map(conv), multi };
      }
      case '#':
      case '##':
      case '%':
      case '%%':
        return { values: values.map((v) => this.trimPattern(v, op, this.expandPattern(p.arg ?? []))), multi };
      default: {
        // Remplacement : / // /# /%
        const pattern = this.expandPattern(p.arg ?? []);
        const replacement = this.expandString(p.arg2 ?? []);
        return { values: values.map((v) => this.replacePattern(v, op, pattern, replacement)), multi };
      }
    }
  }

  private checkSet(name: string): void {
    if (!this.options.nounset || !this.scripting) return;
    if (name === '@' || name === '*' || name === '?' || name === '#' || name === '$' || name === '-' || name === '0' || name === '!') return;
    if (this.isSet(name)) return;
    this.currentErr(`${this.prefix()}: ${name}: unbound variable\n`);
    if (this.inScript) throw new ExitSignal(1);
    throw new ExpansionError('unbound');
  }

  private patternBudget = 0;

  private matches(pattern: Field, text: string): boolean {
    if (++this.patternBudget > 200_000) {
      this.patternBudget = 0;
      this.aborted = true;
      this.write(`${this.text.tooManySteps}\n`);
      throw new AbortSignal('pattern');
    }
    return matchGlob(pattern, text);
  }

  private trimPattern(value: string, op: string, pattern: Field): string {
    const n = value.length;
    if (op === '#') {
      for (let i = 0; i <= n; i++) if (this.matches(pattern, value.slice(0, i))) return value.slice(i);
    } else if (op === '##') {
      for (let i = n; i >= 0; i--) if (this.matches(pattern, value.slice(0, i))) return value.slice(i);
    } else if (op === '%') {
      for (let i = n; i >= 0; i--) if (this.matches(pattern, value.slice(i))) return value.slice(0, i);
    } else {
      for (let i = 0; i <= n; i++) if (this.matches(pattern, value.slice(i))) return value.slice(0, i);
    }
    return value;
  }

  private replacePattern(value: string, op: string, pattern: Field, replacement: string): string {
    if (pattern.text === '') return value;
    const n = value.length;
    if (op === '/#') {
      for (let j = n; j >= 0; j--) if (this.matches(pattern, value.slice(0, j))) return replacement + value.slice(j);
      return value;
    }
    if (op === '/%') {
      for (let i = 0; i <= n; i++) if (this.matches(pattern, value.slice(i))) return value.slice(0, i) + replacement;
      return value;
    }
    let out = '';
    let i = 0;
    let replaced = false;
    while (i < n) {
      let found = -1;
      if (!replaced || op === '//') {
        for (let j = n; j > i; j--) {
          if (this.matches(pattern, value.slice(i, j))) {
            found = j;
            break;
          }
        }
      }
      if (found === -1) {
        out += value[i];
        i++;
      } else {
        out += replacement;
        i = found;
        replaced = true;
      }
    }
    return out;
  }

  private commandSubstitution(node: Node): string {
    if (this.substDepth >= MAX_SUBST_DEPTH) {
      this.currentErr('bash: command substitution nested too deeply\n');
      throw new ExpansionError('subst');
    }
    let buffer = '';
    const err = this.currentErr;
    const io: IO = {
      stdin: new InStream(''),
      out: (text) => {
        if (buffer.length < this.limits.maxPipe) buffer += text.slice(0, this.limits.maxPipe - buffer.length);
      },
      err,
      tty: false,
    };
    this.substDepth++;
    const savedLine = this.currentLine;
    try {
      this.substStatus = this.subshell(() => this.exec(node, io));
      this.lastStatus = this.substStatus;
    } finally {
      this.substDepth--;
      this.currentErr = err;
      this.currentLine = savedLine;
    }
    return buffer.replace(/\n+$/, '');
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

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Nombre maximal de mots produits par les accolades ({1..1000}). */
const MAX_BRACE = 100_000;

/** Convertit une ligne du mode interactif (analyseur simple) en arbre. */
function fromLine(items: readonly ListItem[]): Node {
  const list: Node[] = [];
  let chain: { first: Node; rest: Array<{ op: '&&' | '||'; node: Node }> } | null = null;
  let pendingOp: '&&' | '||' | null = null;
  const convert = (command: SimpleCommand): Node => ({
    type: 'simple',
    assignments: command.assignments.map((a) => ({ name: a.name, value: a.value, append: false })),
    words: command.words,
    redirects: command.redirects.map(
      (r: Redirect): SRedirect => (r.mode === 'merge' ? { fd: 2, mode: 'dup', target: null, to: 1 } : { fd: r.fd, mode: r.mode, target: r.target }),
    ),
    line: 1,
  });
  for (const item of items) {
    const commands = item.pipeline.map(convert);
    const pipeline: Node = commands.length === 1 ? (commands[0] as Node) : { type: 'pipeline', negate: false, commands };
    if (chain === null) chain = { first: pipeline, rest: [] };
    else chain.rest.push({ op: pendingOp as '&&' | '||', node: pipeline });
    if (item.next === '&&' || item.next === '||') {
      pendingOp = item.next;
    } else {
      list.push(chain.rest.length === 0 ? chain.first : { type: 'andor', first: chain.first, rest: chain.rest });
      chain = null;
      pendingOp = null;
    }
  }
  return { type: 'list', items: list };
}

function countPipes(node: Node): number {
  switch (node.type) {
    case 'pipeline':
      return node.commands.length - 1 + node.commands.reduce((n, c) => n + countPipes(c), 0);
    case 'list':
      return node.items.reduce((n, c) => n + countPipes(c), 0);
    case 'andor':
      return countPipes(node.first) + node.rest.reduce((n, r) => n + countPipes(r.node), 0);
    case 'if':
      return node.clauses.reduce((n, c) => n + countPipes(c.cond) + countPipes(c.body), 0) + (node.otherwise === null ? 0 : countPipes(node.otherwise));
    case 'for':
    case 'cfor':
    case 'group':
    case 'subshell':
    case 'func':
      return countPipes(node.body);
    case 'while':
      return countPipes(node.cond) + countPipes(node.body);
    case 'case':
      return node.items.reduce((n, i) => n + (i.body === null ? 0 : countPipes(i.body)), 0);
    default:
      return 0;
  }
}

/** Développement des accolades : {a,b,c} et {1..5} (dans une partie hors guillemets). */
export function braceExpand(word: SWord, budget = { n: 0 }): SWord[] {
  for (let s = 0; s < word.length; s++) {
    const segment = word[s] as Seg;
    if (segment.quoted || segment.variable !== undefined || segment.param !== undefined || segment.subst !== undefined || segment.arith !== undefined) continue;
    const found = findBrace(segment.text);
    if (found === null) continue;
    const { start, end, items } = found;
    const before = segment.text.slice(0, start);
    const after = segment.text.slice(end + 1);
    const out: SWord[] = [];
    for (const item of items) {
      if (++budget.n > MAX_BRACE) break;
      const middle: Seg[] = [{ text: before + item + after, quoted: false }];
      const next: SWord = [...word.slice(0, s), ...middle, ...word.slice(s + 1)];
      out.push(...braceExpand(next, budget));
    }
    return out;
  }
  return [word];
}

function findBrace(text: string): { start: number; end: number; items: string[] } | null {
  for (let start = text.indexOf('{'); start !== -1; start = text.indexOf('{', start + 1)) {
    let depth = 0;
    for (let i = start; i < text.length; i++) {
      if (text[i] === '{') depth++;
      else if (text[i] === '}') {
        depth--;
        if (depth === 0) {
          const inner = text.slice(start + 1, i);
          const range = /^(-?\d+|[a-zA-Z])\.\.(-?\d+|[a-zA-Z])(?:\.\.(-?\d+))?$/.exec(inner);
          if (range !== null) {
            const items = braceRange(range[1] as string, range[2] as string, range[3]);
            if (items !== null) return { start, end: i, items };
          }
          // Virgules au premier niveau.
          const items: string[] = [];
          let level = 0;
          let current = '';
          for (const c of inner) {
            if (c === '{') level++;
            if (c === '}') level--;
            if (c === ',' && level === 0) {
              items.push(current);
              current = '';
            } else current += c;
          }
          items.push(current);
          if (items.length > 1) return { start, end: i, items };
          break;
        }
      }
    }
  }
  return null;
}

function braceRange(a: string, b: string, stepText: string | undefined): string[] | null {
  const step = Math.abs(Number(stepText ?? 1)) || 1;
  const numeric = /^-?\d+$/.test(a) && /^-?\d+$/.test(b);
  if (!numeric && (/\d/.test(a) || /\d/.test(b))) return null;
  const from = numeric ? Number(a) : a.charCodeAt(0);
  const to = numeric ? Number(b) : b.charCodeAt(0);
  if (Math.abs(to - from) / step > MAX_BRACE) return null;
  const width = numeric && (/^-?0\d/.test(a) || /^-?0\d/.test(b)) ? Math.max(a.replace('-', '').length, b.replace('-', '').length) : 0;
  const items: string[] = [];
  const dir = to >= from ? 1 : -1;
  for (let v = from; dir > 0 ? v <= to : v >= to; v += dir * step) {
    if (numeric) {
      const text = String(Math.abs(v)).padStart(width, '0');
      items.push(v < 0 ? `-${text}` : text);
    } else items.push(String.fromCharCode(v));
  }
  return items;
}

/** test / [ : opérateurs unaires sur fichiers et chaînes. */
export function testUnary(shell: Shell, op: string, arg: string): boolean {
  const actor = shell.actor();
  const inode = (follow = true): Inode | null => {
    try {
      return shell.fs.resolve(actor, shell.cwd, arg, follow);
    } catch {
      return null;
    }
  };
  switch (op) {
    case '-z':
      return arg === '';
    case '-n':
      return arg !== '';
    case '-e':
    case '-a':
      return arg !== '' && inode() !== null;
    case '-f':
      return inode()?.type === 'file';
    case '-d':
      return inode()?.type === 'dir';
    case '-L':
    case '-h':
      return inode(false)?.type === 'link';
    case '-s': {
      const i = inode();
      return i !== null && (i.type === 'dir' || (i.type === 'file' && i.content.length > 0));
    }
    case '-r':
    case '-w':
    case '-x': {
      const i = inode();
      return i !== null && shell.fs.allows(actor, i, op === '-r' ? READ : op === '-w' ? WRITE : EXEC);
    }
    case '-c':
      return inode()?.type === 'dev';
    case '-O':
      return inode()?.owner === actor.name;
    case '-G':
      return inode()?.group === (actor.groups[0] ?? '');
    case '-u':
      return ((inode()?.mode ?? 0) & 0o4000) !== 0;
    case '-g':
      return ((inode()?.mode ?? 0) & 0o2000) !== 0;
    case '-k':
      return ((inode()?.mode ?? 0) & 0o1000) !== 0;
    case '-v':
      return shell.isSet(arg);
    default:
      return false;
  }
}

/** test / [ : comparaisons. null : nombre attendu. */
export function testBinary(shell: Shell, left: string, op: string, right: string): boolean | null {
  if (op === '=' || op === '==') return left === right;
  if (op === '!=') return left !== right;
  if (op === '<') return left < right;
  if (op === '>') return left > right;
  if (op === '-nt' || op === '-ot' || op === '-ef') {
    const actor = shell.actor();
    const get = (path: string): Inode | null => {
      try {
        return shell.fs.resolve(actor, shell.cwd, path);
      } catch {
        return null;
      }
    };
    const a = get(left);
    const b = get(right);
    if (op === '-ef') return a !== null && a === b;
    if (op === '-nt') return a !== null && (b === null || a.mtime > b.mtime);
    return b !== null && (a === null || a.mtime < b.mtime);
  }
  const int = /^\s*[-+]?\d+\s*$/;
  if (!int.test(left) || !int.test(right)) return null;
  const a = BigInt(left.trim());
  const b = BigInt(right.trim());
  switch (op) {
    case '-eq':
      return a === b;
    case '-ne':
      return a !== b;
    case '-lt':
      return a < b;
    case '-le':
      return a <= b;
    case '-gt':
      return a > b;
    case '-ge':
      return a >= b;
    default:
      return null;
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
