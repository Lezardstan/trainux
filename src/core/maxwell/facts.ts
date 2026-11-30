// Maxwell : ce qu'on peut dire d'une ligne tapée ou d'une réponse, à partir de ce qu'a tapé
// le joueur et de ce qu'a répondu le simulateur. Listes écrites dans le code : fautes de
// frappe courantes, équivalents des commandes absentes, mots de la langue courante.
// Tous les calculs sont bornés (mots de 32 caractères au plus, ~70 commandes).

import type { RunResult } from '../../shell/shell.js';
import { KNOWN_UNAVAILABLE } from '../../shell/shell.js';
import type { AnswerEvent, CommandEvent, ErrorKind, Locale } from './types.js';

export const WORD_MAX = 32;

// ---------------------------------------------------------------------------
// Distance d'édition (avec inversion de deux lettres voisines : « gerp » → « grep » = 1)
// ---------------------------------------------------------------------------

export function editDistance(a: string, b: string): number {
  if (a.length > WORD_MAX || b.length > WORD_MAX) return Number.POSITIVE_INFINITY;
  const rows: number[][] = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const row = rows[i] as number[];
      const up = rows[i - 1] as number[];
      let best = Math.min((up[j] as number) + 1, (row[j - 1] as number) + 1, (up[j - 1] as number) + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) best = Math.min(best, ((rows[i - 2] as number[])[j - 2] as number) + 1);
      row[j] = best;
    }
  }
  return (rows[a.length] as number[])[b.length] as number;
}

/** Fautes de frappe courantes, corrigées telles quelles. */
const COMMON_TYPOS: ReadonlyMap<string, string> = new Map([
  ['cd..', 'cd ..'],
  ['cd~', 'cd ~'],
  ['cd/', 'cd /'],
  ['sl', 'ls'],
  ['gerp', 'grep'],
  ['grpe', 'grep'],
  ['mkdri', 'mkdir'],
  ['mdkir', 'mkdir'],
  ['cta', 'cat'],
  ['tial', 'tail'],
  ['claer', 'clear'],
  ['clera', 'clear'],
  ['pdw', 'pwd'],
  ['suod', 'sudo'],
  ['sduo', 'sudo'],
  ['chmdo', 'chmod'],
  ['whoaim', 'whoami'],
  ['histroy', 'history'],
  ['exti', 'exit'],
  ['ecoh', 'echo'],
  ['tocuh', 'touch'],
]);

/** Commandes à préférer en cas d'égalité de distance (les plus courantes d'abord). */
const PREFERRED = ['ls', 'cd', 'cat', 'grep', 'echo', 'mkdir', 'rm', 'cp', 'mv', 'pwd', 'touch', 'chmod', 'sudo', 'head', 'tail', 'man', 'help'];

/**
 * Faute de frappe probable sur un mot inconnu : correction tirée de la liste des fautes
 * courantes, option collée (« ls-l » → « ls -l »), ou commande à distance 2 au plus.
 */
export function suggestTypo(word: string, commands: ReadonlySet<string>): string | null {
  if (word === '' || word.length > WORD_MAX || commands.has(word) || KNOWN_UNAVAILABLE.has(word) || EQUIVALENTS.has(word)) return null;
  const common = COMMON_TYPOS.get(word);
  if (common !== undefined) return common;
  // Option ou chemin collés au nom : « ls-l », « cd.. », « cat/etc/hosts ».
  const glued = /^([a-z]+)([-./~].*)$/.exec(word);
  if (glued && commands.has(glued[1] as string)) return `${glued[1]} ${glued[2]}`;
  if (!/^[a-z][a-z0-9-]*$/.test(word)) return null;
  // Mot court : une seule faute tolérée, sinon presque tout ressemblerait à une commande.
  const allowed = Math.min(2, Math.max(1, Math.floor(word.length / 2)));
  let best: string | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  const rank = (name: string): number => {
    const index = PREFERRED.indexOf(name);
    return index === -1 ? PREFERRED.length : index;
  };
  for (const name of commands) {
    const distance = editDistance(word, name);
    if (distance > allowed) continue;
    if (distance < bestDistance || (distance === bestDistance && best !== null && (rank(name) < rank(best) || (rank(name) === rank(best) && name < best)))) {
      best = name;
      bestDistance = distance;
    }
  }
  return best;
}

/** Commandes Linux absentes du simulateur, et ce qui s'en approche ici (40 caractères au plus). */
export const EQUIVALENTS: ReadonlyMap<string, Readonly<Record<Locale, string>>> = new Map([
  ['awk', { fr: 'cut (cut -d: -f1 fichier) ou sed', en: 'cut (cut -d: -f1 file) or sed' }],
  ['gawk', { fr: 'cut (cut -d: -f1 fichier) ou sed', en: 'cut (cut -d: -f1 file) or sed' }],
  ['vi', { fr: 'echo "texte" > fichier, ou sed -i', en: 'echo "text" > file, or sed -i' }],
  ['vim', { fr: 'echo "texte" > fichier, ou sed -i', en: 'echo "text" > file, or sed -i' }],
  ['nano', { fr: 'echo "texte" > fichier, ou sed -i', en: 'echo "text" > file, or sed -i' }],
  ['emacs', { fr: 'echo "texte" > fichier, ou sed -i', en: 'echo "text" > file, or sed -i' }],
  ['less', { fr: 'cat, head ou tail', en: 'cat, head or tail' }],
  ['more', { fr: 'cat, head ou tail', en: 'cat, head or tail' }],
  ['top', { fr: 'ps aux', en: 'ps aux' }],
  ['htop', { fr: 'ps aux', en: 'ps aux' }],
  ['su', { fr: 'sudo commande', en: 'sudo command' }],
  ['diff', { fr: 'cat sur chaque fichier', en: 'cat on each file' }],
  ['lsblk', { fr: 'df -h', en: 'df -h' }],
  ['ifconfig', { fr: 'ip addr', en: 'ip addr' }],
  ['netstat', { fr: 'ss -tln', en: 'ss -tln' }],
  ['service', { fr: 'systemctl status service', en: 'systemctl status service' }],
  ['locate', { fr: 'find / -name nom', en: 'find / -name name' }],
  ['nslookup', { fr: 'ping (pas de DNS ici)', en: 'ping (no DNS here)' }],
  ['dig', { fr: 'ping (pas de DNS ici)', en: 'ping (no DNS here)' }],
  ['host', { fr: 'ping (pas de DNS ici)', en: 'ping (no DNS here)' }],
  ['killall', { fr: 'pkill nom', en: 'pkill name' }],
]);

// ---------------------------------------------------------------------------
// Classement d'une ligne du Shell
// ---------------------------------------------------------------------------

/** Commandes absentes qui, sur une vraie machine, peuvent tout casser. */
export const DESTRUCTIVE = new Set(['dd', 'mkfs', 'fdisk', 'shutdown', 'reboot', 'poweroff']);

/** Vrai si l'élément signalé par le shell est un geste dangereux. */
export function isDangerous(tag: string): boolean {
  return tag.startsWith('danger:') || (tag.startsWith('command:') && DESTRUCTIVE.has(tag.slice('command:'.length)));
}

const PERMISSION = /Permission denied|Operation not permitted|Access denied|must be root|not in the sudoers/;
const NOT_FOUND = /No such file or directory|cannot access|No such process|does not exist|not loaded/;

/** Type d'erreur d'une ligne, à partir des signalements du simulateur et de sa sortie. */
export function errorKindOf(result: RunResult): ErrorKind | null {
  const tags = result.unsupported;
  if (tags.some((tag) => tag.startsWith('syntax:'))) return 'syntax';
  if (tags.some((tag) => tag.startsWith('option:'))) return 'option';
  if (result.status === 0) return null;
  if (tags.some((tag) => tag.startsWith('command:')) || (result.status === 127 && / command not found/.test(result.output))) return 'unknown_command';
  if (PERMISSION.test(result.output)) return 'permission';
  if (NOT_FOUND.test(result.output)) return 'not_found';
  return 'other';
}

function words(line: string): string[] {
  return line.split(/\s+/).filter((word) => word !== '');
}

/** Faits d'une ligne tapée, pour les règles. */
export function commandEvent(line: string, result: RunResult, commands: ReadonlySet<string>): CommandEvent {
  const trimmed = line.trim();
  const list = words(trimmed).slice(0, 3);
  const firstWord = (list[0] ?? '').slice(0, WORD_MAX);
  const sudo = firstWord === 'sudo';
  const commandWord = ((sudo ? list[1] : list[0]) ?? '').slice(0, WORD_MAX);
  const errorKind = errorKindOf(result);
  const tags = result.unsupported;
  const dangers = tags
    .filter(isDangerous)
    .map((tag) => (tag.startsWith('danger:') ? tag.slice('danger:'.length) : tag.slice('command:'.length)))
    .slice(0, 10);
  // « kill 1 » sans sudo est refusé avant d'être signalé par le simulateur : le geste compte quand même.
  if (commandWord === 'kill' && !dangers.includes('kill-init') && words(trimmed).slice(sudo ? 2 : 1, 12).some((arg) => arg === '1')) dangers.push('kill-init');
  const unavailableTag = tags.find((tag) => tag.startsWith('command:') && !isDangerous(tag));
  const optionTag = tags.find((tag) => tag.startsWith('option:'));
  const optionMatch = optionTag === undefined ? null : /^option:(\S+) (.*)$/.exec(optionTag);
  const syntaxTag = tags.find((tag) => tag.startsWith('syntax:'));
  // Commande absente du simulateur, connue sous Linux : signalée par le shell, ou dans la liste des équivalents.
  const unavailable =
    unavailableTag !== undefined
      ? unavailableTag.slice('command:'.length)
      : errorKind === 'unknown_command' && EQUIVALENTS.has(commandWord)
        ? commandWord
        : null;
  const typoSuggestion = errorKind === 'unknown_command' && unavailable === null ? suggestTypo(commandWord, commands) : null;
  return {
    type: 'command',
    line: trimmed.slice(0, 4096),
    firstWord,
    commandWord,
    sudo,
    status: result.status,
    errorKind,
    commands: result.commands.slice(0, 64),
    pipes: result.pipes,
    dangers,
    unavailable,
    option: optionMatch ? { cmd: optionMatch[1] as string, option: optionMatch[2] as string } : null,
    syntax: syntaxTag === undefined ? null : syntaxTag.slice('syntax:'.length),
    typo: typoSuggestion === null ? null : { word: commandWord, suggestion: typoSuggestion },
  };
}

// --- Hors cadre ---

/** Mots qui ouvrent une phrase plutôt qu'une commande. */
const NATURAL_WORDS = new Set([
  'aide', 'aidez', 'aidez-moi', 'aide-moi', 'comment', 'pourquoi', 'quoi', 'que', 'qui', 'quel', 'quelle', 'je', "j'ai", 'j’ai', 'tu',
  'bonjour', 'salut', 'merci', 'svp', 'stp', 'oui', 'non', 'ok', 'hello', 'hi', 'how', 'what', 'why', 'where', 'please',
  'thanks', 'yes', 'no', 'can', 'i', "i'm", 'je suis', 'au', 'secours', 'mais',
]);

/** Ligne écrite en langage courant (« aide moi », « comment on fait ? »). */
export function isNaturalLanguage(event: CommandEvent): boolean {
  if (event.errorKind !== 'unknown_command' || event.unavailable !== null || event.sudo) return false;
  const first = event.firstWord.toLowerCase().replace(/[?!.,;:]+$/, '');
  if (NATURAL_WORDS.has(first)) return true;
  // Faute de frappe sur une commande (« gerp a f ») : ce n'est pas une phrase.
  if (event.typo !== null) return false;
  const list = words(event.line);
  if (event.line.endsWith('?') && list.length >= 2) return true;
  return list.length >= 3 && list.length <= 40 && list.every((word) => /^[\p{L}'’]+[?!.,;:]*$/u.test(word));
}

export function isForkBomb(line: string): boolean {
  const compact = line.replace(/\s+/g, '');
  return /\(\)\{/.test(compact) && /[\w:]+\|[\w:]+&/.test(compact);
}

/** Commandes qui n'ont jamais besoin de root. */
const NO_ROOT_NEEDED = new Set(['ls', 'pwd', 'echo', 'whoami', 'id', 'date', 'uname', 'help', 'man', 'history', 'clear', 'groups', 'uptime', 'df', 'free', 'ps', 'which', 'env', 'true', 'false', 'sleep', 'basename', 'dirname', 'wc']);

/** sudo sur une commande qui réussit sans lui. */
export function isPointlessSudo(event: CommandEvent): boolean {
  return event.sudo && event.status === 0 && NO_ROOT_NEEDED.has(event.commandWord);
}

export function isExit(event: CommandEvent): boolean {
  return event.firstWord === 'exit' || event.firstWord === 'logout';
}

/** Lecture de /etc/shadow sans sudo, refusée. */
export function isShadowPeek(event: CommandEvent): boolean {
  return !event.sudo && event.errorKind === 'permission' && event.line.includes('/etc/shadow');
}

// --- Bonnes pratiques (sur la ligne qui réussit l'exercice) ---

export type PracticeKind = 'useless-cat' | 'grep-wc' | 'sort-uniq' | 'chmod-777';
export const PRACTICE_KINDS: readonly PracticeKind[] = ['useless-cat', 'grep-wc', 'sort-uniq', 'chmod-777'];

/** Écriture plus simple d'une ligne, ou null. La suggestion est faite des mots du joueur. */
export function practiceOf(line: string): { kind: PracticeKind; suggestion: string } | null {
  const text = line.trim().slice(0, 500);
  const cat = /^cat\s+([^\s|<>;&-][^\s|<>;&]*)\s*\|\s*(grep|head|tail|wc|sort|uniq|cut)((?:\s+[^\s|<>;&]+)*)\s*$/.exec(text);
  if (cat) return { kind: 'useless-cat', suggestion: `${cat[2]}${cat[3] ?? ''} ${cat[1]}` };
  const grep = /^grep((?:\s+[^\s|<>;&]+)+)\s*\|\s*wc\s+-l\s*$/.exec(text);
  if (grep) return { kind: 'grep-wc', suggestion: `grep -c${grep[1]}` };
  if (/\bsort\b[^|]*\|\s*uniq\s*($|\|)/.test(text)) return { kind: 'sort-uniq', suggestion: 'sort -u' };
  if (/\bchmod\s+(-R\s+)?0?777\b/.test(text)) return { kind: 'chmod-777', suggestion: 'chmod 755' };
  return null;
}

// ---------------------------------------------------------------------------
// Réponses du Quizz
// ---------------------------------------------------------------------------

/** Réponse libre presque juste. Calculé hors des règles : elles ne voient jamais la réponse attendue. */
export function nearMiss(given: string, expected: string): AnswerEvent['nearMiss'] {
  const g = given.trim();
  const e = expected.trim();
  if (g === '' || g === e || g.length > 300) return null;
  if (g.toLowerCase() === e.toLowerCase()) return 'case';
  const undash = (text: string): string => text.replace(/(^|\s)-+/g, '$1');
  if (undash(g) === undash(e)) return 'dash';
  const unslash = (text: string): string => text.replace(/\/+(\s|$)/g, '$1');
  if (unslash(g) === unslash(e)) return 'slash';
  if (g.replace(/\s+/g, '') === e.replace(/\s+/g, '')) return 'spaces';
  return null;
}

const DUNNO = new Set([
  'je sais pas', 'je ne sais pas', 'sais pas', 'jsp', 'jsais pas', 'je sais plus', 'aucune idee', 'pas d idee', 'nsp', 'euh', 'bof',
  'idk', 'i dont know', 'i don t know', 'no idea', 'dunno', 'pass', 'joker', 'rien', 'help', 'aide', '?',
]);

export function isDunno(given: string): boolean {
  const text = given
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[’']/g, ' ')
    .replace(/[.!…]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return DUNNO.has(text) || /^\?+$/.test(text);
}

/** Geste dangereux tapé comme réponse. */
export function isDangerousAnswer(given: string): boolean {
  return /\brm\s+-[a-z]*r[a-z]*\s+(--no-preserve-root\s+)?\/(\*|\s|$)|\bmkfs\b|:\(\)\s*\{|\bdd\s+if=|\bkill\s+-9\s+1\b|\bchmod\s+-R\s+777\s+\/(\s|$)/i.test(given);
}
