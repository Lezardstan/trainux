// Maxwell : types communs.
//
// Même principe que les succès : le jeu émet des événements, des règles écrites dans le code
// les observent. Une réaction est une ligne de la table maxwell_reactions qui associe une
// règle, ses paramètres et un texte FR/EN. Une règle ne voit que l'événement et l'état public
// de la partie : jamais la solution d'un exercice, ni le détail de ses conditions, ni la
// réponse attendue d'une question.

import type { ErrorKind } from '../achievements/types.js';

export type { ErrorKind };
export type Mode = 'quiz' | 'shell';
export type Locale = 'fr' | 'en';

export const ERROR_KINDS: readonly ErrorKind[] = ['permission', 'not_found', 'unknown_command', 'option', 'syntax', 'other'];

// ---------------------------------------------------------------------------
// Événements vus par les règles
// ---------------------------------------------------------------------------

/** Une ligne tapée dans le Shell. Tout vient de ce qu'a tapé le joueur ou de ce qu'a répondu le simulateur. */
export interface CommandEvent {
  readonly type: 'command';
  /** Ligne tapée, sans espaces autour (4096 caractères au plus). */
  readonly line: string;
  /** Premier mot tapé (32 caractères au plus). */
  readonly firstWord: string;
  /** Mot de la commande : le premier, ou celui qui suit sudo (32 caractères au plus). */
  readonly commandWord: string;
  /** Vrai si la ligne commence par sudo. */
  readonly sudo: boolean;
  readonly status: number;
  readonly errorKind: ErrorKind | null;
  /** Commandes du simulateur exécutées. */
  readonly commands: readonly string[];
  readonly pipes: number;
  /** Gestes dangereux repérés (rm-root, kill-init, userdel, mkfs, dd…). */
  readonly dangers: readonly string[];
  /** Commande Linux absente du simulateur (nom), ou null. */
  readonly unavailable: string | null;
  /** Première option non gérée, ou null. */
  readonly option: { readonly cmd: string; readonly option: string } | null;
  /** Première syntaxe non gérée (substitution, control, redirect…), ou null. */
  readonly syntax: string | null;
  /** Faute de frappe probable sur la commande, avec sa correction, ou null. */
  readonly typo: { readonly word: string; readonly suggestion: string } | null;
}

/** Réponse validée dans le Quizz. */
export interface AnswerEvent {
  readonly type: 'answer';
  readonly questionType: 'qcm' | 'free';
  /** Justesse, de 0 à 1. */
  readonly correctness: number;
  readonly timedOut: boolean;
  /** Réponse libre saisie (1000 caractères au plus), vide pour un QCM. */
  readonly given: string;
  /** Réponse libre presque juste : casse, tiret, barre finale, espaces ; null sinon. */
  readonly nearMiss: 'case' | 'dash' | 'slash' | 'spaces' | null;
  /** Explication propre à la mauvaise réponse cochée (champ why), ou null. */
  readonly why: string | null;
  /** Série de bonnes réponses avant et après cette réponse. */
  readonly streakBefore: number;
  readonly streak: number;
}

/** Fin d'un exercice du Shell (réussi ou passé). */
export interface ExerciseEvent {
  readonly type: 'exercise';
  readonly success: boolean;
}

/** Fin de partie, pour le bilan. */
export interface GameEndEvent {
  readonly type: 'game_end';
  readonly mode: Mode;
  readonly answered: number;
  /** Catégorie la plus faible de la partie et son taux de réussite (%), ou null sans réponse. */
  readonly weakest: { readonly category: string; readonly percent: number } | null;
  /** Vrai si tout a été réussi (au moins une réponse). */
  readonly perfect: boolean;
}

export type MaxwellEvent = CommandEvent | AnswerEvent | ExerciseEvent | GameEndEvent;

// ---------------------------------------------------------------------------
// État public de la partie
// ---------------------------------------------------------------------------

/**
 * Ce qu'une règle peut savoir de la partie : des compteurs et ce que le joueur voit déjà.
 * Construit par publicState() (engine.ts), qui fixe la liste des clés.
 */
export interface PublicState {
  readonly mode: Mode;
  /** Conseils encore disponibles (0 en expert ou une fois tout utilisé). */
  readonly adviceLeft: number;
  /** Malus d'un conseil, en % (paramètre existant des indices). */
  readonly penaltyPercent: number;
  /** Shell : objectifs remplis et total, objectifs cochés par la dernière ligne, exercice réussi. */
  readonly checksDone: number;
  readonly checksTotal: number;
  readonly newlyChecked: number;
  readonly solved: boolean;
  /** Shell : lignes tapées depuis le dernier objectif coché (ou le début). */
  readonly linesWithoutProgress: number;
  /** Seuil « pas de progrès » réglé par l'admin. */
  readonly idleThreshold: number;
  /** Shell : lignes consécutives en échec avec la même erreur. */
  readonly sameErrorStreak: number;
  /** Shell : sudo consécutifs sur des commandes qui n'en ont pas besoin. */
  readonly pointlessSudo: number;
  /** Shell : exit ou logout tapés pendant l'exercice. */
  readonly exits: number;
  /** Comptes seulement : succès en approche (vide pour un invité). */
  readonly nearAchievements: ReadonlyArray<{ readonly name: string; readonly remaining: number }>;
}

// ---------------------------------------------------------------------------
// Règles
// ---------------------------------------------------------------------------

/** Paramètre d'une règle : un entier borné, une valeur ou une liste prises dans une liste fixe. */
export type ParamSpec =
  | { readonly type: 'int'; readonly label: string; readonly min: number; readonly max: number; readonly default?: number }
  | { readonly type: 'choice'; readonly label: string; readonly values: readonly string[] }
  | { readonly type: 'set'; readonly label: string; readonly values: readonly string[] };

export type ParamValue = number | string | readonly string[];
export type Params = Readonly<Record<string, ParamValue>>;

export interface RuleInput {
  readonly event: MaxwellEvent;
  readonly state: PublicState;
  readonly params: Params;
  /** Langue du joueur (pour les rares valeurs qui en dépendent). */
  readonly locale: Locale;
}

/** Ce que renvoie une règle qui s'applique : les valeurs des trous du texte, et un éventuel complément. */
export interface RuleMatch {
  readonly vars?: Readonly<Record<string, string | number>>;
  /** Texte ajouté après celui de la réaction (explication why d'un QCM). Inséré comme du texte. */
  readonly append?: string;
}

export interface MaxwellRule {
  /** Identifiant utilisé en base et dans les fichiers d'import. */
  readonly name: string;
  /** Description courte, pour la console. */
  readonly label: string;
  /** Mode concerné : un seul, ou les deux. */
  readonly mode: Mode | 'any';
  /** Humour (gestes hors cadre) ou pédagogique. En expert, seul l'humour reste. */
  readonly tone: 'humour' | 'pedagogic';
  /** Priorité proposée à la création d'une réaction (1 = la plus forte). */
  readonly priority: number;
  /** Événements sur lesquels la règle est évaluée (vide : jamais, cas de la présentation). */
  readonly events: ReadonlyArray<MaxwellEvent['type']>;
  readonly params: Readonly<Record<string, ParamSpec>>;
  /** Noms des trous que le texte peut contenir ({cmd}, {suggestion}…). */
  readonly vars: readonly string[];
  /** Réaction applicable ou non. Ne doit rien modifier. */
  check(input: RuleInput): RuleMatch | null;
}

// ---------------------------------------------------------------------------
// État gardé dans la session, avec la partie
// ---------------------------------------------------------------------------

/** Un conseil donné, gardé sous une forme qui se réaffiche dans chaque langue. */
export type AdviceItem =
  | {
      readonly kind: 'hint';
      readonly index: number;
      /** Shell : erreur de la dernière ligne au moment du conseil (phrase de contexte), ou null. */
      readonly context?: ErrorKind | null;
    }
  | { readonly kind: 'remove'; readonly choiceId: number }
  | { readonly kind: 'length' }
  | { readonly kind: 'first' }
  | {
      readonly kind: 'state';
      /** Erreur de la dernière ligne (phrase de contexte), ou null si elle a réussi. */
      readonly context: ErrorKind | null;
      readonly remaining: number;
      /** Numéro (0…) du premier objectif non rempli. */
      readonly first: number;
      /** Erreur expliquée par ce conseil, ou null. */
      readonly explain: ErrorKind | null;
    };

/** Dernière bulle, rendue telle quelle au rechargement de la page. */
export interface Bubble {
  readonly kind: 'reaction' | 'advice' | 'summary';
  readonly tone: 'humour' | 'pedagogic';
  readonly text: string;
}

export interface MaxwellState {
  /** Conseils donnés pour la question ou l'exercice en cours. */
  advice: AdviceItem[];
  /** Quizz : réponses retirées (choisies par le serveur) pour la question en cours. */
  removed: number[];
  /** Nombre de fois où chaque réaction a été dite (identifiant → nombre), par exercice ou par partie. */
  said: Record<string, number>;
  /** « Faire taire Maxwell » pour cette partie. */
  muted: boolean;
  last: Bubble | null;
  // Shell : compteurs de l'exercice en cours.
  idle: number;
  checksDone: number;
  lastError: ErrorKind | null;
  errorStreak: number;
  pointlessSudo: number;
  exits: number;
  /** Types d'erreur déjà expliqués par une réaction (le conseil ne les répète pas). */
  explained: ErrorKind[];
  /** Bilan de fin de partie, calculé une fois. */
  summary?: Bubble | null;
}

export function newMaxwellState(): MaxwellState {
  return {
    advice: [],
    removed: [],
    said: {},
    muted: false,
    last: null,
    idle: 0,
    checksDone: 0,
    lastError: null,
    errorStreak: 0,
    pointlessSudo: 0,
    exits: 0,
    explained: [],
  };
}

/** Remet à zéro ce qui dépend de la question ou de l'exercice en cours. */
export function resetForNext(state: MaxwellState, mode: Mode): void {
  state.advice = [];
  state.removed = [];
  state.last = null;
  state.idle = 0;
  state.checksDone = 0;
  state.lastError = null;
  state.errorStreak = 0;
  state.pointlessSudo = 0;
  state.exits = 0;
  state.explained = [];
  // Anti-répétition : par exercice dans le Shell, par partie dans le Quizz.
  if (mode === 'shell') state.said = {};
}

/** Relit un état venu de la session ; un état absent ou abîmé repart de zéro. */
export function readMaxwellState(value: unknown): MaxwellState {
  const fresh = newMaxwellState();
  if (typeof value !== 'object' || value === null) return fresh;
  const raw = value as Partial<MaxwellState>;
  const int = (v: unknown): number => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? Math.min(v, 1_000_000) : 0);
  const kind = (v: unknown): ErrorKind | null => (ERROR_KINDS.includes(v as ErrorKind) ? (v as ErrorKind) : null);
  const said: Record<string, number> = {};
  if (typeof raw.said === 'object' && raw.said !== null) {
    for (const [key, count] of Object.entries(raw.said).slice(0, 500)) if (/^[0-9]{1,9}$/.test(key)) said[key] = int(count);
  }
  const bubble = (v: unknown): Bubble | null => {
    if (typeof v !== 'object' || v === null) return null;
    const b = v as Partial<Bubble>;
    if (typeof b.text !== 'string' || !['reaction', 'advice', 'summary'].includes(b.kind as string)) return null;
    return { kind: b.kind as Bubble['kind'], tone: b.tone === 'humour' ? 'humour' : 'pedagogic', text: b.text.slice(0, 4200) };
  };
  return {
    advice: Array.isArray(raw.advice) ? raw.advice.filter(isAdviceItem).slice(0, 10) : [],
    removed: Array.isArray(raw.removed) ? raw.removed.filter((id) => Number.isInteger(id)).slice(0, 10) : [],
    said,
    muted: raw.muted === true,
    last: bubble(raw.last),
    idle: int(raw.idle),
    checksDone: int(raw.checksDone),
    lastError: kind(raw.lastError),
    errorStreak: int(raw.errorStreak),
    pointlessSudo: int(raw.pointlessSudo),
    exits: int(raw.exits),
    explained: Array.isArray(raw.explained) ? raw.explained.map(kind).filter((k): k is ErrorKind => k !== null) : [],
    ...(raw.summary === undefined ? {} : { summary: bubble(raw.summary) }),
  };
}

function isAdviceItem(value: unknown): value is AdviceItem {
  if (typeof value !== 'object' || value === null) return false;
  const item = value as { kind?: unknown };
  return ['hint', 'remove', 'length', 'first', 'state'].includes(item.kind as string);
}

const sanitized = new WeakSet<object>();

/** État Maxwell d'une partie lue dans la session : relu une fois, puis réutilisé tel quel. */
export function memoryOf(holder: { maxwell?: MaxwellState | undefined }): MaxwellState {
  const current = holder.maxwell;
  if (current !== undefined && sanitized.has(current)) return current;
  const memory = readMaxwellState(current);
  sanitized.add(memory);
  holder.maxwell = memory;
  return memory;
}
