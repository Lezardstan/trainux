// Commandes de base du faux shell : celles qui touchent au shell lui-même
// (dossier courant, variables) et les plus simples. Les autres arrivent par familles.

import type { CommandDef, Ctx } from '../shell.js';

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Première option non reconnue, ou null. « -- » arrête la lecture des options. */
export function unknownOption(args: readonly string[], allowed: string): string | null {
  for (const arg of args) {
    if (arg === '--') return null;
    if (!arg.startsWith('-') || arg === '-') continue;
    if (arg.startsWith('--')) return arg;
    for (const letter of arg.slice(1)) if (!allowed.includes(letter)) return `-${letter}`;
  }
  return null;
}

const echo: CommandDef = {
  summary: { fr: 'affiche un texte', en: 'print a text' },
  usage: 'echo [-n] [-e] texte...',
  run(ctx) {
    let newline = true;
    let escapes = false;
    let index = 0;
    // echo ne reconnaît que -n, -e, -E ; tout autre mot est du texte.
    while (index < ctx.args.length && /^-[neE]+$/.test(ctx.args[index] as string)) {
      const flags = ctx.args[index] as string;
      if (flags.includes('n')) newline = false;
      if (flags.includes('e')) escapes = true;
      if (flags.includes('E')) escapes = false;
      index++;
    }
    let text = ctx.args.slice(index).join(' ');
    if (escapes) {
      text = text.replace(/\\([ntr\\])/g, (_all, c: string) => (c === 'n' ? '\n' : c === 't' ? '\t' : c === 'r' ? '\r' : '\\'));
    }
    ctx.out(text + (newline ? '\n' : ''));
    return 0;
  },
};

const cat: CommandDef = {
  summary: { fr: 'affiche le contenu de fichiers', en: 'print the content of files' },
  usage: 'cat [-n] [fichier...]',
  run(ctx) {
    const bad = unknownOption(ctx.args, 'n');
    if (bad !== null) return ctx.unsupportedOption(bad);
    const numbered = ctx.args.some((arg) => arg.startsWith('-') && arg !== '-' && arg.includes('n'));
    const files = ctx.args.filter((arg) => arg === '-' || !arg.startsWith('-'));
    let status = 0;
    let number = 0;
    // Chaque fichier est écrit dès qu'il est lu : rien ne s'accumule en mémoire.
    const emit = (text: string): void => {
      if (!numbered || text === '') {
        ctx.out(text);
        return;
      }
      const lines = text.endsWith('\n') ? text.slice(0, -1).split('\n') : text.split('\n');
      ctx.out(lines.map((line) => `${String(++number).padStart(6)}\t${line}\n`).join(''));
    };
    if (files.length === 0) emit(ctx.stdin);
    for (const file of files) {
      try {
        emit(file === '-' ? ctx.stdin : ctx.fs.readFile(ctx.actor, ctx.cwd, file));
      } catch (error) {
        ctx.fail(file, error);
        status = 1;
      }
    }
    return status;
  },
};

const pwd: CommandDef = {
  summary: { fr: 'affiche le dossier courant', en: 'print the current directory' },
  run(ctx) {
    ctx.out(`${ctx.cwd}\n`);
    return 0;
  },
};

const cd: CommandDef = {
  summary: { fr: 'change de dossier courant', en: 'change the current directory' },
  usage: 'cd [dossier]   (cd - : dossier précédent)',
  run(ctx) {
    if (ctx.args.length > 1) {
      ctx.err('bash: cd: too many arguments\n');
      return 1;
    }
    let target = ctx.args[0] ?? ctx.shell.env.get('HOME') ?? '/';
    const back = target === '-';
    if (back) {
      const previous = ctx.shell.env.get('OLDPWD');
      if (previous === undefined) {
        ctx.err('bash: cd: OLDPWD not set\n');
        return 1;
      }
      target = previous;
    }
    const failure = ctx.shell.changeDirectory(target);
    if (failure !== null) {
      ctx.err(`bash: cd: ${target}: ${failure}\n`);
      return 1;
    }
    if (back) ctx.out(`${ctx.shell.cwd}\n`);
    return 0;
  },
};

function printEnv(ctx: Ctx, prefix: string): void {
  for (const [name, value] of [...ctx.shell.env].sort(([a], [b]) => (a < b ? -1 : 1))) ctx.out(`${prefix}${name}=${value}\n`);
}

const exportCmd: CommandDef = {
  summary: { fr: 'définit une variable d\'environnement', en: 'set an environment variable' },
  usage: 'export NOM=valeur',
  run(ctx) {
    if (ctx.args.length === 0) {
      printEnv(ctx, 'declare -x ');
      return 0;
    }
    let status = 0;
    for (const arg of ctx.args) {
      const eq = arg.indexOf('=');
      const name = eq === -1 ? arg : arg.slice(0, eq);
      if (!NAME.test(name)) {
        ctx.err(`bash: export: \`${arg}': not a valid identifier\n`);
        status = 1;
      } else if (eq !== -1) {
        if (ctx.shell.env.size < 200 || ctx.shell.env.has(name)) ctx.shell.env.set(name, arg.slice(eq + 1).slice(0, 4096));
      }
    }
    return status;
  },
};

const unset: CommandDef = {
  summary: { fr: 'supprime une variable', en: 'remove a variable' },
  usage: 'unset NOM',
  run(ctx) {
    for (const name of ctx.args) if (NAME.test(name)) ctx.shell.env.delete(name);
    return 0;
  },
};

const env: CommandDef = {
  summary: { fr: 'affiche les variables d\'environnement', en: 'print the environment variables' },
  run(ctx) {
    if (ctx.args.length > 0) return ctx.unsupportedOption(ctx.args[0] as string);
    printEnv(ctx, '');
    return 0;
  },
};

const trueCmd: CommandDef = { summary: { fr: 'réussit toujours (code 0)', en: 'always succeed (status 0)' }, run: () => 0 };
const falseCmd: CommandDef = { summary: { fr: 'échoue toujours (code 1)', en: 'always fail (status 1)' }, run: () => 1 };

const clear: CommandDef = {
  summary: { fr: 'efface l\'écran', en: 'clear the screen' },
  run(ctx) {
    ctx.shell.requestClear();
    return 0;
  },
};

const help: CommandDef = {
  summary: { fr: 'liste les commandes du simulateur', en: 'list the simulator commands' },
  run(ctx) {
    const fr = ctx.shell.locale === 'fr';
    ctx.out(fr ? 'Commandes disponibles dans ce simulateur :\n' : 'Commands available in this simulator:\n');
    const names = [...ctx.shell.commands.keys()].sort();
    const width = Math.max(...names.map((name) => name.length));
    for (const name of names) ctx.out(`  ${name.padEnd(width)}  ${ctx.shell.commands.get(name)?.summary[ctx.shell.locale] ?? ''}\n`);
    if (ctx.shell.scripting) {
      ctx.out(
        fr
          ? 'Syntaxe gérée : |  ;  &&  ||  redirections  <<  <<<  $VAR  ${VAR...}  $(...)  $((...))  {a,b}  {1..5}\nif, for, while, until, case, fonctions, (( )), [[ ]], tableaux, scripts (./x.sh, bash, source).\nNon simulé : tâches de fond (&), <(...), select, trap.\n'
          : 'Handled syntax: |  ;  &&  ||  redirections  <<  <<<  $VAR  ${VAR...}  $(...)  $((...))  {a,b}  {1..5}\nif, for, while, until, case, functions, (( )), [[ ]], arrays, scripts (./x.sh, bash, source).\nNot simulated: background jobs (&), <(...), select, trap.\n',
      );
      return 0;
    }
    ctx.out(
      fr
        ? 'Syntaxe gérée : |  ;  &&  ||  <  >  >>  2>  2>&1  $VAR  * ? [abc]  guillemets\nLe reste (scripts, boucles, $(...), tâches de fond) n\'est pas simulé.\n'
        : 'Handled syntax: |  ;  &&  ||  <  >  >>  2>  2>&1  $VAR  * ? [abc]  quotes\nThe rest (scripts, loops, $(...), background jobs) is not simulated.\n',
    );
    return 0;
  },
};

const sudo: CommandDef = {
  summary: { fr: 'lance une commande en tant que root', en: 'run a command as root' },
  usage: 'sudo commande [arguments]',
  run(ctx) {
    const first = ctx.args[0];
    if (first === undefined) {
      ctx.err('usage: sudo command [arg ...]\n');
      return 1;
    }
    if (first.startsWith('-')) return ctx.unsupportedOption(first);
    // Comme sur une vraie machine : seul un membre du groupe wheel peut utiliser sudo.
    if (!ctx.actor.root && !ctx.actor.groups.includes('wheel')) {
      ctx.err(`${ctx.actor.name} is not in the sudoers file.\n`);
      return 1;
    }
    // cd est interne au shell : « sudo cd » n'existe pas non plus sous Linux.
    if (first === 'cd' || first === 'export' || first === 'unset') {
      ctx.err(`sudo: ${first}: command not found\n`);
      return 1;
    }
    // Le flux est transmis tel quel : sudo ne lit rien lui-même (boucle « while read » intacte).
    return ctx.shell.dispatch(first, ctx.args.slice(1), ctx.input, ctx.out, ctx.err, true, ctx.tty);
  },
};

export const CORE_COMMANDS: ReadonlyArray<[string, CommandDef]> = [
  ['echo', echo],
  ['cat', cat],
  ['pwd', pwd],
  ['cd', cd],
  ['export', exportCmd],
  ['unset', unset],
  ['env', env],
  ['true', trueCmd],
  ['false', falseCmd],
  ['clear', clear],
  ['help', help],
  ['sudo', sudo],
];
