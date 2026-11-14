// Analyse d'une ligne de commande.
//
// Géré : mots, guillemets simples et doubles, antislash, variables ($NOM, ${NOM}, $?),
// pipes (|), redirections (<, >, >>, 2>, 2>>, 2>&1), enchaînements (;, &&, ||), commentaires (#).
// Tout le reste (boucles, sous-shells, substitution de commande…) est reconnu et signalé
// comme « non géré par le simulateur », plutôt que de produire une erreur trompeuse.
//
// L'analyse ne fait que découper du texte : rien n'est exécuté ici.

/** Morceau d'un mot. quoted : protégé par des guillemets (ni découpage, ni joker). */
export interface Segment {
  readonly text: string;
  readonly quoted: boolean;
  /** Nom de variable à remplacer par sa valeur ; text est alors vide. */
  readonly variable?: string;
}

export type Word = readonly Segment[];

export interface Redirect {
  /** 0 = entrée, 1 = sortie, 2 = erreurs. */
  readonly fd: 0 | 1 | 2;
  readonly mode: 'read' | 'write' | 'append' | 'merge';
  /** Fichier visé ; null pour « 2>&1 ». */
  readonly target: Word | null;
}

export interface SimpleCommand {
  readonly assignments: ReadonlyArray<{ name: string; value: Word }>;
  readonly words: readonly Word[];
  readonly redirects: readonly Redirect[];
}

export interface ListItem {
  readonly pipeline: readonly SimpleCommand[];
  /** Lien avec la commande suivante. */
  readonly next: ';' | '&&' | '||' | null;
}

export type ParseResult =
  | { readonly ok: true; readonly items: readonly ListItem[] }
  /** Erreur de syntaxe, comme bash la signalerait. */
  | { readonly ok: false; readonly kind: 'syntax'; readonly detail: string }
  /** Construction valide en bash mais non gérée ici. detail est une clé de message. */
  | { readonly ok: false; readonly kind: 'unsupported'; readonly detail: UnsupportedSyntax };

export type UnsupportedSyntax =
  | 'substitution' // $(...) ou `...`
  | 'arithmetic' // $((...))
  | 'subshell' // ( ... )
  | 'heredoc' // <<
  | 'background' // &
  | 'braces' // {a,b} ou { ...; }
  | 'control' // for, while, if, case, function…
  | 'parameter' // ${x:-y}, ${#x}…
  | 'redirect'; // &>, >&, <>

class Unsupported extends Error {
  constructor(readonly detail: UnsupportedSyntax) {
    super(detail);
  }
}
class Syntax extends Error {}

type Token =
  | { readonly type: 'word'; readonly word: Word }
  | { readonly type: 'op'; readonly op: '|' | ';' | '&&' | '||' }
  | { readonly type: 'redirect'; readonly fd: 0 | 1 | 2; readonly mode: Redirect['mode'] };

const NAME_START = /[A-Za-z_]/;
const NAME_CHAR = /[A-Za-z0-9_]/;
const RESERVED = new Set([
  'for', 'while', 'until', 'if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'case', 'esac',
  'function', 'select', 'time', 'coproc', '[[', '((', '!',
]);

export const MAX_LINE = 4096;

function tokenize(line: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const n = line.length;

  /** Lit « $… » à la position i. Avance i. */
  const readVariable = (quoted: boolean): Segment => {
    const next = line[i + 1];
    if (next === '(') throw new Unsupported(line[i + 2] === '(' ? 'arithmetic' : 'substitution');
    if (next === '{') {
      const end = line.indexOf('}', i + 2);
      if (end === -1) throw new Syntax('unexpected EOF while looking for matching `}\'');
      const name = line.slice(i + 2, end);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && name !== '?') throw new Unsupported('parameter');
      i = end + 1;
      return { text: '', quoted, variable: name };
    }
    if (next === '?') {
      i += 2;
      return { text: '', quoted, variable: '?' };
    }
    if (next !== undefined && NAME_START.test(next)) {
      let end = i + 1;
      while (end < n && NAME_CHAR.test(line[end] as string)) end++;
      const name = line.slice(i + 1, end);
      i = end;
      return { text: '', quoted, variable: name };
    }
    // « $ » seul, ou suivi d'un caractère sans sens particulier : caractère ordinaire.
    i += 1;
    return { text: '$', quoted };
  };

  const readWord = (): Word => {
    const segments: Segment[] = [];
    let plain = '';
    const flush = (): void => {
      if (plain !== '') segments.push({ text: plain, quoted: false });
      plain = '';
    };
    while (i < n) {
      const c = line[i] as string;
      if (/[\s|;&<>()]/.test(c)) break;
      if (c === "'") {
        const end = line.indexOf("'", i + 1);
        if (end === -1) throw new Syntax("unexpected EOF while looking for matching `''");
        flush();
        segments.push({ text: line.slice(i + 1, end), quoted: true });
        i = end + 1;
      } else if (c === '"') {
        flush();
        i += 1;
        let text = '';
        let closed = false;
        while (i < n) {
          const d = line[i] as string;
          if (d === '"') {
            closed = true;
            i += 1;
            break;
          }
          if (d === '\\' && i + 1 < n && '"\\$`'.includes(line[i + 1] as string)) {
            text += line[i + 1];
            i += 2;
          } else if (d === '`') {
            throw new Unsupported('substitution');
          } else if (d === '$') {
            if (text !== '') segments.push({ text, quoted: true });
            text = '';
            segments.push(readVariable(true));
          } else {
            text += d;
            i += 1;
          }
        }
        if (!closed) throw new Syntax('unexpected EOF while looking for matching `"\'');
        // Des guillemets vides comptent comme un mot vide.
        segments.push({ text, quoted: true });
      } else if (c === '\\') {
        flush();
        if (i + 1 < n) segments.push({ text: line[i + 1] as string, quoted: true });
        i += 2;
      } else if (c === '`') {
        throw new Unsupported('substitution');
      } else if (c === '$') {
        flush();
        segments.push(readVariable(false));
      } else {
        plain += c;
        i += 1;
      }
    }
    flush();
    return segments;
  };

  while (i < n) {
    const c = line[i] as string;
    if (c === ' ' || c === '\t' || c === '\r') {
      i += 1;
    } else if (c === '\n') {
      tokens.push({ type: 'op', op: ';' });
      i += 1;
    } else if (c === '#') {
      // Commentaire jusqu'à la fin de la ligne.
      while (i < n && line[i] !== '\n') i += 1;
    } else if (c === '|') {
      if (line[i + 1] === '|') {
        tokens.push({ type: 'op', op: '||' });
        i += 2;
      } else if (line[i + 1] === '&') {
        throw new Unsupported('redirect');
      } else {
        tokens.push({ type: 'op', op: '|' });
        i += 1;
      }
    } else if (c === '&') {
      if (line[i + 1] === '&') {
        tokens.push({ type: 'op', op: '&&' });
        i += 2;
      } else if (line[i + 1] === '>') {
        throw new Unsupported('redirect');
      } else {
        throw new Unsupported('background');
      }
    } else if (c === ';') {
      if (line[i + 1] === ';') throw new Syntax('syntax error near unexpected token `;;\'');
      tokens.push({ type: 'op', op: ';' });
      i += 1;
    } else if (c === '(' || c === ')') {
      throw new Unsupported('subshell');
    } else if (c === '<') {
      if (line[i + 1] === '<') throw new Unsupported('heredoc');
      if (line[i + 1] === '>' || line[i + 1] === '(' || line[i + 1] === '&') throw new Unsupported('redirect');
      tokens.push({ type: 'redirect', fd: 0, mode: 'read' });
      i += 1;
    } else if (c === '>' || ((c === '1' || c === '2') && line[i + 1] === '>' && wordBoundary(line, i))) {
      const fd = c === '2' ? 2 : 1;
      if (c !== '>') i += 1;
      i += 1; // le « > »
      if (line[i] === '>') {
        tokens.push({ type: 'redirect', fd, mode: 'append' });
        i += 1;
      } else if (line[i] === '&') {
        // Seul « 2>&1 » est géré.
        if (fd === 2 && line[i + 1] === '1' && (i + 2 >= n || /[\s|;&]/.test(line[i + 2] as string))) {
          tokens.push({ type: 'redirect', fd: 2, mode: 'merge' });
          i += 2;
        } else {
          throw new Unsupported('redirect');
        }
      } else if (line[i] === '(' || line[i] === '|') {
        throw new Unsupported('redirect');
      } else {
        tokens.push({ type: 'redirect', fd, mode: 'write' });
      }
    } else {
      const word = readWord();
      if (word.length > 0) tokens.push({ type: 'word', word });
    }
  }
  return tokens;
}

/** Vrai si le chiffre en position i commence un mot (« 2> » et non « a2> »). */
function wordBoundary(line: string, i: number): boolean {
  return i === 0 || /[\s|;&]/.test(line[i - 1] as string);
}

/** Texte non protégé d'un mot (sert à repérer mots réservés, affectations, accolades). */
function plainText(word: Word): string | null {
  return word.every((segment) => !segment.quoted && segment.variable === undefined)
    ? word.map((segment) => segment.text).join('')
    : null;
}

function checkBraces(word: Word): void {
  for (const segment of word) {
    if (segment.quoted || segment.variable !== undefined) continue;
    // « {} » seul est permis (find -exec) ; « {a,b} » et « {1..3} » sont des expansions.
    if (/\{[^{}]*(,|\.\.)[^{}]*\}/.test(segment.text)) throw new Unsupported('braces');
  }
  const text = plainText(word);
  if (text === '{' || text === '}') throw new Unsupported('braces');
}

export function parse(line: string): ParseResult {
  if (line.length > MAX_LINE) return { ok: false, kind: 'syntax', detail: 'line too long' };
  try {
    const tokens = tokenize(line);
    const items: ListItem[] = [];
    let pipeline: SimpleCommand[] = [];
    let assignments: Array<{ name: string; value: Word }> = [];
    let words: Word[] = [];
    let redirects: Redirect[] = [];

    const unexpected = (token: string): never => {
      throw new Syntax(`syntax error near unexpected token \`${token}'`);
    };
    const endCommand = (after: string): void => {
      if (assignments.length === 0 && words.length === 0 && redirects.length === 0) unexpected(after);
      pipeline.push({ assignments, words, redirects });
      assignments = [];
      words = [];
      redirects = [];
    };

    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index] as Token;
      if (token.type === 'word') {
        checkBraces(token.word);
        const text = plainText(token.word);
        if (words.length === 0) {
          if (text !== null && RESERVED.has(text)) throw new Unsupported('control');
          // NOM=valeur avant la commande : affectation de variable.
          const first = token.word[0];
          const match =
            first !== undefined && !first.quoted && first.variable === undefined
              ? /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(first.text)
              : null;
          if (match) {
            const rest = first === undefined ? '' : first.text.slice(match[0].length);
            const value: Segment[] = [...(rest === '' ? [] : [{ text: rest, quoted: false }]), ...token.word.slice(1)];
            assignments.push({ name: match[1] as string, value });
            continue;
          }
        }
        words.push(token.word);
      } else if (token.type === 'redirect') {
        if (token.mode === 'merge') {
          redirects.push({ fd: 2, mode: 'merge', target: null });
          continue;
        }
        const target = tokens[index + 1];
        if (target === undefined || target.type !== 'word') unexpected(target === undefined ? 'newline' : describe(target));
        redirects.push({ fd: token.fd, mode: token.mode, target: (target as { word: Word }).word });
        index += 1;
      } else if (token.op === '|') {
        endCommand('|');
        if (index === tokens.length - 1) unexpected('newline');
      } else {
        // « ; » final permis ; « && » et « || » exigent une commande après.
        if (pipeline.length === 0 && assignments.length === 0 && words.length === 0 && redirects.length === 0) {
          unexpected(token.op);
        }
        endCommand(token.op);
        items.push({ pipeline, next: token.op });
        pipeline = [];
        if (token.op !== ';' && index === tokens.length - 1) unexpected('newline');
      }
    }
    if (assignments.length > 0 || words.length > 0 || redirects.length > 0) endCommand('newline');
    if (pipeline.length > 0) items.push({ pipeline, next: null });
    return { ok: true, items };
  } catch (err) {
    if (err instanceof Unsupported) return { ok: false, kind: 'unsupported', detail: err.detail };
    if (err instanceof Syntax) return { ok: false, kind: 'syntax', detail: err.message };
    throw err;
  }
}

function describe(token: Token): string {
  if (token.type === 'op') return token.op;
  if (token.type === 'redirect') return token.mode === 'read' ? '<' : token.mode === 'append' ? '>>' : '>';
  return 'word';
}
