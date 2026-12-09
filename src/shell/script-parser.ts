// Analyse des scripts bash (mode « script » du simulateur).
//
// Grammaire gérée : listes (; && || retour à la ligne), tubes, ! , redirections
// (< > >> 2> 2>&1 >&2 &> &>> << <<- <<<), if/elif/else, for (deux formes), while, until,
// case, { ...; }, ( ... ), fonctions, (( ... )), [[ ... ]], tableaux simples,
// $(...), `...`, $((...)), ${...} (formes courantes), $'...'.
// Non géré : tâches de fond (&), substitution de processus <( ), select, coproc, time.
//
// L'analyse produit un arbre de données ; rien n'est exécuté ici.

export interface Param {
  /** Nom de variable, ou paramètre spécial : ? # @ * $ ! - 0 1 2… */
  readonly name: string;
  /** Indice de tableau : un mot, ou « @ » / « * » pour tous les éléments. */
  readonly index?: SWord | '@' | '*';
  /** ${#x} : longueur. */
  readonly length?: boolean;
  /** ${!x} : variable dont le nom est la valeur de x ; ${!t[@]} : indices du tableau. */
  readonly indirect?: boolean;
  /** Opération : :- - := = :+ + :? ? # ## % %% / // /# /% : ^^ ^ ,, , */
  readonly op?: string;
  readonly arg?: SWord;
  /** Second argument (remplacement de ${x/a/b}, longueur de ${x:1:2}). */
  readonly arg2?: SWord;
}

/** Morceau d'un mot. Compatible avec les mots du mode interactif (text, quoted, variable). */
export interface Seg {
  readonly text: string;
  /** Protégé par des guillemets : ni découpage, ni joker, ni accolades. */
  readonly quoted: boolean;
  readonly variable?: string;
  readonly param?: Param;
  readonly subst?: Node;
  readonly arith?: SWord;
}

export type SWord = readonly Seg[];

export interface Heredoc {
  delimiter: string;
  strip: boolean;
  quoted: boolean;
  body: SWord;
}

export interface SRedirect {
  readonly fd: number;
  /** read <, write >, append >>, dup >&N / <&N, heredoc <<, herestring <<<, both &> (append: &>>). */
  readonly mode: 'read' | 'write' | 'append' | 'dup' | 'heredoc' | 'herestring' | 'both' | 'bothAppend';
  readonly target: SWord | null;
  /** Pour dup : descripteur cible. */
  readonly to?: number;
  readonly heredoc?: Heredoc;
}

export interface Assignment {
  readonly name: string;
  readonly index?: SWord;
  readonly value: SWord;
  readonly array?: readonly SWord[];
  readonly append: boolean;
}

export type CondExpr =
  | { readonly type: 'unary'; readonly op: string; readonly arg: SWord }
  | { readonly type: 'binary'; readonly op: string; readonly left: SWord; readonly right: SWord }
  | { readonly type: 'word'; readonly word: SWord }
  | { readonly type: 'not'; readonly expr: CondExpr }
  | { readonly type: 'and' | 'or'; readonly left: CondExpr; readonly right: CondExpr };

export type Node =
  | { readonly type: 'simple'; readonly assignments: readonly Assignment[]; readonly words: readonly SWord[]; readonly redirects: readonly SRedirect[]; readonly line: number }
  | { readonly type: 'pipeline'; readonly negate: boolean; readonly commands: readonly Node[] }
  | { readonly type: 'andor'; readonly first: Node; readonly rest: ReadonlyArray<{ readonly op: '&&' | '||'; readonly node: Node }> }
  | { readonly type: 'list'; readonly items: readonly Node[] }
  | { readonly type: 'if'; readonly clauses: ReadonlyArray<{ readonly cond: Node; readonly body: Node }>; readonly otherwise: Node | null; readonly redirects: readonly SRedirect[] }
  | { readonly type: 'for'; readonly name: string; readonly words: readonly SWord[] | null; readonly body: Node; readonly redirects: readonly SRedirect[] }
  | { readonly type: 'cfor'; readonly init: SWord; readonly cond: SWord; readonly step: SWord; readonly body: Node; readonly redirects: readonly SRedirect[] }
  | { readonly type: 'while'; readonly until: boolean; readonly cond: Node; readonly body: Node; readonly redirects: readonly SRedirect[] }
  | { readonly type: 'case'; readonly word: SWord; readonly items: ReadonlyArray<{ readonly patterns: readonly SWord[]; readonly body: Node | null }>; readonly redirects: readonly SRedirect[] }
  | { readonly type: 'group'; readonly body: Node; readonly redirects: readonly SRedirect[] }
  | { readonly type: 'subshell'; readonly body: Node; readonly redirects: readonly SRedirect[] }
  | { readonly type: 'func'; readonly name: string; readonly body: Node }
  | { readonly type: 'arith'; readonly expr: SWord; readonly redirects: readonly SRedirect[]; readonly line: number }
  | { readonly type: 'cond'; readonly expr: CondExpr; readonly redirects: readonly SRedirect[]; readonly line: number };

export type ScriptUnsupported = 'background' | 'procsubst' | 'select' | 'coproc' | 'time' | 'redirect';

export type ScriptParseResult =
  | { readonly ok: true; readonly program: Node }
  | { readonly ok: false; readonly kind: 'syntax'; readonly detail: string; readonly line: number }
  | { readonly ok: false; readonly kind: 'unsupported'; readonly detail: ScriptUnsupported; readonly line: number };

/** Taille maximale d'un script, en caractères. */
export const MAX_SCRIPT = 64 * 1024;
const MAX_NESTING = 100;

class SyntaxErr extends Error {
  constructor(
    message: string,
    readonly pos: number,
  ) {
    super(message);
  }
}
class UnsupportedErr extends Error {
  constructor(
    readonly detail: ScriptUnsupported,
    readonly pos: number,
  ) {
    super(detail);
  }
}

type Tok =
  | { readonly k: 'word'; readonly word: SWord; readonly plain: string | null; readonly array?: readonly SWord[]; readonly start: number; readonly end: number }
  | { readonly k: 'op'; readonly op: string; readonly start: number; readonly end: number }
  | { readonly k: 'redir'; readonly fd: number | null; readonly op: string; readonly heredoc?: Heredoc; readonly start: number; readonly end: number }
  | { readonly k: 'eof'; readonly start: number; readonly end: number };

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const META = /[\s|&;<>()]/;

/** Texte d'un mot sans guillemets ni développement, ou null. */
function plainOf(word: SWord): string | null {
  if (word.length === 0) return null;
  let text = '';
  for (const s of word) {
    if (s.quoted || s.variable !== undefined || s.param !== undefined || s.subst !== undefined || s.arith !== undefined) return null;
    text += s.text;
  }
  return text;
}

class Lexer {
  pos: number;
  private pendingDelimiter: Heredoc | null = null;
  private pending: Heredoc[] = [];

  constructor(
    readonly src: string,
    start: number,
    private readonly depth: number,
  ) {
    this.pos = start;
  }

  private ch(i = this.pos): string {
    return this.src[i] ?? '';
  }

  next(): Tok {
    const src = this.src;
    for (;;) {
      const c = this.ch();
      if (c === ' ' || c === '\t' || c === '\r') this.pos++;
      else if (c === '\\' && this.ch(this.pos + 1) === '\n') this.pos += 2;
      else if (c === '#') {
        while (this.pos < src.length && src[this.pos] !== '\n') this.pos++;
      } else break;
    }
    const start = this.pos;
    if (this.pos >= src.length) {
      this.readHeredocs();
      return { k: 'eof', start, end: start };
    }
    const c = this.ch();
    const two = src.slice(this.pos, this.pos + 2);
    const three = src.slice(this.pos, this.pos + 3);
    const op = (o: string): Tok => {
      this.pos += o.length;
      return { k: 'op', op: o, start, end: this.pos };
    };
    if (c === '\n') {
      this.pos++;
      this.readHeredocs();
      return { k: 'op', op: '\n', start, end: this.pos };
    }
    if (three === ';;&' || two === ';&') throw new SyntaxErr(`syntax error near unexpected token \`${two}'`, start);
    if (two === ';;') return op(';;');
    if (c === ';') return op(';');
    if (two === '&&') return op('&&');
    if (two === '||') return op('||');
    if (two === '|&') throw new UnsupportedErr('redirect', start);
    if (c === '|') return op('|');
    if (three === '&>>') return this.redir(null, '&>>', start, 3);
    if (two === '&>') return this.redir(null, '&>', start, 2);
    if (c === '&') throw new UnsupportedErr('background', start);
    if (c === '(' || c === ')') return op(c);
    // Redirection, avec un chiffre éventuel devant (« 2> », « 1>&2 »).
    let fd: number | null = null;
    let at = this.pos;
    if (/[0-9]/.test(c) && /[<>]/.test(this.ch(this.pos + 1))) {
      fd = Number(c);
      at++;
    }
    const r = this.ch(at);
    if (r === '<' || r === '>') {
      const rest = src.slice(at, at + 3);
      if (rest.startsWith('<(') || rest.startsWith('>(')) throw new UnsupportedErr('procsubst', start);
      for (const o of ['<<<', '<<-', '<<', '<&', '<>', '>>', '>&', '>|', '<', '>']) {
        if (rest.startsWith(o)) {
          if (o === '<>') throw new UnsupportedErr('redirect', start);
          this.pos = at;
          return this.redir(fd, o === '>|' ? '>' : o, start, o.length);
        }
      }
    }
    return this.word(start);
  }

  private redir(fd: number | null, op: string, start: number, length: number): Tok {
    this.pos += length;
    if (op === '<<' || op === '<<-') {
      const heredoc: Heredoc = { delimiter: '', strip: op === '<<-', quoted: false, body: [] };
      this.pendingDelimiter = heredoc;
      return { k: 'redir', fd, op, heredoc, start, end: this.pos };
    }
    return { k: 'redir', fd, op, start, end: this.pos };
  }

  word(start: number): Tok {
    const segs: Seg[] = [];
    let plain = '';
    const flush = (): void => {
      if (plain !== '') segs.push({ text: plain, quoted: false });
      plain = '';
    };
    let sawQuote = false;
    let array: SWord[] | undefined;
    while (this.pos < this.src.length) {
      const c = this.ch();
      if (META.test(c)) {
        // NOM=( … ) : affectation de tableau.
        if (c === '(' && segs.length === 0 && /^[A-Za-z_][A-Za-z0-9_]*\+?=$/.test(plain)) {
          this.pos++;
          array = this.arrayElements();
          break;
        }
        break;
      }
      if (c === '\\') {
        flush();
        const n = this.ch(this.pos + 1);
        if (n === '\n') {
          this.pos += 2;
          continue;
        }
        if (n !== '') segs.push({ text: n, quoted: true });
        this.pos += 2;
        sawQuote = true;
      } else if (c === "'") {
        const end = this.src.indexOf("'", this.pos + 1);
        if (end === -1) throw new SyntaxErr("unexpected EOF while looking for matching `''", this.pos);
        flush();
        segs.push({ text: this.src.slice(this.pos + 1, end), quoted: true });
        this.pos = end + 1;
        sawQuote = true;
      } else if (c === '"') {
        flush();
        this.pos++;
        segs.push(...this.doubleQuoted());
        sawQuote = true;
      } else if (c === '`') {
        flush();
        segs.push(this.backquote(false));
      } else if (c === '$') {
        flush();
        const n = this.ch(this.pos + 1);
        if (n === "'") {
          this.pos += 2;
          segs.push({ text: this.ansiC(), quoted: true });
          sawQuote = true;
        } else if (n === '"') {
          this.pos += 2;
          segs.push(...this.doubleQuoted());
          sawQuote = true;
        } else {
          segs.push(this.dollar(false));
        }
      } else {
        plain += c;
        this.pos++;
      }
    }
    flush();
    const word: SWord = segs.length === 0 && !sawQuote ? [] : segs;
    if (this.pendingDelimiter !== null) {
      const heredoc = this.pendingDelimiter;
      this.pendingDelimiter = null;
      heredoc.delimiter = word.map((s) => s.text).join('');
      heredoc.quoted = sawQuote;
      this.pending.push(heredoc);
    }
    const tok: Tok = { k: 'word', word, plain: sawQuote ? null : plainOf(word), start, end: this.pos };
    return array === undefined ? tok : { ...tok, array };
  }

  private arrayElements(): SWord[] {
    const items: SWord[] = [];
    for (;;) {
      const t = this.next();
      if (t.k === 'op' && t.op === '\n') continue;
      if (t.k === 'op' && t.op === ')') return items;
      if (t.k !== 'word') throw new SyntaxErr(`syntax error near unexpected token \`${t.k === 'eof' ? 'newline' : t.k === 'op' ? t.op : t.op}'`, t.start);
      items.push(t.word);
      if (items.length > 10_000) throw new SyntaxErr('array too large', t.start);
    }
  }

  /**
   * Contenu entre guillemets doubles ; pos est juste après le « " » ouvrant.
   * Mode « text » : jusqu'à la fin du texte, « " » ordinaire (document en ligne, calcul).
   */
  doubleQuoted(mode: 'dq' | 'text' = 'dq'): Seg[] {
    const segs: Seg[] = [];
    let text = '';
    const escapable = mode === 'dq' ? '"\\$`\n' : '\\$`\n';
    for (;;) {
      if (this.pos >= this.src.length) {
        if (mode === 'text') break;
        throw new SyntaxErr('unexpected EOF while looking for matching `"\'', this.pos);
      }
      const d = this.ch();
      if (d === '"' && mode === 'dq') {
        this.pos++;
        break;
      }
      if (d === '\\' && escapable.includes(this.ch(this.pos + 1))) {
        if (this.ch(this.pos + 1) !== '\n') text += this.ch(this.pos + 1);
        this.pos += 2;
      } else if (d === '$' || d === '`') {
        if (text !== '') segs.push({ text, quoted: true });
        text = '';
        segs.push(d === '$' ? this.dollar(true) : this.backquote(true));
      } else {
        text += d;
        this.pos++;
      }
    }
    // Des guillemets vides comptent comme un mot vide.
    segs.push({ text, quoted: true });
    return segs;
  }

  /** $'…' : séquences \n, \t… ; pos est juste après « $' ». */
  private ansiC(): string {
    let out = '';
    for (;;) {
      if (this.pos >= this.src.length) throw new SyntaxErr("unexpected EOF while looking for matching `''", this.pos);
      const c = this.ch();
      this.pos++;
      if (c === "'") return out;
      if (c !== '\\') {
        out += c;
        continue;
      }
      const e = this.ch();
      this.pos++;
      const map: Record<string, string> = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' };
      if (map[e] !== undefined) out += map[e];
      else if (e === 'x') {
        const m = /^[0-9a-fA-F]{1,2}/.exec(this.src.slice(this.pos));
        if (m) {
          out += String.fromCharCode(parseInt(m[0], 16));
          this.pos += m[0].length;
        } else out += '\\x';
      } else if (/[0-7]/.test(e)) {
        const m = /^[0-7]{0,2}/.exec(this.src.slice(this.pos)) as RegExpExecArray;
        out += String.fromCharCode(parseInt(e + m[0], 8));
        this.pos += m[0].length;
      } else out += `\\${e}`;
    }
  }

  private backquote(quoted: boolean): Seg {
    const open = this.pos;
    this.pos++;
    let body = '';
    for (;;) {
      if (this.pos >= this.src.length) throw new SyntaxErr('unexpected EOF while looking for matching ``\'', open);
      const c = this.ch();
      if (c === '`') {
        this.pos++;
        break;
      }
      if (c === '\\' && '`\\$'.includes(this.ch(this.pos + 1))) {
        body += this.ch(this.pos + 1);
        this.pos += 2;
      } else {
        body += c;
        this.pos++;
      }
    }
    return { text: '', quoted, subst: parseSub(body, this.depth + 1, open) };
  }

  /** Lit « $… » ; pos est sur le « $ ». */
  private dollar(quoted: boolean): Seg {
    const src = this.src;
    const n = this.ch(this.pos + 1);
    if (n === '(' && this.ch(this.pos + 2) === '(') {
      const found = this.arithEnd(this.pos + 3);
      if (found !== null) {
        const content = src.slice(this.pos + 3, found);
        this.pos = found + 2;
        return { text: '', quoted, arith: parseText(content, this.depth + 1) };
      }
    }
    if (n === '(') {
      if (this.depth > MAX_NESTING) throw new SyntaxErr('expression nested too deeply', this.pos);
      const parser = new Parser(src, this.pos + 2, this.depth + 1);
      const body = parser.list();
      const close = parser.take();
      if (close.k !== 'op' || close.op !== ')') parser.fail(close);
      this.pos = close.end;
      return { text: '', quoted, subst: body };
    }
    if (n === '{') {
      const end = this.braceEnd(this.pos + 2);
      const inner = src.slice(this.pos + 2, end);
      const at = this.pos;
      this.pos = end + 1;
      return { text: '', quoted, param: parseParam(inner, this.depth + 1, at) };
    }
    if (n !== '' && '?#@*$!-0123456789'.includes(n)) {
      this.pos += 2;
      return { text: '', quoted, variable: n };
    }
    if (/[A-Za-z_]/.test(n)) {
      let end = this.pos + 1;
      while (end < src.length && /[A-Za-z0-9_]/.test(src[end] as string)) end++;
      const name = src.slice(this.pos + 1, end);
      this.pos = end;
      return { text: '', quoted, variable: name };
    }
    // « $ » seul : caractère ordinaire.
    this.pos++;
    return { text: '$', quoted };
  }

  /** Position du « )) » fermant un calcul commencé avant from, ou null. */
  arithEnd(from: number): number | null {
    let depth = 0;
    for (let i = from; i < this.src.length; i++) {
      const c = this.src[i];
      if (c === '(') depth++;
      else if (c === ')') {
        if (depth === 0) return this.src[i + 1] === ')' ? i : null;
        depth--;
      }
    }
    return null;
  }

  private braceEnd(from: number): number {
    let depth = 0;
    let quote: string | null = null;
    for (let i = from; i < this.src.length; i++) {
      const c = this.src[i];
      if (quote !== null) {
        if (c === '\\' && quote === '"') i++;
        else if (c === quote) quote = null;
        continue;
      }
      if (c === '\\') i++;
      else if (c === "'" || c === '"') quote = c;
      else if (c === '{') depth++;
      else if (c === '}') {
        if (depth === 0) return i;
        depth--;
      }
    }
    throw new SyntaxErr("unexpected EOF while looking for matching `}'", from);
  }

  /** Expression régulière à droite de =~ : jusqu'à un blanc hors parenthèses. */
  regexWord(): SWord {
    while (this.ch() === ' ' || this.ch() === '\t') this.pos++;
    const segs: Seg[] = [];
    let plain = '';
    let depth = 0;
    const flush = (): void => {
      if (plain !== '') segs.push({ text: plain, quoted: false });
      plain = '';
    };
    while (this.pos < this.src.length) {
      const c = this.ch();
      if (depth === 0 && (/\s/.test(c) || (c === ']' && this.ch(this.pos + 1) === ']'))) break;
      if (c === '(') depth++;
      if (c === ')') depth--;
      if (c === '\\') {
        plain += c + this.ch(this.pos + 1);
        this.pos += 2;
      } else if (c === "'") {
        const end = this.src.indexOf("'", this.pos + 1);
        if (end === -1) throw new SyntaxErr("unexpected EOF while looking for matching `''", this.pos);
        flush();
        segs.push({ text: this.src.slice(this.pos + 1, end), quoted: true });
        this.pos = end + 1;
      } else if (c === '"') {
        flush();
        this.pos++;
        segs.push(...this.doubleQuoted());
      } else if (c === '$' && /[A-Za-z_{(]/.test(this.ch(this.pos + 1))) {
        flush();
        segs.push(this.dollar(false));
      } else {
        plain += c;
        this.pos++;
      }
    }
    flush();
    if (segs.length === 0) throw new SyntaxErr('syntax error in conditional expression', this.pos);
    return segs;
  }

  private readHeredocs(): void {
    for (const heredoc of this.pending) {
      let body = '';
      for (;;) {
        if (this.pos >= this.src.length) break;
        let end = this.src.indexOf('\n', this.pos);
        if (end === -1) end = this.src.length;
        let line = this.src.slice(this.pos, end);
        this.pos = Math.min(end + 1, this.src.length);
        if (heredoc.strip) line = line.replace(/^\t+/, '');
        if (line === heredoc.delimiter) break;
        body += `${line}\n`;
      }
      heredoc.body = heredoc.quoted ? [{ text: body, quoted: true }] : parseText(body, this.depth + 1);
    }
    this.pending = [];
  }
}

/**
 * Texte développé comme entre guillemets doubles ($, `, \), sans guillemets autour :
 * corps d'un document en ligne, contenu de $(( )).
 */
function parseText(text: string, depth: number): SWord {
  return new Lexer(text, 0, depth).doubleQuoted('text');
}

function parseSub(body: string, depth: number, at: number): Node {
  if (depth > MAX_NESTING) throw new SyntaxErr('expression nested too deeply', at);
  const parser = new Parser(body, 0, depth);
  const node = parser.list();
  const end = parser.take();
  if (end.k !== 'eof') parser.fail(end);
  return node;
}

/** Contenu de ${…}. */
function parseParam(inner: string, depth: number, at: number): Param {
  const bad = (): never => {
    throw new SyntaxErr(`\${${inner}}: bad substitution`, at);
  };
  let i = 0;
  let length = false;
  let indirect = false;
  if (inner.startsWith('#') && inner.length > 1) {
    length = true;
    i = 1;
  } else if (inner.startsWith('!') && /^![A-Za-z_]/.test(inner)) {
    indirect = true;
    i = 1;
  }
  const m = /^([A-Za-z_][A-Za-z0-9_]*|[0-9]+|[?#@*$!-])/.exec(inner.slice(i));
  if (m === null) return bad();
  const name = m[1] as string;
  i += name.length;
  let index: SWord | '@' | '*' | undefined;
  if (inner[i] === '[') {
    const close = inner.indexOf(']', i);
    if (close === -1) return bad();
    const raw = inner.slice(i + 1, close);
    index = raw === '@' || raw === '*' ? raw : parseText(raw, depth);
    i = close + 1;
  }
  const rest = inner.slice(i);
  if (rest === '') return { name, ...(index !== undefined ? { index } : {}), ...(length ? { length } : {}), ...(indirect ? { indirect } : {}) };
  if (length || indirect) return bad();
  const word = (text: string): SWord => parseParamWord(text, depth);
  for (const op of [':-', ':=', ':+', ':?', '##', '%%', '//', '/#', '/%', '^^', ',,', '-', '=', '+', '?', '#', '%', '/', '^', ',', ':']) {
    if (!rest.startsWith(op)) continue;
    const arg = rest.slice(op.length);
    const base = { name, ...(index !== undefined ? { index } : {}) };
    if (op === '/' || op === '//' || op === '/#' || op === '/%') {
      const slash = findUnescaped(arg, '/');
      return slash === -1 ? { ...base, op, arg: word(arg), arg2: [] } : { ...base, op, arg: word(arg.slice(0, slash)), arg2: word(arg.slice(slash + 1)) };
    }
    if (op === ':') {
      const colon = findUnescaped(arg, ':');
      return colon === -1 ? { ...base, op, arg: parseText(arg, depth) } : { ...base, op, arg: parseText(arg.slice(0, colon), depth), arg2: parseText(arg.slice(colon + 1), depth) };
    }
    return { ...base, op, arg: word(arg) };
  }
  return bad();
}

function findUnescaped(text: string, char: string): number {
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote !== null) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === '\\') i++;
    else if (c === "'" || c === '"') quote = c;
    else if (c === char) return i;
  }
  return -1;
}

/** Mot à l'intérieur de ${x:-mot} : guillemets permis, blancs gardés. */
function parseParamWord(text: string, depth: number): SWord {
  // Les blancs n'ont pas de sens particulier ici : on les protège avant l'analyse.
  const lexer = new Lexer(text, 0, depth);
  const segs: Seg[] = [];
  while (lexer.pos < text.length) {
    const c = text[lexer.pos] as string;
    if (META.test(c)) {
      segs.push({ text: c, quoted: false });
      lexer.pos++;
      continue;
    }
    const tok = lexer.word(lexer.pos);
    if (tok.k === 'word') segs.push(...tok.word);
  }
  return segs;
}

const TERMINATORS = new Set(['then', 'else', 'elif', 'fi', 'do', 'done', 'esac', '}']);

class Parser {
  private readonly lexer: Lexer;
  private buffer: Tok[] = [];

  constructor(
    readonly src: string,
    start: number,
    private readonly depth: number,
  ) {
    this.lexer = new Lexer(src, start, depth);
  }

  peek(n = 0): Tok {
    while (this.buffer.length <= n) this.buffer.push(this.lexer.next());
    return this.buffer[n] as Tok;
  }

  take(): Tok {
    const tok = this.peek();
    this.buffer.shift();
    return tok;
  }

  fail(tok: Tok): never {
    if (tok.k === 'eof') throw new SyntaxErr('syntax error: unexpected end of file', tok.start);
    const text = tok.k === 'op' ? (tok.op === '\n' ? 'newline' : tok.op) : tok.k === 'redir' ? tok.op : (tok.plain ?? this.src.slice(tok.start, tok.end));
    throw new SyntaxErr(`syntax error near unexpected token \`${text}'`, tok.start);
  }

  private isWord(tok: Tok, text: string): boolean {
    return tok.k === 'word' && tok.plain === text;
  }

  private isOp(tok: Tok, op: string): boolean {
    return tok.k === 'op' && tok.op === op;
  }

  private expectWord(text: string): void {
    const tok = this.take();
    if (!this.isWord(tok, text)) this.fail(tok);
  }

  private skipNewlines(): void {
    while (this.isOp(this.peek(), '\n')) this.take();
  }

  private terminator(tok: Tok): boolean {
    if (tok.k === 'eof') return true;
    if (tok.k === 'op') return tok.op === ')' || tok.op === ';;';
    return tok.k === 'word' && tok.plain !== null && TERMINATORS.has(tok.plain);
  }

  private nest(): number {
    if (this.depth > MAX_NESTING) throw new SyntaxErr('expression nested too deeply', this.peek().start);
    return this.depth;
  }

  line(pos: number): number {
    let line = 1;
    for (let i = 0; i < pos && i < this.src.length; i++) if (this.src[i] === '\n') line++;
    return line;
  }

  /** Suite de commandes, jusqu'à un mot de fin (fi, done…), « ) », « ;; » ou la fin. */
  list(): Node {
    const items: Node[] = [];
    for (;;) {
      this.skipNewlines();
      const tok = this.peek();
      if (this.terminator(tok)) break;
      if (this.isOp(tok, ';')) this.fail(tok);
      items.push(this.andOr());
      const sep = this.peek();
      if (this.isOp(sep, ';') || this.isOp(sep, '\n')) {
        this.take();
        continue;
      }
      break;
    }
    return { type: 'list', items };
  }

  private body(): Node {
    const node = this.list();
    if (node.type === 'list' && node.items.length === 0) this.fail(this.peek());
    return node;
  }

  private andOr(): Node {
    const first = this.pipeline();
    const rest: Array<{ op: '&&' | '||'; node: Node }> = [];
    for (;;) {
      const tok = this.peek();
      if (!this.isOp(tok, '&&') && !this.isOp(tok, '||')) break;
      this.take();
      this.skipNewlines();
      rest.push({ op: (tok as { op: '&&' | '||' }).op, node: this.pipeline() });
    }
    return rest.length === 0 ? first : { type: 'andor', first, rest };
  }

  private pipeline(): Node {
    let negate = false;
    if (this.isWord(this.peek(), '!')) {
      this.take();
      negate = true;
    }
    if (this.isWord(this.peek(), 'time')) throw new UnsupportedErr('time', this.peek().start);
    const commands = [this.command()];
    while (this.isOp(this.peek(), '|')) {
      this.take();
      this.skipNewlines();
      commands.push(this.command());
    }
    return commands.length === 1 && !negate ? (commands[0] as Node) : { type: 'pipeline', negate, commands };
  }

  private redirects(): SRedirect[] {
    const list: SRedirect[] = [];
    while (this.peek().k === 'redir') list.push(this.redirect());
    return list;
  }

  private redirect(): SRedirect {
    const tok = this.take() as Extract<Tok, { k: 'redir' }>;
    const target = this.take();
    if (target.k !== 'word') this.fail(target);
    const word = (target as { word: SWord }).word;
    const op = tok.op;
    if (op === '<<' || op === '<<-') return { fd: tok.fd ?? 0, mode: 'heredoc', target: null, heredoc: tok.heredoc as Heredoc };
    if (op === '<<<') return { fd: tok.fd ?? 0, mode: 'herestring', target: word };
    if (op === '&>') return { fd: 1, mode: 'both', target: word };
    if (op === '&>>') return { fd: 1, mode: 'bothAppend', target: word };
    if (op === '>&' || op === '<&') {
      const text = plainOf(word);
      const fd = tok.fd ?? (op === '>&' ? 1 : 0);
      if (text === '-' ) throw new UnsupportedErr('redirect', tok.start);
      if (text !== null && /^[0-2]$/.test(text)) return { fd, mode: 'dup', target: null, to: Number(text) };
      if (op === '>&' && tok.fd === null) return { fd: 1, mode: 'both', target: word };
      throw new UnsupportedErr('redirect', tok.start);
    }
    const fd = tok.fd ?? (op === '<' ? 0 : 1);
    if (fd > 2) throw new UnsupportedErr('redirect', tok.start);
    return { fd, mode: op === '<' ? 'read' : op === '>>' ? 'append' : 'write', target: word };
  }

  private command(): Node {
    this.nest();
    const tok = this.peek();
    if (tok.k === 'op' && tok.op === '(') {
      if (this.src[tok.end] === '(') return this.arithCommand(tok.start);
      this.take();
      const body = this.subParser().body();
      const close = this.take();
      if (!this.isOp(close, ')')) this.fail(close);
      return { type: 'subshell', body, redirects: this.redirects() };
    }
    if (tok.k === 'word' && tok.plain !== null) {
      switch (tok.plain) {
        case 'if':
          return this.ifCommand();
        case 'for':
          return this.forCommand();
        case 'while':
        case 'until':
          return this.whileCommand();
        case 'case':
          return this.caseCommand();
        case '{': {
          this.take();
          const body = this.subParser().body();
          this.expectWord('}');
          return { type: 'group', body, redirects: this.redirects() };
        }
        case '[[':
          return this.condCommand();
        case 'function':
          return this.functionDef(true);
        case 'select':
          throw new UnsupportedErr('select', tok.start);
        case 'coproc':
          throw new UnsupportedErr('coproc', tok.start);
        default:
          if (TERMINATORS.has(tok.plain)) this.fail(tok);
          if (NAME.test(tok.plain) && this.isOp(this.peek(1), '(') && this.isOp(this.peek(2), ')')) return this.functionDef(false);
      }
    }
    return this.simple();
  }

  /** Les constructions imbriquées se lisent avec le même analyseur (même position). */
  private subParser(): this {
    this.nest();
    return this;
  }

  private simple(): Node {
    const start = this.peek();
    const assignments: Assignment[] = [];
    const words: SWord[] = [];
    const redirects: SRedirect[] = [];
    for (;;) {
      const tok = this.peek();
      if (tok.k === 'redir') {
        redirects.push(this.redirect());
        continue;
      }
      if (tok.k !== 'word') break;
      this.take();
      if (words.length === 0) {
        const assignment = this.assignment(tok);
        if (assignment !== null) {
          assignments.push(assignment);
          continue;
        }
      }
      if (tok.array !== undefined) throw new SyntaxErr("syntax error near unexpected token `('", tok.end);
      words.push(tok.word);
    }
    if (assignments.length === 0 && words.length === 0 && redirects.length === 0) this.fail(this.peek());
    return { type: 'simple', assignments, words, redirects, line: this.line(start.start) };
  }

  private assignment(tok: Extract<Tok, { k: 'word' }>): Assignment | null {
    const first = tok.word[0];
    if (first === undefined || first.quoted || first.variable !== undefined || first.param !== undefined || first.subst !== undefined || first.arith !== undefined) return null;
    const m = /^([A-Za-z_][A-Za-z0-9_]*)(\[([^\]]*)\])?(\+?)=/.exec(first.text);
    let index: SWord | undefined;
    let name: string;
    let append: boolean;
    let rest: Seg[];
    if (m !== null) {
      name = m[1] as string;
      append = m[4] === '+';
      if (m[2] !== undefined) index = parseText(m[3] as string, this.depth + 1);
      const after = first.text.slice(m[0].length);
      rest = [...(after === '' ? [] : [{ text: after, quoted: false }]), ...tok.word.slice(1)];
    } else {
      // a[$i]=x : l'indice contient un développement.
      const open = /^([A-Za-z_][A-Za-z0-9_]*)\[/.exec(first.text);
      if (open === null) return null;
      const raw = this.src.slice(tok.start, tok.end);
      const mm = /^([A-Za-z_][A-Za-z0-9_]*)\[([^\]]*)\](\+?)=/.exec(raw);
      if (mm === null) return null;
      name = mm[1] as string;
      append = mm[3] === '+';
      index = parseText(mm[2] as string, this.depth + 1);
      const valueLexer = new Parser(raw.slice(mm[0].length) || "''", 0, this.depth + 1).peek();
      rest = valueLexer.k === 'word' ? [...valueLexer.word] : [];
    }
    return { name, ...(index !== undefined ? { index } : {}), value: rest, append, ...(tok.array !== undefined ? { array: tok.array } : {}) };
  }

  private ifCommand(): Node {
    this.take();
    const clauses: Array<{ cond: Node; body: Node }> = [];
    const cond = this.body();
    this.expectWord('then');
    clauses.push({ cond, body: this.body() });
    let otherwise: Node | null = null;
    for (;;) {
      const tok = this.take();
      if (this.isWord(tok, 'elif')) {
        const c = this.body();
        this.expectWord('then');
        clauses.push({ cond: c, body: this.body() });
      } else if (this.isWord(tok, 'else')) {
        otherwise = this.body();
        this.expectWord('fi');
        break;
      } else if (this.isWord(tok, 'fi')) {
        break;
      } else this.fail(tok);
    }
    return { type: 'if', clauses, otherwise, redirects: this.redirects() };
  }

  private doGroup(): Node {
    this.skipNewlines();
    const tok = this.take();
    if (this.isWord(tok, '{')) {
      const body = this.body();
      this.expectWord('}');
      return body;
    }
    if (!this.isWord(tok, 'do')) this.fail(tok);
    const body = this.body();
    this.expectWord('done');
    return body;
  }

  private forCommand(): Node {
    const forTok = this.take();
    // for (( init; cond; step ))
    let at = forTok.end;
    while (this.src[at] === ' ' || this.src[at] === '\t') at++;
    if (this.src.startsWith('((', at) && this.buffer.length === 0) {
      const end = (this.lexer as Lexer).arithEnd(at + 2);
      if (end === null) throw new SyntaxErr('syntax error: `((\' without `))\'', at);
      const parts = splitTop(this.src.slice(at + 2, end), ';');
      if (parts.length !== 3) throw new SyntaxErr("syntax error: arithmetic expression required", at);
      this.lexer.pos = end + 2;
      const sep = this.peek();
      if (this.isOp(sep, ';')) this.take();
      const [init, cond, step] = parts.map((p) => parseText(p, this.depth + 1)) as [SWord, SWord, SWord];
      const body = this.doGroup();
      return { type: 'cfor', init, cond, step, body, redirects: this.redirects() };
    }
    const nameTok = this.take();
    if (nameTok.k !== 'word' || nameTok.plain === null || !NAME.test(nameTok.plain)) {
      if (nameTok.k === 'word') throw new SyntaxErr(`\`${this.src.slice(nameTok.start, nameTok.end)}': not a valid identifier`, nameTok.start);
      this.fail(nameTok);
    }
    const name = (nameTok as { plain: string }).plain;
    this.skipNewlines();
    let words: SWord[] | null = null;
    if (this.isWord(this.peek(), 'in')) {
      this.take();
      words = [];
      for (;;) {
        const tok = this.peek();
        if (tok.k !== 'word') break;
        this.take();
        words.push(tok.word);
      }
      const sep = this.peek();
      if (this.isOp(sep, ';') || this.isOp(sep, '\n')) this.take();
      else this.fail(sep);
    } else if (this.isOp(this.peek(), ';')) {
      this.take();
    }
    const body = this.doGroup();
    return { type: 'for', name, words, body, redirects: this.redirects() };
  }

  private whileCommand(): Node {
    const until = (this.take() as { plain: string }).plain === 'until';
    const cond = this.body();
    const tok = this.take();
    if (!this.isWord(tok, 'do')) this.fail(tok);
    const body = this.body();
    this.expectWord('done');
    return { type: 'while', until, cond, body, redirects: this.redirects() };
  }

  private caseCommand(): Node {
    this.take();
    const wordTok = this.take();
    if (wordTok.k !== 'word') this.fail(wordTok);
    this.skipNewlines();
    this.expectWord('in');
    const items: Array<{ patterns: SWord[]; body: Node | null }> = [];
    for (;;) {
      this.skipNewlines();
      let tok = this.take();
      if (this.isWord(tok, 'esac')) break;
      if (this.isOp(tok, '(')) tok = this.take();
      const patterns: SWord[] = [];
      for (;;) {
        if (tok.k !== 'word') this.fail(tok);
        patterns.push((tok as { word: SWord }).word);
        const sep = this.take();
        if (this.isOp(sep, ')')) break;
        if (!this.isOp(sep, '|')) this.fail(sep);
        tok = this.take();
      }
      const body = this.list();
      items.push({ patterns, body: body.type === 'list' && body.items.length === 0 ? null : body });
      const end = this.peek();
      if (this.isOp(end, ';;')) {
        this.take();
        continue;
      }
      if (this.isWord(end, 'esac')) {
        this.take();
        break;
      }
      this.fail(end);
    }
    return { type: 'case', word: (wordTok as { word: SWord }).word, items, redirects: this.redirects() };
  }

  private functionDef(keyword: boolean): Node {
    if (keyword) this.take();
    const nameTok = this.take();
    if (nameTok.k !== 'word' || nameTok.plain === null || !/^[A-Za-z_][A-Za-z0-9_.:-]*$/.test(nameTok.plain)) this.fail(nameTok);
    if (this.isOp(this.peek(), '(')) {
      this.take();
      const close = this.take();
      if (!this.isOp(close, ')')) this.fail(close);
    } else if (!keyword) this.fail(this.peek());
    this.skipNewlines();
    const next = this.peek();
    const compound = (next.k === 'word' && ['{', 'if', 'for', 'while', 'until', 'case', '[['].includes(next.plain ?? '')) || this.isOp(next, '(');
    if (!compound) this.fail(next);
    const body = this.command();
    return { type: 'func', name: (nameTok as { plain: string }).plain, body };
  }

  private arithCommand(start: number): Node {
    const end = this.lexer.arithEnd(start + 2);
    if (end === null || this.buffer.length !== 1) throw new SyntaxErr('syntax error: `((\' without `))\'', start);
    this.buffer = [];
    this.lexer.pos = end + 2;
    const expr = parseText(this.src.slice(start + 2, end), this.depth + 1);
    return { type: 'arith', expr, redirects: this.redirects(), line: this.line(start) };
  }

  // --- [[ … ]] -------------------------------------------------------------------------------

  private condCommand(): Node {
    const open = this.take();
    const expr = this.condOr();
    const close = this.take();
    if (!this.isWord(close, ']]')) {
      if (close.k === 'eof') this.fail(close);
      throw new SyntaxErr(`syntax error in conditional expression: unexpected token \`${close.k === 'word' ? (close.plain ?? '') : close.k === 'op' ? close.op : close.op}'`, close.start);
    }
    return { type: 'cond', expr, redirects: this.redirects(), line: this.line(open.start) };
  }

  private condOr(): CondExpr {
    let left = this.condAnd();
    while (this.isOp(this.peek(), '||')) {
      this.take();
      this.skipNewlines();
      left = { type: 'or', left, right: this.condAnd() };
    }
    return left;
  }

  private condAnd(): CondExpr {
    let left = this.condNot();
    while (this.isOp(this.peek(), '&&')) {
      this.take();
      this.skipNewlines();
      left = { type: 'and', left, right: this.condNot() };
    }
    return left;
  }

  private condNot(): CondExpr {
    this.skipNewlines();
    if (this.isWord(this.peek(), '!')) {
      this.take();
      return { type: 'not', expr: this.condNot() };
    }
    return this.condPrimary();
  }

  private condPrimary(): CondExpr {
    const tok = this.take();
    if (this.isOp(tok, '(')) {
      const inner = this.condOr();
      const close = this.take();
      if (!this.isOp(close, ')')) throw new SyntaxErr("syntax error in conditional expression: expected `)'", close.start);
      return inner;
    }
    if (tok.k !== 'word' || this.isWord(tok, ']]')) throw new SyntaxErr('syntax error in conditional expression', tok.start);
    if (tok.plain !== null && /^-[a-zA-Z]$/.test(tok.plain) && UNARY_TESTS.has(tok.plain)) {
      const next = this.peek();
      if (next.k === 'word' && !this.isWord(next, ']]')) {
        this.take();
        return { type: 'unary', op: tok.plain, arg: next.word };
      }
    }
    const op = this.peek();
    let opText: string | null = null;
    if (op.k === 'word' && op.plain !== null && BINARY_TESTS.has(op.plain)) opText = op.plain;
    else if (op.k === 'redir' && op.fd === null && (op.op === '<' || op.op === '>')) opText = op.op;
    if (opText === null) return { type: 'word', word: tok.word };
    this.take();
    if (opText === '=~') {
      if (this.buffer.length > 0) throw new SyntaxErr('syntax error in conditional expression', op.start);
      return { type: 'binary', op: opText, left: tok.word, right: this.lexer.regexWord() };
    }
    const right = this.take();
    if (right.k !== 'word') throw new SyntaxErr(`syntax error in conditional expression`, right.start);
    return { type: 'binary', op: opText === '=' ? '==' : opText, left: tok.word, right: right.word };
  }
}

export const UNARY_TESTS = new Set(['-a', '-b', '-c', '-d', '-e', '-f', '-g', '-h', '-k', '-p', '-r', '-s', '-t', '-u', '-w', '-x', '-G', '-L', '-N', '-O', '-S', '-z', '-n', '-v']);
export const BINARY_TESTS = new Set(['==', '=', '!=', '=~', '-eq', '-ne', '-lt', '-le', '-gt', '-ge', '-nt', '-ot', '-ef']);

function splitTop(text: string, sep: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const c of text) {
    if (c === '(') depth++;
    if (c === ')') depth--;
    if (c === sep && depth === 0) {
      parts.push(current);
      current = '';
    } else current += c;
  }
  parts.push(current);
  return parts;
}

function lineOf(src: string, pos: number): number {
  let line = 1;
  for (let i = 0; i < pos && i < src.length; i++) if (src[i] === '\n') line++;
  return line;
}

/** Analyse un script complet (ou une ligne du terminal en mode script). */
export function parseScript(src: string): ScriptParseResult {
  if (src.length > MAX_SCRIPT) return { ok: false, kind: 'syntax', detail: 'script too long', line: 1 };
  try {
    const parser = new Parser(src, 0, 0);
    const program = parser.list();
    const end = parser.take();
    if (end.k !== 'eof') parser.fail(end);
    return { ok: true, program };
  } catch (error) {
    if (error instanceof UnsupportedErr) return { ok: false, kind: 'unsupported', detail: error.detail, line: lineOf(src, error.pos) };
    if (error instanceof SyntaxErr) return { ok: false, kind: 'syntax', detail: error.message, line: lineOf(src, error.pos) };
    if (error instanceof RangeError) return { ok: false, kind: 'syntax', detail: 'expression nested too deeply', line: 1 };
    throw error;
  }
}
