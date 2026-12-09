// Commandes de traitement de texte : head, tail, wc, sort, uniq, cut, tr, grep, sed, tee, xargs.

import { Regex, RegexError, type RegexBudget, type RegexOptions } from '../regex.js';
import type { CommandDef, Ctx } from '../shell.js';
import { joinPath, lines, options, reason, toInt, withCtx } from './util.js';

interface Input {
  name: string;
  text: string;
}

/** Lit les fichiers donnés, ou l'entrée standard s'il n'y en a pas (ou pour « - »). */
function readInputs(ctx: Ctx, files: readonly string[]): { inputs: Input[]; failed: boolean } {
  if (files.length === 0) return { inputs: [{ name: '', text: ctx.stdin }], failed: false };
  const inputs: Input[] = [];
  let failed = false;
  let total = 0;
  for (const name of files) {
    if (name === '-') {
      inputs.push({ name: '(standard input)', text: ctx.stdin });
      continue;
    }
    try {
      const text = ctx.fs.readFile(ctx.actor, ctx.cwd, name);
      total += text.length;
      // Garde-fou : « sort f f f f… » ne doit pas faire traiter des centaines de Mio au serveur.
      if (total > ctx.shell.limits.maxPipe) {
        ctx.limitation('entrée trop volumineuse pour ce simulateur', 'input too large for this simulator');
        return { inputs, failed: true };
      }
      inputs.push({ name, text });
    } catch (error) {
      ctx.fail(name, error);
      failed = true;
    }
  }
  return { inputs, failed };
}

/** « -5 » en premier argument vaut « -n 5 » (head, tail). */
function withLegacyCount(ctx: Ctx): Ctx {
  const first = ctx.args[0];
  if (first === undefined || !/^-\d+$/.test(first)) return ctx;
  return withCtx(ctx, { args: ['-n', first.slice(1), ...ctx.args.slice(1)] });
}

const head: CommandDef = {
  summary: { fr: 'affiche le début d\'un texte', en: 'print the beginning of a text' },
  usage: 'head [-n lignes] [-c caractères] [fichier...]',
  run(original) {
    const ctx = withLegacyCount(original);
    const o = options(ctx, 'q', 'nc', { lines: 'n', bytes: 'c', quiet: 'q' });
    if (o === null) return 2;
    const raw = o.value('c') ?? o.value('n') ?? '10';
    const allBut = raw.startsWith('-');
    const count = toInt(allBut ? raw.slice(1) : raw);
    if (count === null) {
      ctx.err(`head: invalid number of ${o.has('c') ? 'bytes' : 'lines'}: '${raw}'\n`);
      return 1;
    }
    const { inputs, failed } = readInputs(ctx, o.rest);
    inputs.forEach((input, index) => {
      if (inputs.length > 1 && !o.has('q')) ctx.out(`${index > 0 ? '\n' : ''}==> ${input.name} <==\n`);
      if (o.has('c')) {
        ctx.out(allBut ? input.text.slice(0, Math.max(0, input.text.length - count)) : input.text.slice(0, count));
      } else {
        const all = lines(input.text);
        const kept = allBut ? all.slice(0, Math.max(0, all.length - count)) : all.slice(0, count);
        if (kept.length > 0) ctx.out(`${kept.join('\n')}\n`);
      }
    });
    return failed ? 1 : 0;
  },
};

const tail: CommandDef = {
  summary: { fr: 'affiche la fin d\'un texte', en: 'print the end of a text' },
  usage: 'tail [-n lignes | -n +ligne] [-c caractères] [fichier...]',
  run(original) {
    const ctx = withLegacyCount(original);
    const o = options(ctx, 'q', 'nc', { lines: 'n', bytes: 'c', quiet: 'q' });
    if (o === null) return 2;
    const raw = o.value('c') ?? o.value('n') ?? '10';
    const fromStart = raw.startsWith('+');
    const count = toInt(fromStart ? raw.slice(1) : raw);
    if (count === null) {
      ctx.err(`tail: invalid number of ${o.has('c') ? 'bytes' : 'lines'}: '${raw}'\n`);
      return 1;
    }
    const { inputs, failed } = readInputs(ctx, o.rest);
    inputs.forEach((input, index) => {
      if (inputs.length > 1 && !o.has('q')) ctx.out(`${index > 0 ? '\n' : ''}==> ${input.name} <==\n`);
      if (o.has('c')) {
        ctx.out(fromStart ? input.text.slice(Math.max(0, count - 1)) : count === 0 ? '' : input.text.slice(-count));
      } else {
        const all = lines(input.text);
        const kept = fromStart ? all.slice(Math.max(0, count - 1)) : count === 0 ? [] : all.slice(-count);
        if (kept.length > 0) ctx.out(`${kept.join('\n')}\n`);
      }
    });
    return failed ? 1 : 0;
  },
};

const wc: CommandDef = {
  summary: { fr: 'compte les lignes, les mots et les caractères', en: 'count lines, words and characters' },
  usage: 'wc [-l] [-w] [-c] [fichier...]',
  run(ctx) {
    const o = options(ctx, 'lwcm', '', { lines: 'l', words: 'w', bytes: 'c', chars: 'm' });
    if (o === null) return 2;
    const all = !o.has('l') && !o.has('w') && !o.has('c') && !o.has('m');
    const { inputs, failed } = readInputs(ctx, o.rest);
    const rows = inputs.map((input) => {
      const counts: number[] = [];
      if (all || o.has('l')) counts.push(input.text.split('\n').length - 1);
      if (all || o.has('w')) counts.push(input.text.split(/\s+/).filter((word) => word !== '').length);
      if (all || o.has('c') || o.has('m')) counts.push(input.text.length);
      return { counts, name: input.name };
    });
    if (rows.length > 1) {
      const total = (rows[0]?.counts ?? []).map((_c, i) => rows.reduce((sum, row) => sum + (row.counts[i] as number), 0));
      rows.push({ counts: total, name: 'total' });
    }
    const single = rows.length === 1 && rows[0]?.counts.length === 1;
    const width = single ? 1 : Math.max(o.rest.length === 0 ? 7 : 1, ...rows.flatMap((row) => row.counts.map((n) => String(n).length)));
    for (const row of rows) ctx.out(`${row.counts.map((n) => String(n).padStart(width)).join(' ')}${row.name === '' ? '' : ` ${row.name}`}\n`);
    return failed ? 1 : 0;
  },
};

const sort: CommandDef = {
  summary: { fr: 'trie les lignes', en: 'sort lines' },
  usage: 'sort [-r] [-n] [-u] [-f] [-k champ] [-t séparateur] [fichier...]',
  run(ctx) {
    const o = options(ctx, 'rnuf', 'kt', { reverse: 'r', 'numeric-sort': 'n', unique: 'u', 'ignore-case': 'f', key: 'k', 'field-separator': 't' });
    if (o === null) return 2;
    const keyText = o.value('k');
    const key = keyText === undefined ? null : /^(\d{1,4})(?:,(\d{1,4}))?[nr]*$/.exec(keyText);
    if (keyText !== undefined && (key === null || Number(key[1]) === 0)) return ctx.unsupportedOption(`-k ${keyText}`);
    const separator = o.value('t');
    if (separator !== undefined && separator.length !== 1) {
      ctx.err(`sort: multi-character tab '${separator}'\n`);
      return 2;
    }
    const numeric = o.has('n') || (keyText?.includes('n') ?? false);
    const extract = (line: string): string => {
      if (key === null || key === undefined) return line;
      const fields = separator === undefined ? line.trim().split(/[ \t]+/) : line.split(separator);
      const from = Number(key[1]) - 1;
      const to = key[2] === undefined ? fields.length : Number(key[2]);
      return fields.slice(from, to).join(separator ?? ' ');
    };
    const number = (text: string): number => {
      const m = /^\s*-?\d+(\.\d+)?/.exec(text);
      return m === null ? 0 : Number(m[0]);
    };
    const compare = (a: string, b: string): number => {
      let ka = extract(a);
      let kb = extract(b);
      if (numeric) return number(ka) - number(kb);
      if (o.has('f')) {
        ka = ka.toUpperCase();
        kb = kb.toUpperCase();
      }
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    };
    const { inputs, failed } = readInputs(ctx, o.rest);
    if (failed) return 2;
    let all = inputs.flatMap((input) => lines(input.text));
    all.sort((a, b) => compare(a, b) || (o.has('u') ? 0 : a < b ? -1 : a > b ? 1 : 0));
    if (o.has('u')) all = all.filter((line, index) => index === 0 || compare(all[index - 1] as string, line) !== 0);
    if (o.has('r')) all.reverse();
    if (all.length > 0) ctx.out(`${all.join('\n')}\n`);
    return 0;
  },
};

const uniq: CommandDef = {
  summary: { fr: 'retire les lignes identiques qui se suivent', en: 'drop identical consecutive lines' },
  usage: 'uniq [-c] [-d] [-u] [-i] [fichier]',
  run(ctx) {
    const o = options(ctx, 'cdui', '', { count: 'c', repeated: 'd', unique: 'u', 'ignore-case': 'i' });
    if (o === null) return 2;
    if (o.rest.length > 1) return ctx.unsupportedOption(o.rest[1] as string);
    const { inputs, failed } = readInputs(ctx, o.rest);
    if (failed) return 1;
    const groups: Array<{ line: string; count: number }> = [];
    for (const line of lines(inputs[0]?.text ?? '')) {
      const last = groups.at(-1);
      const same = last !== undefined && (o.has('i') ? last.line.toLowerCase() === line.toLowerCase() : last.line === line);
      if (same && last !== undefined) last.count++;
      else groups.push({ line, count: 1 });
    }
    for (const group of groups) {
      if ((o.has('d') && group.count < 2) || (o.has('u') && group.count > 1)) continue;
      ctx.out(o.has('c') ? `${String(group.count).padStart(7)} ${group.line}\n` : `${group.line}\n`);
    }
    return 0;
  },
};

/** Liste de positions pour cut : « 1,3-5,7- ». Retourne null si elle est invalide. */
function parseList(text: string): Array<[number, number]> | null {
  const ranges: Array<[number, number]> = [];
  for (const part of text.split(',')) {
    const m = /^(\d{0,6})(-?)(\d{0,6})$/.exec(part);
    if (m === null || (m[1] === '' && m[3] === '')) return null;
    const from = m[1] === '' ? 1 : Number(m[1]);
    const to = m[2] === '' ? from : m[3] === '' ? Infinity : Number(m[3]);
    if (from === 0 || to < from) return null;
    ranges.push([from, to]);
  }
  return ranges;
}

const cut: CommandDef = {
  summary: { fr: 'garde certaines colonnes de chaque ligne', en: 'keep some columns of each line' },
  usage: 'cut -d séparateur -f champs [-s] [fichier...]   |   cut -c positions [fichier...]',
  run(ctx) {
    const o = options(ctx, 's', 'dfc', { delimiter: 'd', fields: 'f', characters: 'c', 'only-delimited': 's' });
    if (o === null) return 2;
    const listText = o.value('f') ?? o.value('c');
    if (listText === undefined) {
      ctx.err('cut: you must specify a list of bytes, characters, or fields\n');
      return 1;
    }
    const list = parseList(listText);
    if (list === null) {
      ctx.err(`cut: invalid field value '${listText}'\n`);
      return 1;
    }
    const delimiter = o.value('d') ?? '\t';
    if (delimiter.length !== 1) {
      ctx.err('cut: the delimiter must be a single character\n');
      return 1;
    }
    const wanted = (position: number): boolean => list.some(([from, to]) => from <= position && position <= to);
    const { inputs, failed } = readInputs(ctx, o.rest);
    for (const input of inputs) {
      for (const line of lines(input.text)) {
        if (o.has('c')) {
          ctx.out(`${[...line].filter((_c, i) => wanted(i + 1)).join('')}\n`);
        } else if (!line.includes(delimiter)) {
          if (!o.has('s')) ctx.out(`${line}\n`);
        } else {
          ctx.out(`${line.split(delimiter).filter((_f, i) => wanted(i + 1)).join(delimiter)}\n`);
        }
      }
    }
    return failed ? 1 : 0;
  },
};

const TR_CLASSES: Readonly<Record<string, string>> = {
  upper: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
  lower: 'abcdefghijklmnopqrstuvwxyz',
  digit: '0123456789',
  space: ' \t\n\r\f\v',
  blank: ' \t',
  alpha: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz',
  alnum: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789',
  punct: '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~',
};

/** Développe un ensemble de tr : a-z, [:upper:], \n. Retourne null s'il est invalide. */
function trSet(text: string): string[] | null {
  const out: string[] = [];
  for (let i = 0; i < text.length; i++) {
    let c = text[i] as string;
    if (c === '[' && text[i + 1] === ':') {
      const end = text.indexOf(':]', i + 2);
      const name = end === -1 ? '' : text.slice(i + 2, end);
      if (!Object.hasOwn(TR_CLASSES, name)) return null;
      out.push(...(TR_CLASSES[name] as string));
      i = end + 1;
      continue;
    }
    if (c === '\\' && i + 1 < text.length) {
      const e = text[++i] as string;
      c = e === 'n' ? '\n' : e === 't' ? '\t' : e === 'r' ? '\r' : e;
    }
    const hi = text[i + 2];
    if (text[i + 1] === '-' && hi !== undefined) {
      const a = c.charCodeAt(0);
      const b = hi.charCodeAt(0);
      if (b < a || b - a > 1000) return null;
      for (let code = a; code <= b; code++) out.push(String.fromCharCode(code));
      i += 2;
    } else {
      out.push(c);
    }
  }
  return out;
}

const tr: CommandDef = {
  summary: { fr: 'remplace ou supprime des caractères', en: 'translate or delete characters' },
  usage: 'tr [-d] [-s] [-c] ensemble1 [ensemble2]   (ex. tr a-z A-Z)',
  run(ctx) {
    const o = options(ctx, 'dsc', '', { delete: 'd', 'squeeze-repeats': 's', complement: 'c' });
    if (o === null) return 2;
    const set1 = trSet(o.rest[0] ?? '');
    const set2 = o.rest[1] === undefined ? null : trSet(o.rest[1]);
    if (o.rest[0] === undefined || set1 === null || (o.rest[1] !== undefined && set2 === null)) {
      ctx.err(o.rest[0] === undefined ? 'tr: missing operand\n' : 'tr: invalid set\n');
      return 1;
    }
    const translating = !o.has('d') && set2 !== null;
    if (!o.has('d') && !o.has('s') && set2 === null) {
      ctx.err(`tr: missing operand after '${o.rest[0]}'\n`);
      return 1;
    }
    const members = new Set(set1);
    const inSet1 = (c: string): boolean => members.has(c) !== o.has('c');
    const map = new Map<string, string>();
    if (translating && set2 !== null && set2.length > 0) set1.forEach((c, i) => map.set(c, set2[Math.min(i, set2.length - 1)] as string));
    const squeeze = o.has('s') ? new Set(translating || (o.has('d') && set2 !== null) ? (set2 ?? []) : set1) : null;
    let result = '';
    let previous = '';
    for (const c of ctx.stdin) {
      let outChar = c;
      if (o.has('d')) {
        if (inSet1(c)) continue;
      } else if (translating && inSet1(c)) {
        outChar = o.has('c') ? ((set2 as string[]).at(-1) ?? c) : (map.get(c) ?? c);
      }
      if (squeeze !== null && outChar === previous && (squeeze.has(outChar) !== (o.has('c') && !translating && !o.has('d')))) continue;
      result += outChar;
      previous = outChar;
    }
    ctx.out(result);
    return 0;
  },
};

// --- grep --------------------------------------------------------------------------------

/** Rend un texte littéral dans la syntaxe de base (pour grep -F). */
function escapeBasic(text: string): string {
  return text.replace(/[\\.[\]*^$]/g, '\\$&');
}

function compile(ctx: Ctx, pattern: string, opts: RegexOptions, budget: RegexBudget): Regex | null {
  try {
    return Regex.compile(pattern, opts, budget);
  } catch (error) {
    if (!(error instanceof RegexError)) throw error;
    ctx.err(`${ctx.name}: ${error.message}\n`);
    return null;
  }
}

const grep: CommandDef = {
  summary: { fr: 'cherche un motif dans un texte', en: 'search for a pattern in a text' },
  usage: 'grep [-i] [-v] [-n] [-c] [-l] [-r] [-E] [-F] [-w] [-x] [-o] [-q] [-e motif] motif [fichier...]',
  run(ctx) {
    const o = options(ctx, 'ivnclrREFwxoqhHsK', 'em', {
      'ignore-case': 'i', 'invert-match': 'v', 'line-number': 'n', count: 'c', 'files-with-matches': 'l', recursive: 'r',
      'extended-regexp': 'E', 'fixed-strings': 'F', 'word-regexp': 'w', 'line-regexp': 'x', 'only-matching': 'o', quiet: 'q',
      silent: 'q', 'no-filename': 'h', 'with-filename': 'H', 'no-messages': 's', regexp: 'e', 'max-count': 'm', color: 'K', colour: 'K',
    });
    if (o === null) return 2;
    const rest = [...o.rest];
    const sources = o.values('e').length > 0 ? o.values('e') : rest.length > 0 ? [rest.shift() as string] : null;
    if (sources === null) {
      ctx.err('Usage: grep [OPTION]... PATTERNS [FILE]...\n');
      return 2;
    }
    const max = o.value('m') === undefined ? Infinity : toInt(o.value('m'));
    if (max === null) {
      ctx.err('grep: invalid max count\n');
      return 2;
    }
    const budget = ctx.shell.regexBudget;
    const extended = o.has('E');
    const regexes: Regex[] = [];
    for (const source of sources.flatMap((s) => s.split('\n'))) {
      let pattern = o.has('F') ? escapeBasic(source) : source;
      const group = (inner: string): string => (extended && !o.has('F') ? `(${inner})` : `\\(${inner}\\)`);
      if (o.has('x')) pattern = `^${group(pattern)}$`;
      else if (o.has('w')) pattern = `\\<${group(pattern)}\\>`;
      const regex = compile(ctx, pattern, { extended: extended && !o.has('F'), ignoreCase: o.has('i') }, budget);
      if (regex === null) return 2;
      regexes.push(regex);
    }

    const recursive = o.has('r') || o.has('R');
    let status = 2;
    let found = false;
    let failed = false;
    const files: string[] = [];
    const addTree = (path: string, depth: number): void => {
      if (files.length > 3000 || depth > 50) return;
      try {
        const inode = ctx.fs.resolve(ctx.actor, ctx.cwd, path);
        if (inode.type !== 'dir') files.push(path);
        else for (const name of ctx.fs.readdir(ctx.actor, ctx.cwd, path)) addTree(joinPath(path, name), depth + 1);
      } catch (error) {
        if (!o.has('s')) ctx.fail(path, error);
        failed = true;
      }
    };
    if (recursive) for (const path of rest.length === 0 ? ['.'] : rest) addTree(path, 0);
    else files.push(...rest);
    const { inputs, failed: unreadable } = o.has('s') && !recursive ? readQuiet(ctx, files) : readInputs(ctx, files);
    failed = failed || unreadable;
    const showName = !o.has('h') && (o.has('H') || inputs.length > 1 || recursive);

    for (const input of inputs) {
      let count = 0;
      const prefix = showName ? `${input.name}:` : '';
      const all = lines(input.text);
      for (let n = 0; n < all.length && count < max; n++) {
        const line = all[n] as string;
        const hit = regexes.some((regex) => regex.test(line));
        if (hit === o.has('v')) continue;
        count++;
        if (o.has('q') || o.has('c') || o.has('l')) continue;
        const number = o.has('n') ? `${n + 1}:` : '';
        if (o.has('o') && !o.has('v')) {
          // -o : seulement les parties trouvées, une par ligne.
          for (let at = 0; at <= line.length; ) {
            let best: { index: number; end: number } | null = null;
            for (const regex of regexes) {
              const m = regex.exec(line, at);
              if (m !== null && (best === null || m.index < best.index)) best = m;
            }
            if (best === null) break;
            if (best.end > best.index) ctx.out(`${prefix}${number}${line.slice(best.index, best.end)}\n`);
            at = best.end > best.index ? best.end : best.index + 1;
          }
        } else {
          ctx.out(`${prefix}${number}${line}\n`);
        }
      }
      if (count > 0) found = true;
      if (o.has('q')) {
        if (found) break;
      } else if (o.has('c')) {
        ctx.out(`${prefix}${count}\n`);
      } else if (o.has('l') && count > 0) {
        ctx.out(`${input.name}\n`);
      }
    }
    status = found ? 0 : 1;
    return failed && !(o.has('q') && found) ? 2 : status;
  },
};

function readQuiet(ctx: Ctx, files: readonly string[]): { inputs: Input[]; failed: boolean } {
  return readInputs(withCtx(ctx, { fail: () => undefined }), files);
}

// --- sed ---------------------------------------------------------------------------------

type Address = { kind: 'line'; n: number } | { kind: 'last' } | { kind: 're'; regex: Regex };

interface SedCommand {
  from: Address | null;
  to: Address | null;
  negate: boolean;
  name: string;
  regex?: Regex;
  replacement?: string;
  global?: boolean;
  nth?: number;
  print?: boolean;
  text?: string;
  map?: Map<string, string>;
  /** Plage d'adresses en cours. */
  active: boolean;
}

class SedError extends Error {}
class SedUnsupported extends Error {}

function parseSed(script: string, extended: boolean, budget: RegexBudget): SedCommand[] {
  const commands: SedCommand[] = [];
  let i = 0;
  /** Lit jusqu'au délimiteur ; « \délimiteur » donne le délimiteur lui-même. */
  const until = (delimiter: string): string => {
    let out = '';
    for (; i < script.length; i++) {
      const c = script[i] as string;
      if (c === '\\' && i + 1 < script.length) {
        const next = script[++i] as string;
        out += next === delimiter ? delimiter : next === 'n' && delimiter !== 'n' ? '\\n' : `\\${next}`;
      } else if (c === delimiter) {
        i++;
        return out;
      } else {
        out += c;
      }
    }
    throw new SedError('unterminated command');
  };
  const address = (): Address | null => {
    const c = script[i];
    if (c === '$') {
      i++;
      return { kind: 'last' };
    }
    if (c === '/') {
      i++;
      return { kind: 're', regex: Regex.compile(until('/'), { extended }, budget) };
    }
    const m = /^\d{1,7}/.exec(script.slice(i));
    if (m === null) return null;
    i += m[0].length;
    return { kind: 'line', n: Number(m[0]) };
  };
  while (i < script.length) {
    if (/[\s;]/.test(script[i] as string)) {
      i++;
      continue;
    }
    if (commands.length >= 50) throw new SedError('too many commands');
    const from = address();
    let to: Address | null = null;
    if (from !== null && script[i] === ',') {
      i++;
      to = address();
      if (to === null) throw new SedError('unexpected `,\'');
    }
    while (script[i] === ' ') i++;
    const negate = script[i] === '!';
    if (negate) i++;
    while (script[i] === ' ') i++;
    const name = script[i++];
    if (name === undefined) throw new SedError('missing command');
    const command: SedCommand = { from, to, negate, name, active: false };
    if (name === 's') {
      const delimiter = script[i++];
      if (delimiter === undefined || delimiter === '\n' || delimiter === '\\') throw new SedError('unterminated `s\' command');
      const source = until(delimiter);
      command.replacement = until(delimiter);
      const flags = /^[gpiI0-9]*/.exec(script.slice(i))?.[0] ?? '';
      i += flags.length;
      command.regex = Regex.compile(source, { extended, ignoreCase: /[iI]/.test(flags) }, budget);
      command.global = flags.includes('g');
      command.print = flags.includes('p');
      const nth = /\d+/.exec(flags);
      if (nth !== null) command.nth = Number(nth[0]);
    } else if (name === 'y') {
      const delimiter = script[i++];
      if (delimiter === undefined) throw new SedError('unterminated `y\' command');
      const a = [...until(delimiter).replace(/\\n/g, '\n')];
      const b = [...until(delimiter).replace(/\\n/g, '\n')];
      if (a.length !== b.length) throw new SedError('strings for `y\' command are different lengths');
      command.map = new Map(a.map((c, k) => [c, b[k] as string]));
    } else if (name === 'a' || name === 'i' || name === 'c') {
      const end = script.indexOf('\n', i);
      command.text = script.slice(i, end === -1 ? undefined : end).replace(/^\s*\\?\s*/, '');
      i = end === -1 ? script.length : end;
    } else if (!'pdq='.includes(name)) {
      throw new SedUnsupported(name);
    }
    commands.push(command);
  }
  return commands;
}

/** Texte de remplacement de s/// : & = tout le texte trouvé, \1 à \9 = groupes. */
function expand(replacement: string, groups: Array<string | undefined>): string {
  let out = '';
  for (let i = 0; i < replacement.length; i++) {
    const c = replacement[i] as string;
    if (c === '&') out += groups[0] ?? '';
    else if (c === '\\' && i + 1 < replacement.length) {
      const e = replacement[++i] as string;
      out += e >= '0' && e <= '9' ? (groups[Number(e)] ?? '') : e === 'n' ? '\n' : e;
    } else out += c;
  }
  return out;
}

const sed: CommandDef = {
  summary: { fr: 'modifie un texte ligne par ligne', en: 'edit a text line by line' },
  usage: "sed [-n] [-E] [-i] [-e script] 'script' [fichier...]   (commandes : s/motif/texte/[g] p d q y a i c =, adresses : 3  $  /motif/  2,5)",
  run(ctx) {
    const o = options(ctx, 'nEri', 'e', { quiet: 'n', silent: 'n', 'regexp-extended': 'E', 'in-place': 'i', expression: 'e' });
    if (o === null) return 2;
    const rest = [...o.rest];
    const script = o.values('e').length > 0 ? o.values('e').join('\n') : rest.shift();
    if (script === undefined) {
      ctx.err('Usage: sed [OPTION]... {script-only-if-no-other-script} [input-file]...\n');
      return 1;
    }
    const budget = ctx.shell.regexBudget;
    let commands: SedCommand[];
    try {
      commands = parseSed(script, o.has('E') || o.has('r'), budget);
    } catch (error) {
      if (error instanceof SedUnsupported) return ctx.unsupportedOption(`commande ${error.message}`);
      if (!(error instanceof SedError) && !(error instanceof RegexError)) throw error;
      ctx.err(`sed: -e expression #1: ${error.message}\n`);
      return 1;
    }
    if (o.has('i') && rest.length === 0) {
      ctx.err('sed: no input files\n');
      return 1;
    }

    const process = (text: string): string => {
      let out = '';
      const all = lines(text);
      const matches = (address: Address, n: number, line: string): boolean =>
        address.kind === 'line' ? n === address.n : address.kind === 'last' ? n === all.length : address.regex.test(line);
      for (let index = 0; index < all.length; index++) {
        const n = index + 1;
        let space = all[index] as string;
        let deleted = false;
        let quit = false;
        const after: string[] = [];
        for (const command of commands) {
          let selected: boolean;
          if (command.from === null) selected = true;
          else if (command.to === null) selected = matches(command.from, n, space);
          else if (command.active) {
            selected = true;
            // La plage se ferme sur la ligne qui correspond à la seconde adresse.
            if (command.to.kind === 'line' ? n >= command.to.n : matches(command.to, n, space)) command.active = false;
          } else {
            selected = matches(command.from, n, space);
            if (selected && !(command.to.kind === 'line' && command.to.n <= n)) command.active = true;
          }
          if (selected === command.negate) continue;
          if (command.name === 's' && command.regex !== undefined) {
            let result = '';
            let at = 0;
            let seen = 0;
            let changed = false;
            while (at <= space.length) {
              const m = command.regex.exec(space, at);
              if (m === null) break;
              seen++;
              const wanted = command.nth === undefined ? true : command.global ? seen >= command.nth : seen === command.nth;
              result += space.slice(at, m.index) + (wanted ? expand(command.replacement ?? '', m.groups) : (m.groups[0] ?? ''));
              changed = changed || wanted;
              if (m.end === m.index) {
                // Correspondance vide : on avance d'un caractère pour ne pas boucler.
                result += space[m.index] ?? '';
                at = m.index + 1;
              } else {
                at = m.end;
              }
              if (!command.global && (command.nth === undefined || seen >= command.nth)) break;
            }
            if (changed) {
              space = result + space.slice(at);
              if (command.print) out += `${space}\n`;
            }
          } else if (command.name === 'y' && command.map !== undefined) {
            const map = command.map;
            space = [...space].map((c) => map.get(c) ?? c).join('');
          } else if (command.name === 'p') {
            out += `${space}\n`;
          } else if (command.name === '=') {
            out += `${n}\n`;
          } else if (command.name === 'a') {
            after.push(command.text ?? '');
          } else if (command.name === 'i') {
            out += `${command.text ?? ''}\n`;
          } else if (command.name === 'c') {
            out += `${command.text ?? ''}\n`;
            deleted = true;
            break;
          } else if (command.name === 'd') {
            deleted = true;
            break;
          } else if (command.name === 'q') {
            quit = true;
            break;
          }
        }
        if (!deleted && !o.has('n')) out += `${space}\n`;
        for (const text of after) out += `${text}\n`;
        if (quit) break;
      }
      for (const command of commands) command.active = false;
      return out;
    };

    if (o.has('i')) {
      let status = 0;
      for (const path of rest) {
        try {
          ctx.fs.writeFile(ctx.actor, ctx.cwd, path, process(ctx.fs.readFile(ctx.actor, ctx.cwd, path)));
        } catch (error) {
          ctx.err(`sed: can't read ${path}: ${reason(error)}\n`);
          status = 1;
        }
      }
      return status;
    }
    const { inputs, failed } = readInputs(ctx, rest);
    ctx.out(process(inputs.map((input) => (input.text === '' || input.text.endsWith('\n') ? input.text : `${input.text}\n`)).join('')));
    return failed ? 2 : 0;
  },
};

// --- tee, xargs ------------------------------------------------------------------------------

const tee: CommandDef = {
  summary: { fr: 'recopie l\'entrée dans des fichiers et à l\'écran', en: 'copy the input to files and to the screen' },
  usage: 'tee [-a] fichier...',
  run(ctx) {
    const o = options(ctx, 'a', '', { append: 'a' });
    if (o === null) return 2;
    let status = 0;
    for (const path of o.rest) {
      try {
        ctx.fs.writeFile(ctx.actor, ctx.cwd, path, ctx.stdin, o.has('a'));
      } catch (error) {
        ctx.fail(path, error);
        status = 1;
      }
    }
    ctx.out(ctx.stdin);
    return status;
  },
};

const xargs: CommandDef = {
  summary: { fr: 'passe les mots de l\'entrée en arguments d\'une commande', en: 'pass the words of the input as arguments of a command' },
  usage: 'xargs [-n nombre] commande [arguments]',
  run(ctx) {
    // Les options de xargs s'arrêtent au nom de la commande.
    let first = 0;
    let perCall = Infinity;
    if (ctx.args[0] === '-n') {
      const n = toInt(ctx.args[1], 1000);
      if (n === null || n === 0) {
        ctx.err('xargs: invalid number for -n option\n');
        return 1;
      }
      perCall = n;
      first = 2;
    } else if (ctx.args[0]?.startsWith('-')) {
      return ctx.unsupportedOption(ctx.args[0]);
    }
    const command = ctx.args[first] ?? 'echo';
    const fixed = ctx.args.slice(first + 1);
    const words = ctx.stdin.split(/\s+/).filter((word) => word !== '').slice(0, 1000);
    if (words.length === 0) return 0;
    let status = 0;
    for (let at = 0, calls = 0; at < words.length && calls < 50; calls++) {
      const chunk = words.slice(at, perCall === Infinity ? undefined : at + perCall);
      at += chunk.length;
      const result = ctx.shell.dispatch(command, [...fixed, ...chunk], '', ctx.out, ctx.err, ctx.root, false);
      if (result !== 0) status = result === 127 ? 127 : 123;
    }
    return status;
  },
};

export const TEXT_COMMANDS: ReadonlyArray<[string, CommandDef]> = [
  ['head', head],
  ['tail', tail],
  ['wc', wc],
  ['sort', sort],
  ['uniq', uniq],
  ['cut', cut],
  ['tr', tr],
  ['grep', grep],
  ['sed', sed],
  ['tee', tee],
  ['xargs', xargs],
];
