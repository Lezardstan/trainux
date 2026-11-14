// Expressions régulières du simulateur (grep, sed, find -regex).
//
// Moteur écrit pour le site, au lieu de passer le motif du joueur à RegExp : un motif
// comme (a+)+$ peut bloquer le moteur de JavaScript pendant des minutes. Ici, chaque
// pas de recherche est compté ; au-delà du budget, la recherche s'arrête avec une erreur.
//
// Deux syntaxes, comme sous Linux :
//  - de base (grep, sed) : \( \) \{ \} \| \+ \? sont spéciaux, ( ) { } | + ? sont du texte ;
//  - étendue (grep -E, sed -E) : l'inverse.

export class RegexError extends Error {}
/** Le motif demande trop de travail : la recherche est abandonnée. */
export class RegexBudgetError extends Error {
  constructor() {
    super('regex budget exceeded');
  }
}

/** Compteur de pas, partagé par toutes les recherches d'une même commande. */
export class RegexBudget {
  constructor(public steps: number) {}
}

export const MAX_PATTERN = 500;
const MAX_REPEAT = 1000;
const MAX_GROUPS = 9;
/** Nombre maximal de répétitions d'un groupe (chaque répétition consomme de la pile). */
const MAX_DEPTH = 500;

type Node =
  | { t: 'char'; c: string }
  | { t: 'any' }
  | { t: 'set'; negate: boolean; ranges: Array<[string, string]>; classes: Array<(c: string) => boolean> }
  | { t: 'bol' }
  | { t: 'eol' }
  | { t: 'word'; kind: 'b' | 'B' | '<' | '>' }
  | { t: 'group'; index: number; alts: Node[][] }
  | { t: 'rep'; node: Node; min: number; max: number }
  | { t: 'ref'; index: number };

const isWord = (c: string | undefined): boolean => c !== undefined && /[A-Za-z0-9_]/.test(c);
const CLASSES: Readonly<Record<string, (c: string) => boolean>> = {
  alpha: (c) => /[A-Za-z]/.test(c),
  digit: (c) => /[0-9]/.test(c),
  alnum: (c) => /[A-Za-z0-9]/.test(c),
  upper: (c) => /[A-Z]/.test(c),
  lower: (c) => /[a-z]/.test(c),
  space: (c) => /[ \t\n\r\f\v]/.test(c),
  blank: (c) => c === ' ' || c === '\t',
  punct: (c) => /[!-/:-@[-`{-~]/.test(c),
  xdigit: (c) => /[0-9A-Fa-f]/.test(c),
};

export interface RegexOptions {
  readonly extended?: boolean;
  readonly ignoreCase?: boolean;
}

export interface RegexMatch {
  readonly index: number;
  readonly end: number;
  /** groups[0] = tout le texte trouvé ; groups[n] = groupe n, ou undefined. */
  readonly groups: Array<string | undefined>;
}

class Parser {
  private pos = 0;
  groups = 0;
  constructor(
    private readonly src: string,
    private readonly extended: boolean,
  ) {}

  parse(): Node[][] {
    const alts = this.alternatives(0);
    if (this.pos < this.src.length) throw new RegexError('Unmatched ) or \\)');
    return alts;
  }

  /** Reconnaît un opérateur à la position courante, selon la syntaxe. */
  private operator(): '(' | ')' | '|' | '+' | '?' | '{' | null {
    const c = this.src[this.pos];
    const next = this.src[this.pos + 1];
    if (this.extended) return c !== undefined && '()|+?{'.includes(c) ? (c as '(') : null;
    return c === '\\' && next !== undefined && '()|+?{'.includes(next) ? (next as '(') : null;
  }
  private skipOperator(): void {
    this.pos += this.extended ? 1 : 2;
  }

  private alternatives(depth: number): Node[][] {
    const alts: Node[][] = [this.sequence(depth)];
    while (this.operator() === '|') {
      this.skipOperator();
      alts.push(this.sequence(depth));
    }
    return alts;
  }

  private sequence(depth: number): Node[] {
    const nodes: Node[] = [];
    while (this.pos < this.src.length) {
      const op = this.operator();
      if (op === '|') break;
      if (op === ')') {
        if (depth === 0) throw new RegexError('Unmatched ) or \\)');
        break;
      }
      const atStart = nodes.length === 0;
      let node = this.atom(depth, atStart);
      // Répétitions : *, +, ?, {n,m}. Plusieurs de suite sont acceptées (a*?).
      for (;;) {
        const c = this.src[this.pos];
        const q = this.operator();
        let min: number;
        let max: number;
        if (c === '*') {
          this.pos++;
          [min, max] = [0, Infinity];
        } else if (q === '+') {
          this.skipOperator();
          [min, max] = [1, Infinity];
        } else if (q === '?') {
          this.skipOperator();
          [min, max] = [0, 1];
        } else if (q === '{') {
          const interval = this.interval();
          if (interval === null) break;
          [min, max] = interval;
        } else {
          break;
        }
        if (node.t === 'bol' || node.t === 'eol' || node.t === 'word') throw new RegexError('Invalid preceding regular expression');
        node = { t: 'rep', node, min, max };
      }
      nodes.push(node);
    }
    return nodes;
  }

  /** {n}, {n,} ou {n,m}. En syntaxe étendue, une accolade qui n'en est pas une reste du texte. */
  private interval(): [number, number] | null {
    const close = this.extended ? '}' : '\\}';
    const start = this.pos + (this.extended ? 1 : 2);
    const end = this.src.indexOf(close, start);
    const body = end === -1 ? '' : this.src.slice(start, end);
    const m = /^(\d{1,4})(,(\d{0,4}))?$/.exec(body);
    if (m === null) {
      if (this.extended) return null;
      throw new RegexError('Invalid content of \\{\\}');
    }
    const min = Number(m[1]);
    const max = m[2] === undefined ? min : m[3] === '' || m[3] === undefined ? Infinity : Number(m[3]);
    if (min > MAX_REPEAT || (max !== Infinity && (max > MAX_REPEAT || max < min))) throw new RegexError('Invalid content of \\{\\}');
    this.pos = end + close.length;
    return [min, max];
  }

  private atom(depth: number, atStart: boolean): Node {
    const op = this.operator();
    if (op === '(') {
      this.skipOperator();
      if (depth > 20) throw new RegexError('Regular expression too big');
      const index = ++this.groups;
      if (index > MAX_GROUPS) throw new RegexError('Regular expression too big');
      const alts = this.alternatives(depth + 1);
      if (this.operator() !== ')') throw new RegexError('Unmatched ( or \\(');
      this.skipOperator();
      return { t: 'group', index, alts };
    }
    if (op === '{' && this.extended) {
      // « { » sans intervalle valide : simple caractère.
      this.pos++;
      return { t: 'char', c: '{' };
    }
    if (op === '+' || op === '?' || op === '{') {
      if (this.extended) {
        this.pos++;
        return { t: 'char', c: op };
      }
      throw new RegexError('Invalid preceding regular expression');
    }
    const c = this.src[this.pos++] as string;
    if (c === '.') return { t: 'any' };
    if (c === '[') return this.bracket();
    if (c === '*') return { t: 'char', c: '*' }; // en début de motif, « * » est du texte
    if (c === '^' && (this.extended || atStart)) return { t: 'bol' };
    if (c === '$') {
      const rest = this.operator();
      if (this.extended || this.pos === this.src.length || rest === ')' || rest === '|') return { t: 'eol' };
      return { t: 'char', c: '$' };
    }
    if (c === '\\') {
      const e = this.src[this.pos++];
      if (e === undefined) throw new RegexError('Trailing backslash');
      if (e >= '1' && e <= '9') {
        if (Number(e) > this.groups) throw new RegexError('Invalid back reference');
        return { t: 'ref', index: Number(e) };
      }
      if (e === 'b' || e === 'B' || e === '<' || e === '>') return { t: 'word', kind: e };
      if (e === 'w' || e === 'W') return { t: 'set', negate: e === 'W', ranges: [], classes: [(x) => isWord(x)] };
      if (e === 's' || e === 'S') return { t: 'set', negate: e === 'S', ranges: [], classes: [CLASSES['space'] as (c: string) => boolean] };
      if (e === 'n') return { t: 'char', c: '\n' };
      if (e === 't') return { t: 'char', c: '\t' };
      return { t: 'char', c: e };
    }
    return { t: 'char', c };
  }

  /** Ensemble entre crochets : [abc], [^a-z], [[:digit:]]. */
  private bracket(): Node {
    let negate = false;
    if (this.src[this.pos] === '^') {
      negate = true;
      this.pos++;
    }
    const ranges: Array<[string, string]> = [];
    const classes: Array<(c: string) => boolean> = [];
    let first = true;
    for (;;) {
      const c = this.src[this.pos];
      if (c === undefined) throw new RegexError('Unmatched [, [^, [:, [., or [=');
      if (c === ']' && !first) {
        this.pos++;
        break;
      }
      first = false;
      if (c === '[' && this.src[this.pos + 1] === ':') {
        const end = this.src.indexOf(':]', this.pos + 2);
        const fn = end === -1 ? undefined : CLASSES[this.src.slice(this.pos + 2, end)];
        if (fn === undefined || !Object.hasOwn(CLASSES, this.src.slice(this.pos + 2, end))) throw new RegexError('Invalid character class name');
        classes.push(fn);
        this.pos = end + 2;
        continue;
      }
      this.pos++;
      const hi = this.src[this.pos + 1];
      if (this.src[this.pos] === '-' && hi !== undefined && hi !== ']') {
        if (hi < c) throw new RegexError('Invalid range end');
        ranges.push([c, hi]);
        this.pos += 2;
      } else {
        ranges.push([c, c]);
      }
    }
    return { t: 'set', negate, ranges, classes };
  }
}

export class Regex {
  private text = '';
  private caps: Array<[number, number] | undefined> = [];

  private constructor(
    private readonly root: Node[][],
    private readonly groupCount: number,
    private readonly ignoreCase: boolean,
    private readonly budget: RegexBudget,
  ) {}

  /** Prépare un motif. Lève RegexError si le motif est invalide. */
  static compile(source: string, options: RegexOptions, budget: RegexBudget): Regex {
    if (source.length > MAX_PATTERN) throw new RegexError('Regular expression too big');
    const parser = new Parser(source, options.extended === true);
    const root = parser.parse();
    return new Regex(root, parser.groups, options.ignoreCase === true, budget);
  }

  test(text: string): boolean {
    return this.exec(text) !== null;
  }

  /** Première correspondance à partir de la position donnée, ou null. */
  exec(text: string, from = 0): RegexMatch | null {
    this.text = text;
    try {
      for (let start = from; start <= text.length; start++) {
        this.caps = [];
        let end = -1;
        const found = this.alts(this.root, start, (p) => {
          end = p;
          return true;
        });
        if (found) {
          const groups: Array<string | undefined> = [text.slice(start, end)];
          for (let g = 1; g <= this.groupCount; g++) {
            const cap = this.caps[g];
            groups.push(cap === undefined ? undefined : text.slice(cap[0], cap[1]));
          }
          return { index: start, end, groups };
        }
      }
    } catch (error) {
      // Une récursion trop profonde est traitée comme un dépassement de budget.
      if (error instanceof RangeError) throw new RegexBudgetError();
      throw error;
    }
    return null;
  }

  private step(): void {
    if (--this.budget.steps < 0) throw new RegexBudgetError();
  }

  private same(a: string, b: string): boolean {
    return a === b || (this.ignoreCase && a.toLowerCase() === b.toLowerCase());
  }

  /** Vrai si le nœud (d'un seul caractère) accepte le caractère à cette position. */
  private single(node: Node, pos: number): boolean {
    const c = this.text[pos];
    if (c === undefined) return false;
    if (node.t === 'any') return c !== '\n';
    if (node.t === 'char') return this.same(node.c, c);
    if (node.t === 'set') {
      const variants = this.ignoreCase ? [c, c.toLowerCase(), c.toUpperCase()] : [c];
      const inside = variants.some((v) => node.ranges.some(([lo, hi]) => lo <= v && v <= hi) || node.classes.some((fn) => fn(v)));
      return inside !== node.negate;
    }
    return false;
  }

  private alts(alts: Node[][], pos: number, k: (pos: number) => boolean): boolean {
    for (const seq of alts) if (this.seq(seq, 0, pos, k)) return true;
    return false;
  }

  private seq(nodes: Node[], i: number, pos: number, k: (pos: number) => boolean): boolean {
    this.step();
    const node = nodes[i];
    if (node === undefined) return k(pos);
    const next = (p: number): boolean => this.seq(nodes, i + 1, p, k);
    switch (node.t) {
      case 'char':
      case 'any':
      case 'set':
        return this.single(node, pos) && next(pos + 1);
      case 'bol':
        return pos === 0 && next(pos);
      case 'eol':
        return pos === this.text.length && next(pos);
      case 'word': {
        const before = isWord(this.text[pos - 1]);
        const after = isWord(this.text[pos]);
        const ok =
          node.kind === 'b' ? before !== after : node.kind === 'B' ? before === after : node.kind === '<' ? !before && after : before && !after;
        return ok && next(pos);
      }
      case 'ref': {
        const cap = this.caps[node.index];
        if (cap === undefined) return false;
        const wanted = this.text.slice(cap[0], cap[1]);
        const got = this.text.slice(pos, pos + wanted.length);
        return got.length === wanted.length && this.same(wanted, got) && next(pos + wanted.length);
      }
      case 'group': {
        const saved = this.caps[node.index];
        const found = this.alts(node.alts, pos, (p) => {
          const previous = this.caps[node.index];
          this.caps[node.index] = [pos, p];
          if (next(p)) return true;
          this.caps[node.index] = previous;
          return false;
        });
        if (!found) this.caps[node.index] = saved;
        return found;
      }
      case 'rep': {
        const inner = node.node;
        if (inner.t === 'char' || inner.t === 'any' || inner.t === 'set') {
          // Cas courant (a*, .*, [0-9]+) : on compte d'abord, puis on recule, sans récursion.
          let count = 0;
          while (count < node.max && this.single(inner, pos + count)) {
            count++;
            this.step();
          }
          for (; count >= node.min; count--) if (next(pos + count)) return true;
          return false;
        }
        const attempt = (count: number, p: number): boolean => {
          this.step();
          // Chaque tour s'empile : au-delà d'une profondeur sûre, on arrête proprement.
          if (count > MAX_DEPTH) throw new RegexBudgetError();
          if (count < node.max) {
            // Une répétition qui n'avance pas est refusée : sinon boucle sans fin.
            if (this.seq([inner], 0, p, (p2) => p2 !== p && attempt(count + 1, p2))) return true;
          }
          return count >= node.min && next(p);
        };
        return attempt(0, pos);
      }
    }
  }
}
