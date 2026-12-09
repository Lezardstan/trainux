// Succès : types communs.
//
// Le jeu émet des événements. Une règle dit, pour un événement et des paramètres donnés,
// si un succès est débloqué. Un succès est une ligne de la table achievements qui associe
// une règle à des paramètres : ajouter un succès sur une règle existante ne demande aucun code.

import type { Db } from '../db.js';

/** Type d'erreur d'une ligne du Shell : droits, fichier absent, commande inconnue, option, syntaxe, autre. */
export type ErrorKind = 'permission' | 'not_found' | 'unknown_command' | 'option' | 'syntax' | 'other';

export type GameEvent =
  | {
      readonly type: 'answer';
      readonly correctness: number;
      readonly hintsUsed: number;
      readonly durationMs: number;
      /** Bonnes réponses consécutives, celle-ci comprise. */
      readonly streak: number;
      readonly categoryId: number;
    }
  | {
      readonly type: 'game_end';
      readonly answered: number;
      readonly total: number;
      readonly correct: number;
      readonly score: number;
      readonly abandoned: boolean;
    }
  | {
      /** Test live : une ligne tapée dans le terminal simulé. */
      readonly type: 'command';
      /** Longueur de la ligne, en caractères. */
      readonly length: number;
      /** Nombre de « | » dans la ligne. */
      readonly pipes: number;
      /** Vrai si la ligne s'est terminée sans erreur (code de sortie 0). */
      readonly succeeded: boolean;
      /** Commandes du simulateur exécutées par la ligne. */
      readonly commands: readonly string[];
      /** Vrai si la ligne contient un geste dangereux (rm -rf /, kill 1, reboot…). */
      readonly dangerous: boolean;
      /** Vrai si la ligne demande une commande Linux que le simulateur n'a pas. */
      readonly unavailable: boolean;
      /** Type de l'erreur de la ligne, ou null si elle a réussi. */
      readonly errorKind: ErrorKind | null;
      /** Premier mot tapé (32 caractères au plus). */
      readonly firstWord: string;
    }
  | {
      /** Défi du jour réussi. streak : jours consécutifs, celui-ci compris. */
      readonly type: 'daily';
      readonly streak: number;
    }
  | {
      /** Test live : fin d'un exercice. */
      readonly type: 'exercise';
      readonly success: boolean;
      readonly hintsUsed: number;
      /** Lignes de commande tapées pour cet exercice. */
      readonly commands: number;
      readonly durationMs: number;
    };

export interface RuleContext {
  readonly db: Db;
  readonly userId: number;
  readonly event: GameEvent;
  /** Paramètres du succès, déjà validés selon la règle. */
  readonly params: Readonly<Record<string, number>>;
  readonly stats: { readonly points: number; readonly level: number; readonly bestStreak: number };
  /** Valeur d'un compteur du joueur (0 s'il n'existe pas). */
  counter(key: string): number;
}

export interface ParamSpec {
  readonly label: string;
  readonly min: number;
  readonly max: number;
}

export interface Rule {
  /** Identifiant utilisé en base et dans les fichiers d'import. */
  readonly name: string;
  /** Description courte, affichée dans la console admin. */
  readonly label: string;
  /** Événements sur lesquels la règle est évaluée. */
  readonly events: ReadonlyArray<GameEvent['type']>;
  /** Paramètres attendus : des nombres entiers bornés, rien d'autre. */
  readonly params: Readonly<Record<string, ParamSpec>>;
  /** Vrai si le succès est débloqué. Ne doit rien modifier. */
  check(context: RuleContext): boolean;
  /**
   * Facultatif : avancement vers le succès (valeur actuelle et cible), pour que Maxwell
   * annonce un succès en approche. Null si la notion n'a pas de sens pour cet événement.
   */
  progress?(context: RuleContext): { readonly current: number; readonly target: number } | null;
}
