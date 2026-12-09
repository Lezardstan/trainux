// Terminaux du Test live, gardés en mémoire du service web.
//
// Un terminal (système de fichiers simulé et shell) existe pour l'exercice en cours d'un
// joueur. Il n'est jamais écrit sur le disque : après un redémarrage du service, ou s'il a
// été fermé pour inactivité, il est recréé à l'état de départ de l'exercice.
// Le nombre de terminaux et leur taille sont bornés (paramètres admin).

import type { CommandDef, ShellLimits, ShellLocale } from '../shell/shell.js';
import { DEFAULT_SHELL_LIMITS, Shell } from '../shell/shell.js';
import { buildShell, type Setup } from '../shell/exercise.js';
import { COMMANDS } from '../shell/commands/index.js';
import type { FsLimits } from '../shell/vfs.js';
import type { Settings } from './settings.js';

/** Taille gardée de l'historique affiché (fin de l'écran), en caractères. */
export const TRANSCRIPT_MAX = 32 * 1024;

export interface Terminal {
  readonly shell: Shell;
  /** Texte affiché à l'écran depuis l'ouverture (ou le dernier « clear »), borné. */
  transcript: string;
  lastUsed: number;
}

export interface TerminalLimits {
  readonly shell: ShellLimits;
  readonly fs: FsLimits;
  readonly max: number;
  readonly idleMs: number;
}

export function terminalLimits(settings: Settings): TerminalLimits {
  return {
    shell: {
      ...DEFAULT_SHELL_LIMITS,
      maxOutput: settings.live_output_kib * 1024,
      maxCommands: settings.live_commands_per_line,
      regexSteps: settings.live_regex_ksteps * 1000,
    },
    fs: { maxInodes: settings.live_max_files, maxBytes: settings.live_max_kib * 1024 },
    max: settings.live_terminals_max,
    idleMs: settings.live_idle_minutes * 60_000,
  };
}

export class TerminalStore {
  // Une Map garde l'ordre d'insertion : en remettant un terminal à la fin à chaque usage,
  // les premiers sont les moins récemment utilisés.
  private readonly terminals = new Map<string, Terminal>();

  /** Terminal existant, ou null (jamais ouvert, fermé pour inactivité, service redémarré). */
  get(key: string, limits: TerminalLimits, nowMs: number): Terminal | null {
    this.sweep(limits, nowMs);
    const terminal = this.terminals.get(key);
    if (terminal === undefined) return null;
    this.terminals.delete(key);
    this.terminals.set(key, terminal);
    terminal.lastUsed = nowMs;
    return terminal;
  }

  /** Ouvre un terminal à l'état de départ d'un exercice. Lève une erreur si l'état est impossible. */
  open(
    key: string,
    setup: Setup,
    locale: ShellLocale,
    limits: TerminalLimits,
    nowMs: number,
    options: { commands?: ReadonlyMap<string, CommandDef>; scripting?: boolean } = {},
  ): Terminal {
    this.terminals.delete(key);
    this.sweep(limits, nowMs);
    const shell = buildShell(setup, options.commands ?? COMMANDS, locale, limits.shell, limits.fs, { scripting: options.scripting === true });
    const terminal: Terminal = { shell, transcript: '', lastUsed: nowMs };
    // Place libérée en fermant les terminaux les moins récemment utilisés.
    for (const oldest of this.terminals.keys()) {
      if (this.terminals.size < limits.max) break;
      this.terminals.delete(oldest);
    }
    this.terminals.set(key, terminal);
    return terminal;
  }

  /** Ferme un terminal. */
  close(key: string): void {
    this.terminals.delete(key);
  }

  /** Ferme tous les terminaux dont la clé commence par ce préfixe (une session, une partie). */
  closePrefix(prefix: string): void {
    for (const key of [...this.terminals.keys()]) if (key.startsWith(prefix)) this.terminals.delete(key);
  }

  private sweep(limits: TerminalLimits, nowMs: number): void {
    for (const [key, terminal] of this.terminals) {
      if (nowMs - terminal.lastUsed > limits.idleMs) this.terminals.delete(key);
    }
  }

  get size(): number {
    return this.terminals.size;
  }
}

/** Ajoute du texte à l'écran mémorisé, en ne gardant que la fin. */
export function appendTranscript(terminal: Terminal, text: string): void {
  const next = terminal.transcript + text;
  if (next.length <= TRANSCRIPT_MAX) {
    terminal.transcript = next;
    return;
  }
  // Coupe sur un début de ligne pour ne pas afficher une ligne tronquée en haut.
  const cut = next.slice(next.length - TRANSCRIPT_MAX);
  const newline = cut.indexOf('\n');
  terminal.transcript = newline === -1 ? cut : cut.slice(newline + 1);
}
