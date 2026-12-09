// Commandes internes du mode script : test, [, printf, read, local, return, break…
//
// Elles ne sont ajoutées qu'au shell du défi du jour (SCRIPT_COMMANDS) ; les autres modes du
// site gardent leur liste de commandes.

import { ArithError } from '../arith.js';
import type { CommandDef, Ctx } from '../shell.js';
import { testBinary, testUnary } from '../shell.js';
import { COMMANDS } from './index.js';

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

// --- test et [ --------------------------------------------------------------------------------

const UNARY = new Set(['-a', '-b', '-c', '-d', '-e', '-f', '-g', '-h', '-k', '-p', '-r', '-s', '-t', '-u', '-w', '-x', '-G', '-L', '-N', '-O', '-S', '-z', '-n', '-v']);
const BINARY = new Set(['=', '==', '!=', '<', '>', '-eq', '-ne', '-lt', '-le', '-gt', '-ge', '-nt', '-ot', '-ef']);

class TestError extends Error {}

/** Évalue les arguments de test (sans le « ] » final). */
function evalTest(ctx: Ctx, args: readonly string[]): boolean {
  let pos = 0;
  const peek = (): string | undefined => args[pos];
  const or = (): boolean => {
    let v = and();
    while (peek() === '-o') {
      pos++;
      const r = and();
      v = v || r;
    }
    return v;
  };
  const and = (): boolean => {
    let v = not();
    while (peek() === '-a') {
      pos++;
      const r = not();
      v = v && r;
    }
    return v;
  };
  const not = (): boolean => {
    if (peek() === '!' && args.length - pos > 1) {
      pos++;
      return !not();
    }
    return primary();
  };
  const primary = (): boolean => {
    const a = peek();
    if (a === undefined) throw new TestError('argument expected');
    if (a === '(' && args.length - pos > 2) {
      pos++;
      const v = or();
      if (peek() !== ')') throw new TestError("`)' expected");
      pos++;
      return v;
    }
    const op = args[pos + 1];
    if (op !== undefined && BINARY.has(op) && args[pos + 2] !== undefined) {
      pos += 3;
      const result = testBinary(ctx.shell, a, op, args[pos - 1] as string);
      if (result === null) {
        const bad = /^\s*[-+]?\d+\s*$/.test(a) ? (args[pos - 1] as string) : a;
        throw new TestError(`${bad}: integer expression expected`);
      }
      return result;
    }
    if (UNARY.has(a) && args[pos + 1] !== undefined) {
      pos += 2;
      return testUnary(ctx.shell, a, args[pos - 1] as string);
    }
    pos++;
    return a !== '';
  };
  if (args.length === 0) return false;
  const value = or();
  if (pos < args.length) throw new TestError(`${args[pos]}: unexpected operator`);
  return value;
}

function runTest(ctx: Ctx, args: readonly string[]): number {
  try {
    return evalTest(ctx, args) ? 0 : 1;
  } catch (error) {
    if (!(error instanceof TestError)) throw error;
    ctx.err(`bash: ${ctx.name}: ${error.message}\n`);
    return 2;
  }
}

const test: CommandDef = {
  summary: { fr: 'évalue une condition (fichiers, textes, nombres)', en: 'evaluate a condition (files, strings, numbers)' },
  usage: 'test -f fichier   test "$a" = "$b"   test "$n" -gt 3',
  run: (ctx) => runTest(ctx, ctx.args),
};

const bracket: CommandDef = {
  summary: { fr: 'comme test, entre [ et ]', en: 'like test, between [ and ]' },
  usage: '[ -d dossier ]   [ "$n" -lt 10 ]',
  run(ctx) {
    if (ctx.args[ctx.args.length - 1] !== ']') {
      ctx.err("bash: [: missing `]'\n");
      return 2;
    }
    return runTest(ctx, ctx.args.slice(0, -1));
  },
};

// --- printf -------------------------------------------------------------------------------------

function escapes(text: string, stop: { value: boolean }): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (c !== '\\' || i + 1 >= text.length) {
      out += c;
      continue;
    }
    const e = text[++i] as string;
    const map: Record<string, string> = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', f: '\f', v: '\v', e: '\x1b', '\\': '\\', '"': '"', "'": "'" };
    if (map[e] !== undefined) out += map[e];
    else if (e === 'c') {
      stop.value = true;
      return out;
    } else if (e === '0' || /[1-7]/.test(e)) {
      const m = /^[0-7]{0,3}/.exec(text.slice(e === '0' ? i + 1 : i)) as RegExpExecArray;
      out += String.fromCharCode(parseInt(m[0] || '0', 8));
      i += e === '0' ? m[0].length : m[0].length - 1;
    } else if (e === 'x') {
      const m = /^[0-9a-fA-F]{1,2}/.exec(text.slice(i + 1));
      if (m) {
        out += String.fromCharCode(parseInt(m[0], 16));
        i += m[0].length;
      } else out += '\\x';
    } else out += `\\${e}`;
  }
  return out;
}

function toNumber(ctx: Ctx, text: string | undefined, problems: { bad: boolean }): number {
  if (text === undefined || text === '') return 0;
  if (/^['"]/.test(text)) return text.codePointAt(1) ?? 0;
  const t = text.trim();
  if (/^[-+]?\d+$/.test(t)) return Number(t);
  if (/^[-+]?0[xX][0-9a-fA-F]+$/.test(t)) return Number.parseInt(t, 16);
  if (/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(t)) return Number(t);
  ctx.err(`bash: printf: ${text}: invalid number\n`);
  problems.bad = true;
  const lead = /^[-+]?\d+/.exec(t);
  return lead ? Number(lead[0]) : 0;
}

/** Formate comme printf ; retourne le texte et le code de sortie. */
export function formatPrintf(ctx: Ctx, format: string, args: readonly string[]): { text: string; status: number } {
  let out = '';
  let index = 0;
  const problems = { bad: false };
  const stop = { value: false };
  let guard = 0;
  do {
    const startIndex = index;
    for (let i = 0; i < format.length && !stop.value; i++) {
      const c = format[i] as string;
      if (c === '\\') {
        let j = i + 1;
        if (format[j] === '0' || format[j] === 'x') while (j < format.length && j < i + 5 && /[0-9a-fA-Fx]/.test(format[j + 1] ?? '')) j++;
        out += escapes(format.slice(i, j + 1), stop);
        i = j;
        continue;
      }
      if (c !== '%') {
        out += c;
        continue;
      }
      const m = /^%([-+ 0#]*)(\*|\d+)?(?:\.(\*|\d+))?([sdifbcxXoueEgG%q])/.exec(format.slice(i));
      if (m === null) {
        ctx.err(`bash: printf: \`${format.slice(i + 1, i + 2)}': invalid format character\n`);
        return { text: out, status: 1 };
      }
      i += m[0].length - 1;
      const conv = m[4] as string;
      if (conv === '%') {
        out += '%';
        continue;
      }
      const flags = m[1] ?? '';
      let width = m[2] === '*' ? toNumber(ctx, args[index++], problems) : m[2] === undefined ? 0 : Number(m[2]);
      const precision = m[3] === '*' ? toNumber(ctx, args[index++], problems) : m[3] === undefined ? null : Number(m[3]);
      const arg = args[index++];
      let left = flags.includes('-');
      if (width < 0) {
        left = true;
        width = -width;
      }
      width = Math.min(width, 1000);
      let text: string;
      switch (conv) {
        case 's':
        case 'q':
          text = arg ?? '';
          if (conv === 'q') text = /^[A-Za-z0-9_./=:,+-]+$/.test(text) ? text : `'${text.replace(/'/g, "'\\''")}'`;
          if (precision !== null) text = text.slice(0, precision);
          break;
        case 'b':
          text = escapes(arg ?? '', stop);
          break;
        case 'c':
          text = (arg ?? '').slice(0, 1);
          break;
        case 'd':
        case 'i':
        case 'u': {
          const n = Math.trunc(toNumber(ctx, arg, problems));
          text = String(Math.abs(n));
          if (precision !== null) text = text.padStart(precision, '0');
          text = (n < 0 ? '-' : flags.includes('+') ? '+' : flags.includes(' ') ? ' ' : '') + text;
          break;
        }
        case 'x':
        case 'X':
        case 'o': {
          const n = Math.trunc(toNumber(ctx, arg, problems));
          text = (n < 0 ? BigInt.asUintN(64, BigInt(n)) : BigInt(n)).toString(conv === 'o' ? 8 : 16);
          if (conv === 'X') text = text.toUpperCase();
          if (flags.includes('#') && n !== 0) text = (conv === 'o' ? '0' : conv === 'x' ? '0x' : '0X') + text;
          break;
        }
        default: {
          const n = toNumber(ctx, arg, problems);
          const p = precision ?? 6;
          text = conv === 'f' ? n.toFixed(p) : conv === 'e' || conv === 'E' ? n.toExponential(p) : String(Number(n.toPrecision(p || 1)));
          if (conv === 'E' || conv === 'G') text = text.toUpperCase();
          if (n >= 0 && flags.includes('+')) text = `+${text}`;
        }
      }
      if (text.length < width) {
        const zero = flags.includes('0') && !left && conv !== 's' && conv !== 'c' && conv !== 'b';
        if (zero) {
          const sign = /^[-+ ]/.test(text) ? (text[0] as string) : '';
          text = sign + text.slice(sign.length).padStart(width - sign.length, '0');
        } else text = left ? text.padEnd(width) : text.padStart(width);
      }
      out += text;
      if (out.length > 64 * 1024) return { text: out, status: 1 };
    }
    // Le format est réutilisé tant qu'il reste des arguments.
    if (index === startIndex) break;
  } while (index < args.length && !stop.value && ++guard < 10_000);
  return { text: out, status: problems.bad ? 1 : 0 };
}

const printf: CommandDef = {
  summary: { fr: 'affiche un texte mis en forme (%s, %d, %5.2f…)', en: 'print formatted text (%s, %d, %5.2f…)' },
  usage: 'printf "%s a %d ans\\n" Alice 30   printf -v VAR format…',
  run(ctx) {
    let args = [...ctx.args];
    let target: string | null = null;
    if (args[0] === '-v') {
      target = args[1] ?? '';
      if (!NAME.test(target)) {
        ctx.err(`bash: printf: \`${target}': not a valid identifier\n`);
        return 2;
      }
      args = args.slice(2);
    }
    if (args[0] === '--') args = args.slice(1);
    const format = args[0];
    if (format === undefined) {
      ctx.err('printf: usage: printf [-v var] format [arguments]\n');
      return 2;
    }
    const { text, status } = formatPrintf(ctx, format, args.slice(1));
    if (target !== null) ctx.shell.setVar(target, text);
    else ctx.out(text);
    return status;
  },
};

// --- read ----------------------------------------------------------------------------------------

const read: CommandDef = {
  summary: { fr: 'lit une ligne de l\'entrée dans des variables', en: 'read a line of input into variables' },
  usage: 'read -r ligne   while IFS=: read -r nom reste; do …; done < fichier',
  run(ctx) {
    let raw = false;
    let prompt = '';
    let arrayName: string | null = null;
    let delimiter = '\n';
    let count: number | null = null;
    const names: string[] = [];
    for (let i = 0; i < ctx.args.length; i++) {
      const arg = ctx.args[i] as string;
      if (names.length === 0 && arg.startsWith('-') && arg.length > 1) {
        for (let k = 1; k < arg.length; k++) {
          const flag = arg[k] as string;
          const value = (): string => {
            const rest = arg.slice(k + 1);
            k = arg.length;
            if (rest !== '') return rest;
            return ctx.args[++i] ?? '';
          };
          if (flag === 'r') raw = true;
          else if (flag === 's') continue;
          else if (flag === 'p') prompt = value();
          else if (flag === 'a') arrayName = value();
          else if (flag === 'd') delimiter = value().slice(0, 1) || '\0';
          else if (flag === 'n' || flag === 'N') count = Number(value()) || 0;
          else if (flag === 't') value();
          else return ctx.unsupportedOption(`-${flag}`);
        }
      } else names.push(arg);
    }
    for (const name of [...names, ...(arrayName === null ? [] : [arrayName])]) {
      if (!NAME.test(name)) {
        ctx.err(`bash: read: \`${name}': not a valid identifier\n`);
        return 1;
      }
    }
    if (prompt !== '') ctx.err(prompt);
    let text: string;
    let complete: boolean;
    if (count !== null) {
      const chunk = ctx.input.chars(count);
      if (chunk === null) return 1;
      text = chunk;
      complete = true;
    } else {
      let line = ctx.input.line(delimiter);
      if (line === null) {
        for (const name of names.length === 0 ? ['REPLY'] : names) ctx.shell.setVar(name, '');
        return 1;
      }
      text = line.text;
      complete = line.complete;
      // Sans -r : « \ » en fin de ligne continue sur la suivante.
      while (!raw && text.endsWith('\\') && complete) {
        line = ctx.input.line(delimiter);
        text = text.slice(0, -1) + (line?.text ?? '');
        complete = line?.complete ?? false;
        if (line === null) break;
      }
    }
    if (!raw) text = text.replace(/\\(.)/g, '$1');
    const ifs = ctx.shell.env.has('IFS') ? (ctx.shell.env.get('IFS') as string) : ' \t\n';
    const white = [...ifs].filter((c) => ' \t\n'.includes(c));
    const isWhite = (c: string): boolean => white.includes(c);
    const isSep = (c: string): boolean => ifs.includes(c);
    if (arrayName !== null) {
      ctx.shell.setArray(arrayName, splitFields(text, ifs, Infinity));
      return complete ? 0 : 1;
    }
    if (names.length === 0) {
      ctx.shell.setVar('REPLY', text);
      return complete ? 0 : 1;
    }
    // Les blancs de début et de fin sont retirés ; la dernière variable reçoit le reste.
    let rest = text;
    let start = 0;
    while (start < rest.length && isWhite(rest[start] as string)) start++;
    rest = rest.slice(start);
    names.forEach((name, n) => {
      if (n === names.length - 1) {
        let end = rest.length;
        while (end > 0 && isWhite(rest[end - 1] as string)) end--;
        let value = rest.slice(0, end);
        // Un séparateur dur unique en fin de reste est retiré.
        if (value.length > 0 && isSep(value[value.length - 1] as string) && !isWhite(value[value.length - 1] as string) && splitFields(value, ifs, Infinity).length <= 1) value = value.slice(0, -1);
        ctx.shell.setVar(name, value);
        return;
      }
      let i = 0;
      while (i < rest.length && !isSep(rest[i] as string)) i++;
      ctx.shell.setVar(name, rest.slice(0, i));
      // Passe le séparateur (les blancs autour d'un séparateur dur comptent avec lui).
      while (i < rest.length && isWhite(rest[i] as string)) i++;
      if (i < rest.length && isSep(rest[i] as string) && !isWhite(rest[i] as string)) i++;
      while (i < rest.length && isWhite(rest[i] as string)) i++;
      rest = rest.slice(i);
    });
    return complete ? 0 : 1;
  },
};

function splitFields(text: string, ifs: string, max: number): string[] {
  const fields: string[] = [];
  let current = '';
  let started = false;
  for (const c of text) {
    if (ifs.includes(c) && fields.length < max - 1) {
      if (' \t\n'.includes(c)) {
        if (started) fields.push(current);
        current = '';
        started = false;
      } else {
        fields.push(current);
        current = '';
        started = false;
      }
    } else {
      current += c;
      started = true;
    }
  }
  if (started) fields.push(current);
  return fields;
}

const mapfile: CommandDef = {
  summary: { fr: 'lit toutes les lignes de l\'entrée dans un tableau', en: 'read all input lines into an array' },
  usage: 'mapfile -t lignes < fichier',
  run(ctx) {
    let trim = false;
    let name = 'MAPFILE';
    for (const arg of ctx.args) {
      if (arg === '-t') trim = true;
      else if (arg.startsWith('-')) return ctx.unsupportedOption(arg);
      else name = arg;
    }
    if (!NAME.test(name)) {
      ctx.err(`bash: ${ctx.name}: \`${name}': not a valid identifier\n`);
      return 1;
    }
    const lines: string[] = [];
    for (let line = ctx.input.line(); line !== null; line = ctx.input.line()) lines.push(trim || !line.complete ? line.text : `${line.text}\n`);
    ctx.shell.setArray(name, lines);
    return 0;
  },
};

// --- Variables et portée ---------------------------------------------------------------------------

/** NOM=valeur, NOM, NOM+=valeur… pour local, declare, readonly, export. */
function assignArgs(ctx: Ctx, args: readonly string[], apply: (name: string, value: string | undefined) => void): number {
  let status = 0;
  for (const arg of args) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)(\+?=)?([\s\S]*)$/.exec(arg);
    if (m === null) {
      ctx.err(`bash: ${ctx.name}: \`${arg}': not a valid identifier\n`);
      status = 1;
      continue;
    }
    const name = m[1] as string;
    if (m[2] === undefined) apply(name, undefined);
    else apply(name, m[2] === '+=' ? ctx.shell.variable(name) + (m[3] ?? '') : (m[3] ?? ''));
  }
  return status;
}

const local: CommandDef = {
  summary: { fr: 'déclare une variable propre à la fonction', en: 'declare a function-local variable' },
  usage: 'local nom=valeur',
  run(ctx) {
    if (!ctx.shell.inFunction) {
      ctx.err('bash: local: can only be used in a function\n');
      return 1;
    }
    const args = ctx.args.filter((a) => !/^-[a-zA-Z]+$/.test(a));
    return assignArgs(ctx, args, (name, value) => ctx.shell.declareLocal(name, value));
  },
};

const declare: CommandDef = {
  summary: { fr: 'déclare une variable (-a tableau, -r lecture seule)', en: 'declare a variable (-a array, -r read-only)' },
  usage: 'declare -a liste   declare -r MAX=10',
  run(ctx) {
    const flags = new Set<string>();
    const names: string[] = [];
    for (const arg of ctx.args) {
      if (/^[-+][a-zA-Z]+$/.test(arg) && names.length === 0) {
        for (const f of arg.slice(1)) {
          if (!'aixrgl'.includes(f) && f !== 'u') return ctx.unsupportedOption(`-${f}`);
          if (arg[0] === '-') flags.add(f);
        }
      } else names.push(arg);
    }
    return assignArgs(ctx, names, (name, value) => {
      let v = value;
      if (v !== undefined && flags.has('i')) {
        try {
          v = String(ctx.shell.arithmetic(v));
        } catch {
          v = '0';
        }
      }
      if (v !== undefined && flags.has('l')) v = v.toLowerCase();
      if (v !== undefined && flags.has('u')) v = v.toUpperCase();
      if (ctx.shell.inFunction && !flags.has('g')) ctx.shell.declareLocal(name, v);
      else if (v !== undefined) ctx.shell.setVar(name, v);
      else if (flags.has('a') && !ctx.shell.arrays.has(name)) ctx.shell.setArray(name, []);
      if (flags.has('a') && v === undefined && !ctx.shell.arrays.has(name)) ctx.shell.setArray(name, []);
      if (flags.has('r')) ctx.shell.markReadonly(name);
    });
  },
};

const readonlyCmd: CommandDef = {
  summary: { fr: 'rend une variable non modifiable', en: 'make a variable read-only' },
  usage: 'readonly MAX=10',
  run(ctx) {
    return assignArgs(ctx, ctx.args.filter((a) => a !== '-r'), (name, value) => {
      if (value !== undefined) ctx.shell.setVar(name, value);
      ctx.shell.markReadonly(name);
    });
  },
};

const unset: CommandDef = {
  summary: { fr: 'supprime une variable ou une fonction (-f)', en: 'remove a variable or a function (-f)' },
  usage: 'unset NOM   unset -f fonction',
  run(ctx) {
    let functions = false;
    for (const arg of ctx.args) {
      if (arg === '-f') functions = true;
      else if (arg === '-v') functions = false;
      else if (functions) ctx.shell.functions.delete(arg);
      else {
        const m = /^([A-Za-z_][A-Za-z0-9_]*)\[(\d+)\]$/.exec(arg);
        if (m !== null) {
          const array = ctx.shell.arrays.get(m[1] as string);
          if (array !== undefined) delete array[Number(m[2])];
        } else if (NAME.test(arg)) ctx.shell.unsetVar(arg);
      }
    }
    return 0;
  },
};

const shift: CommandDef = {
  summary: { fr: 'décale les arguments du script ($2 devient $1)', en: 'shift the script arguments ($2 becomes $1)' },
  usage: 'shift [n]',
  run(ctx) {
    const n = ctx.args[0] === undefined ? 1 : Number(ctx.args[0]);
    if (!Number.isInteger(n) || n < 0) {
      ctx.err(`bash: shift: ${ctx.args[0]}: numeric argument required\n`);
      return 1;
    }
    return ctx.shell.shift(n) ? 0 : 1;
  },
};

function statusArg(ctx: Ctx, fallback: number): number | null {
  const arg = ctx.args[0];
  if (arg === undefined) return fallback;
  if (!/^-?\d+$/.test(arg)) {
    ctx.err(`bash: ${ctx.name}: ${arg}: numeric argument required\n`);
    return null;
  }
  return ((Number(arg) % 256) + 256) % 256;
}

const returnCmd: CommandDef = {
  summary: { fr: 'quitte la fonction avec un code', en: 'leave the function with a status' },
  usage: 'return [code]',
  run(ctx) {
    const status = statusArg(ctx, ctx.shell.lastStatus);
    if (!ctx.shell.inFunction && !ctx.shell.inScript) {
      ctx.err('bash: return: can only `return\' from a function or sourced script\n');
      return 1;
    }
    return ctx.shell.returnFrom(status ?? 2);
  },
};

const exit: CommandDef = {
  summary: { fr: 'termine le script (ou ferme le terminal)', en: 'end the script (or close the terminal)' },
  usage: 'exit [code]',
  run(ctx) {
    const status = statusArg(ctx, ctx.shell.lastStatus);
    if (ctx.shell.inScript) return ctx.shell.exitScript(status ?? 2);
    ctx.shell.requestExit();
    ctx.out('logout\n');
    return status ?? 2;
  },
};

function loopCommand(next: boolean): CommandDef {
  return {
    summary: next ? { fr: 'passe au tour suivant de la boucle', en: 'skip to the next loop iteration' } : { fr: 'sort de la boucle', en: 'leave the loop' },
    usage: next ? 'continue [n]' : 'break [n]',
    run(ctx) {
      const n = ctx.args[0] === undefined ? 1 : Number(ctx.args[0]);
      if (!Number.isInteger(n) || n < 1) {
        ctx.err(`bash: ${ctx.name}: ${ctx.args[0]}: loop count out of range\n`);
        return 1;
      }
      if (!ctx.shell.inLoop) {
        ctx.err(`bash: ${ctx.name}: only meaningful in a \`for', \`while', or \`until' loop\n`);
        return 0;
      }
      return ctx.shell.breakLoop(n, next);
    },
  };
}

const letCmd: CommandDef = {
  summary: { fr: 'calcule des expressions entières', en: 'evaluate integer expressions' },
  usage: 'let "i = i + 1"',
  run(ctx) {
    if (ctx.args.length === 0) {
      ctx.err('bash: let: expression expected\n');
      return 1;
    }
    let last = 0n;
    for (const expression of ctx.args) {
      try {
        last = ctx.shell.arithmetic(expression);
      } catch (error) {
        if (!(error instanceof ArithError)) throw error;
        ctx.err(`bash: let: ${expression}: ${error.message}\n`);
        return 1;
      }
    }
    return last !== 0n ? 0 : 1;
  },
};

const colon: CommandDef = { summary: { fr: 'ne fait rien (code 0)', en: 'do nothing (status 0)' }, run: () => 0 };

const set: CommandDef = {
  summary: { fr: 'options du shell (-e, -u, -x) et arguments (set -- a b)', en: 'shell options (-e, -u, -x) and arguments (set -- a b)' },
  usage: 'set -euo pipefail   set -x   set -- a b c',
  run(ctx) {
    const args = ctx.args;
    if (args.length === 0) {
      for (const [name, value] of [...ctx.shell.env].sort(([a], [b]) => (a < b ? -1 : 1))) ctx.out(`${name}=${value}\n`);
      return 0;
    }
    for (let i = 0; i < args.length; i++) {
      const arg = args[i] as string;
      if (arg === '--' || arg === '-') {
        ctx.shell.positional = args.slice(i + 1);
        return 0;
      }
      if (!/^[-+]/.test(arg)) {
        ctx.shell.positional = args.slice(i);
        return 0;
      }
      const on = arg[0] === '-';
      for (const flag of arg.slice(1)) {
        if (flag === 'e') ctx.shell.options.errexit = on;
        else if (flag === 'u') ctx.shell.options.nounset = on;
        else if (flag === 'x') ctx.shell.options.xtrace = on;
        else if (flag === 'o') {
          const option = args[++i];
          if (option === 'errexit') ctx.shell.options.errexit = on;
          else if (option === 'nounset') ctx.shell.options.nounset = on;
          else if (option === 'xtrace') ctx.shell.options.xtrace = on;
          else if (option === 'pipefail') ctx.shell.flag('option:set -o pipefail');
          else return ctx.unsupportedOption(`-o ${option ?? ''}`);
        } else return ctx.unsupportedOption(`${arg[0]}${flag}`);
      }
    }
    return 0;
  },
};

// --- Scripts ---------------------------------------------------------------------------------------

function scriptRunner(inPlace: boolean): CommandDef {
  return {
    summary: inPlace ? { fr: 'exécute un fichier dans le shell courant', en: 'run a file in the current shell' } : { fr: 'exécute un script bash', en: 'run a bash script' },
    usage: inPlace ? 'source fichier.sh' : 'bash script.sh [arguments]',
    run(ctx) {
      let args = [...ctx.args];
      if (!inPlace) {
        const flags = new Set<string>();
        while (args[0] !== undefined && /^-[a-z]+$/.test(args[0])) {
          for (const f of (args.shift() as string).slice(1)) flags.add(f);
        }
        for (const f of flags) if (f !== 'x' && f !== 'e' && f !== 'u') return ctx.unsupportedOption(`-${f}`);
        if (flags.size > 0) ctx.shell.flag('option:bash flags');
        if (flags.has('x')) ctx.shell.options.xtrace = true;
        if (flags.has('e')) ctx.shell.options.errexit = true;
        if (flags.has('u')) ctx.shell.options.nounset = true;
      }
      const file = args[0];
      if (file === undefined) {
        if (inPlace) {
          ctx.err(`bash: ${ctx.name}: filename argument required\n`);
          return 2;
        }
        return ctx.limitation('shell interactif imbriqué non simulé : donnez un fichier script', 'nested interactive shell not simulated: give a script file');
      }
      return ctx.shell.runFile(file, args.slice(1), { stdin: ctx.input, out: ctx.out, err: ctx.err, tty: ctx.tty }, inPlace, file);
    },
  };
}

// --- seq ---------------------------------------------------------------------------------------------

const seq: CommandDef = {
  summary: { fr: 'affiche une suite de nombres', en: 'print a sequence of numbers' },
  usage: 'seq 5   seq 2 10   seq 0 5 100   seq -s, 3',
  run(ctx) {
    const args = [...ctx.args];
    let separator = '\n';
    let width = false;
    while (args[0] !== undefined && /^-[sw]/.test(args[0])) {
      const a = args.shift() as string;
      if (a === '-w') width = true;
      else separator = a.length > 2 ? a.slice(2) : (args.shift() ?? '\n');
    }
    if (args.length === 0 || args.length > 3 || args.some((a) => !/^-?\d+(\.\d+)?$/.test(a))) {
      ctx.err(args.length === 0 ? 'seq: missing operand\n' : `seq: invalid argument '${args.find((a) => !/^-?\d+(\.\d+)?$/.test(a)) ?? args[3]}'\n`);
      return 1;
    }
    const nums = args.map(Number);
    const [first, step, last] = nums.length === 1 ? [1, 1, nums[0] as number] : nums.length === 2 ? [nums[0] as number, 1, nums[1] as number] : (nums as [number, number, number]);
    if (step === 0) {
      ctx.err("seq: invalid Zero increment value: '0'\n");
      return 1;
    }
    const decimals = Math.max(...args.map((a) => (a.includes('.') ? (a.split('.')[1] as string).length : 0)));
    const items: string[] = [];
    for (let v = first; step > 0 ? v <= last + 1e-9 : v >= last - 1e-9; v += step) {
      items.push(v.toFixed(decimals));
      if (items.length > 100_000) break;
    }
    const pad = width ? Math.max(...items.map((i) => i.length)) : 0;
    if (items.length > 0) ctx.out(`${items.map((i) => i.padStart(pad, '0')).join(separator)}\n`);
    return 0;
  },
};

export const SCRIPT_ONLY_COMMANDS: ReadonlyArray<[string, CommandDef]> = [
  ['test', test],
  ['[', bracket],
  ['printf', printf],
  ['read', read],
  ['mapfile', mapfile],
  ['readarray', mapfile],
  ['local', local],
  ['declare', declare],
  ['typeset', declare],
  ['readonly', readonlyCmd],
  ['unset', unset],
  ['shift', shift],
  ['return', returnCmd],
  ['exit', exit],
  ['break', loopCommand(false)],
  ['continue', loopCommand(true)],
  ['let', letCmd],
  [':', colon],
  ['set', set],
  ['source', scriptRunner(true)],
  ['.', scriptRunner(true)],
  ['bash', scriptRunner(false)],
  ['sh', scriptRunner(false)],
  ['seq', seq],
];

/** Commandes du shell du défi du jour : celles du simulateur, plus les commandes internes. */
export const SCRIPT_COMMANDS: ReadonlyMap<string, CommandDef> = new Map<string, CommandDef>([...COMMANDS, ...SCRIPT_ONLY_COMMANDS]);
