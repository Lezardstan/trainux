// Calcul entier de bash : $(( ... )), (( ... )), let, for (( ; ; )).
//
// Entiers signés sur 64 bits (BigInt ramené à 64 bits), comme bash. Les variables sont lues
// et écrites par des fonctions fournies par le shell : ce module ne connaît pas son état.

export class ArithError extends Error {}

export interface ArithScope {
  get(name: string): string;
  set(name: string, value: string): void;
}

type Tok =
  | { readonly t: 'num'; readonly v: bigint }
  | { readonly t: 'name'; readonly v: string }
  | { readonly t: 'op'; readonly v: string };

const OPS = [
  '<<=', '>>=', '**', '++', '--', '<<', '>>', '<=', '>=', '==', '!=', '&&', '||', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=',
  '+', '-', '*', '/', '%', '<', '>', '=', '!', '~', '&', '|', '^', '?', ':', '(', ')', ',',
];

const wrap = (v: bigint): bigint => BigInt.asIntN(64, v);

function parseNumber(text: string): bigint {
  let m: RegExpExecArray | null;
  if (/^0[xX][0-9a-fA-F]+$/.test(text)) return wrap(BigInt(text));
  if (/^0[0-9]+$/.test(text)) {
    if (/[89]/.test(text)) throw new ArithError(`value too great for base (error token is "${text}")`);
    return wrap(BigInt(`0o${text.slice(1)}`));
  }
  if (/^\d+$/.test(text)) return wrap(BigInt(text));
  if ((m = /^(\d+)#([0-9a-zA-Z@_]+)$/.exec(text))) {
    const base = Number(m[1]);
    if (base < 2 || base > 64) throw new ArithError(`invalid arithmetic base (error token is "${text}")`);
    const digits = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ@_';
    let value = 0n;
    for (const c of m[2] as string) {
      const d = base <= 36 ? digits.indexOf(c.toLowerCase()) : digits.indexOf(c);
      if (d < 0 || d >= base) throw new ArithError(`value too great for base (error token is "${text}")`);
      value = value * BigInt(base) + BigInt(d);
    }
    return wrap(value);
  }
  throw new ArithError(`value too great for base (error token is "${text}")`);
}

function tokenize(src: string): Tok[] {
  const tokens: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i] as string;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (/[0-9]/.test(c)) {
      let j = i;
      while (j < src.length && /[0-9a-zA-Z#@_]/.test(src[j] as string)) j++;
      tokens.push({ t: 'num', v: parseNumber(src.slice(i, j)) });
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i;
      while (j < src.length && /[A-Za-z0-9_]/.test(src[j] as string)) j++;
      tokens.push({ t: 'name', v: src.slice(i, j) });
      i = j;
      continue;
    }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (op === undefined) throw new ArithError(`syntax error: operand expected (error token is "${src.slice(i)}")`);
    tokens.push({ t: 'op', v: op });
    i += op.length;
  }
  return tokens;
}

const BINARY: ReadonlyArray<readonly string[]> = [
  ['||'], ['&&'], ['|'], ['^'], ['&'], ['==', '!='], ['<', '<=', '>', '>='], ['<<', '>>'], ['+', '-'], ['*', '/', '%'],
];

/** Évalue une expression. Une expression vide vaut 0. */
export function evaluate(src: string, scope: ArithScope, depth = 0): bigint {
  if (depth > 32) throw new ArithError('expression recursion level exceeded');
  const tokens = tokenize(src);
  if (tokens.length === 0) return 0n;
  let pos = 0;
  // skip > 0 : branche non évaluée (a && b, a ? b : c) ; les affectations n'ont pas lieu.
  let skip = 0;
  const peek = (): Tok | undefined => tokens[pos];
  const isOp = (v: string): boolean => {
    const t = tokens[pos];
    return t !== undefined && t.t === 'op' && t.v === v;
  };
  const expect = (v: string): void => {
    if (!isOp(v)) throw new ArithError(`syntax error in expression (error token is "${describe(peek())}")`);
    pos++;
  };

  const readVar = (name: string): bigint => {
    const raw = scope.get(name).trim();
    if (raw === '') return 0n;
    if (/^-?\d+$/.test(raw)) return wrap(BigInt(raw));
    return evaluate(raw, scope, depth + 1);
  };
  const assign = (name: string, value: bigint): bigint => {
    if (skip === 0) scope.set(name, String(value));
    return value;
  };

  const comma = (): bigint => {
    let v = assignment();
    while (isOp(',')) {
      pos++;
      v = assignment();
    }
    return v;
  };

  const assignment = (): bigint => {
    const t = peek();
    const next = tokens[pos + 1];
    if (t?.t === 'name' && next?.t === 'op' && ['=', '+=', '-=', '*=', '/=', '%=', '<<=', '>>=', '&=', '|=', '^='].includes(next.v)) {
      pos += 2;
      const right = assignment();
      if (next.v === '=') return assign(t.v, right);
      const left = skip > 0 ? 0n : readVar(t.v);
      return assign(t.v, binary(next.v.slice(0, -1), left, right));
    }
    return ternary();
  };

  const ternary = (): bigint => {
    const cond = level(0);
    if (!isOp('?')) return cond;
    pos++;
    if (cond === 0n) skip++;
    const a = assignment();
    if (cond === 0n) skip--;
    expect(':');
    if (cond !== 0n) skip++;
    const b = assignment();
    if (cond !== 0n) skip--;
    return cond !== 0n ? a : b;
  };

  const level = (n: number): bigint => {
    if (n >= BINARY.length) return power();
    const ops = BINARY[n] as readonly string[];
    let left = level(n + 1);
    for (;;) {
      const t = peek();
      if (t?.t !== 'op' || !ops.includes(t.v)) return left;
      pos++;
      if (t.v === '&&' || t.v === '||') {
        const short = t.v === '&&' ? left === 0n : left !== 0n;
        if (short) skip++;
        const right = level(n + 1);
        if (short) skip--;
        left = short ? (t.v === '||' ? 1n : 0n) : right !== 0n ? 1n : 0n;
      } else {
        left = binary(t.v, left, level(n + 1));
      }
    }
  };

  const power = (): bigint => {
    const base = unary();
    if (!isOp('**')) return base;
    pos++;
    const exp = power();
    if (exp < 0n) throw new ArithError('exponent less than 0');
    if (exp > 1000n && base !== 0n && base !== 1n && base !== -1n) return skip > 0 ? 0n : wrap(base ** 64n);
    return wrap(base ** exp);
  };

  const unary = (): bigint => {
    const t = peek();
    if (t?.t === 'op') {
      if (t.v === '++' || t.v === '--') {
        pos++;
        const name = peek();
        if (name?.t !== 'name') throw new ArithError('syntax error: operand expected');
        pos++;
        return assign(name.v, wrap(readVar(name.v) + (t.v === '++' ? 1n : -1n)));
      }
      if (['-', '+', '!', '~'].includes(t.v)) {
        pos++;
        const v = unary();
        return t.v === '-' ? wrap(-v) : t.v === '+' ? v : t.v === '!' ? (v === 0n ? 1n : 0n) : wrap(~v);
      }
    }
    return postfix();
  };

  const postfix = (): bigint => {
    const t = peek();
    if (t === undefined) throw new ArithError('syntax error: operand expected (error token is "")');
    pos++;
    if (t.t === 'num') return t.v;
    if (t.t === 'name') {
      const value = skip > 0 ? 0n : readVar(t.v);
      if (isOp('++') || isOp('--')) {
        const op = (tokens[pos] as { v: string }).v;
        pos++;
        assign(t.v, wrap(value + (op === '++' ? 1n : -1n)));
      }
      return value;
    }
    if (t.v === '(') {
      const v = comma();
      expect(')');
      return v;
    }
    throw new ArithError(`syntax error: operand expected (error token is "${t.v}")`);
  };

  const binary = (op: string, a: bigint, b: bigint): bigint => {
    switch (op) {
      case '+': return wrap(a + b);
      case '-': return wrap(a - b);
      case '*': return wrap(a * b);
      case '/':
      case '%':
        if (b === 0n) {
          if (skip > 0) return 0n;
          throw new ArithError('division by 0 (error token is "0")');
        }
        return wrap(op === '/' ? a / b : a % b);
      case '<<': return wrap(a << (b & 63n));
      case '>>': return wrap(a >> (b & 63n));
      case '<': return a < b ? 1n : 0n;
      case '<=': return a <= b ? 1n : 0n;
      case '>': return a > b ? 1n : 0n;
      case '>=': return a >= b ? 1n : 0n;
      case '==': return a === b ? 1n : 0n;
      case '!=': return a !== b ? 1n : 0n;
      case '&': return wrap(a & b);
      case '|': return wrap(a | b);
      case '^': return wrap(a ^ b);
      default: throw new ArithError(`syntax error: invalid operator ${op}`);
    }
  };

  const value = comma();
  if (pos < tokens.length) throw new ArithError(`syntax error in expression (error token is "${describe(peek())}")`);
  return value;
}

function describe(t: Tok | undefined): string {
  if (t === undefined) return '';
  return t.t === 'num' ? String(t.v) : t.v;
}
