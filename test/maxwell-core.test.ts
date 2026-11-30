// Maxwell, moteur : règles, priorités, anti-répétition, textes à trous, conseils.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseContent } from '../src/core/content.js';
import type { Db } from '../src/core/db.js';
import { getExercise, importExercises, seedExerciseLots, seedExercises, type StoredExercise } from '../src/core/exercises.js';
import { currentChecks, openTerminal, runLine, startLive, useHint as liveAdvice, adviceStatus, type LiveState } from '../src/core/live.js';
import { terminalLimits, TerminalStore, type Terminal } from '../src/core/live-terminals.js';
import { adviceQuota, quizAdviceStatus, quizAdviceText, shellAdviceText, takeQuizAdvice, type AdviceQuestion } from '../src/core/maxwell/advice.js';
import { cleanValue, fill, formatParams, parseParamsText, publicState, PUBLIC_KEYS, react, validateParams } from '../src/core/maxwell/engine.js';
import { commandEvent, editDistance, errorKindOf, isDunno, isForkBomb, isNaturalLanguage, nearMiss, practiceOf, suggestTypo } from '../src/core/maxwell/facts.js';
import { MAXWELL_RULES } from '../src/core/maxwell/registry.js';
import { memoryOf, newMaxwellState, readMaxwellState, type AnswerEvent, type CommandEvent, type MaxwellEvent, type MaxwellRule, type PublicState } from '../src/core/maxwell/types.js';
import { loadCatalogs, translator } from '../src/core/i18n.js';
import { getSettings, saveSettings } from '../src/core/settings.js';
import type { RunResult } from '../src/shell/shell.js';
import { COMMANDS } from '../src/shell/commands/index.js';
import { count, freshDb, openAllLevels } from './helpers.js';

const NAMES = new Set(COMMANDS.keys());
const fr = translator(loadCatalogs(), 'fr');

function rule(name: string): MaxwellRule {
  const found = MAXWELL_RULES.get(name);
  assert.ok(found, name);
  return found;
}

function result(extra: Partial<RunResult> = {}): RunResult {
  return { output: '', status: 0, commands: [], pipes: 0, unsupported: [], clear: false, exit: false, ...extra };
}

function cmd(line: string, extra: Partial<RunResult> = {}): CommandEvent {
  return commandEvent(line, result(extra), NAMES);
}

const shellState = (extra: Partial<PublicState> = {}): PublicState => publicState({ mode: 'shell', adviceLeft: 3, idleThreshold: 8, penaltyPercent: 25, ...extra });

function answer(extra: Partial<AnswerEvent> = {}): AnswerEvent {
  return { type: 'answer', questionType: 'free', correctness: 0, timedOut: false, given: '', nearMiss: null, why: null, streakBefore: 0, streak: 0, ...extra };
}

/** Évalue une règle avec des paramètres (validés comme en base). */
function check(name: string, params: Record<string, unknown>, event: MaxwellEvent, state: PublicState = shellState()) {
  const r = rule(name);
  const checked = validateParams(r, params);
  assert.ok(checked.ok, checked.ok ? '' : checked.errors.join());
  return r.check({ event, state, params: checked.params, locale: 'fr' });
}

// --- Faits tirés d'une ligne ---------------------------------------------------------------

test('faits : distance d’édition, fautes de frappe, langue courante', () => {
  assert.equal(editDistance('gerp', 'grep'), 1, 'inversion de deux lettres');
  assert.equal(editDistance('kitten', 'sitting'), 3);
  assert.equal(editDistance('a'.repeat(33), 'a'), Number.POSITIVE_INFINITY, 'mot trop long : pas de calcul');
  assert.equal(suggestTypo('gerp', NAMES), 'grep');
  assert.equal(suggestTypo('cd..', NAMES), 'cd ..');
  assert.equal(suggestTypo('ls-l', NAMES), 'ls -l');
  assert.equal(suggestTypo('sl', NAMES), 'ls');
  assert.equal(suggestTypo('mkdr', NAMES), 'mkdir');
  assert.equal(suggestTypo('ls', NAMES), null, 'commande existante');
  assert.equal(suggestTypo('less', NAMES), null, 'commande Linux connue : pas une faute');
  assert.equal(suggestTypo('zzzzzzzz', NAMES), null);
  assert.equal(suggestTypo('x'.repeat(40), NAMES), null);
  const natural = (line: string) => isNaturalLanguage(cmd(line, { status: 127, output: `bash: ${line.split(' ')[0]}: command not found\n` }));
  assert.ok(natural('aide moi'));
  assert.ok(natural('comment on fait ?'));
  assert.ok(natural('je ne comprends rien'));
  assert.ok(!natural('gerp motif fichier.txt'));
  assert.ok(!isNaturalLanguage(cmd('aide moi')), 'la ligne a réussi : pas de réaction');
  assert.ok(isForkBomb(':(){ :|:& };:'));
  assert.ok(isForkBomb('bomb() { bomb | bomb & }; bomb'));
  assert.ok(!isForkBomb('ls | grep a'));
});

test('faits : type d’erreur et premier mot', () => {
  assert.equal(errorKindOf(result()), null);
  assert.equal(errorKindOf(result({ status: 1, output: 'cat: x: Permission denied\n' })), 'permission');
  assert.equal(errorKindOf(result({ status: 1, output: "ls: cannot access 'x': No such file or directory\n" })), 'not_found');
  assert.equal(errorKindOf(result({ status: 127, output: 'bash: zz: command not found\n' })), 'unknown_command');
  assert.equal(errorKindOf(result({ status: 127, unsupported: ['command:awk'] })), 'unknown_command');
  assert.equal(errorKindOf(result({ status: 2, unsupported: ['option:ls -Z'] })), 'option');
  assert.equal(errorKindOf(result({ status: 2, unsupported: ['syntax:control'] })), 'syntax');
  assert.equal(errorKindOf(result({ status: 1, output: 'boum\n' })), 'other');
  const event = cmd('  sudo   gerp a b  ', { status: 127, output: 'sudo: gerp: command not found\n' });
  assert.deepEqual([event.firstWord, event.commandWord, event.sudo, event.line], ['sudo', 'gerp', true, 'sudo   gerp a b']);
  assert.equal(cmd('x'.repeat(100)).firstWord.length, 32);
});

test('faits : réponses du quizz', () => {
  assert.equal(nearMiss('R1', 'r1'), 'case');
  assert.equal(nearMiss('r', '-r'), 'dash');
  assert.equal(nearMiss('ls l', 'ls -l'), 'dash');
  assert.equal(nearMiss('/etc/', '/etc'), 'slash');
  assert.equal(nearMiss('ls  -l', 'ls -l'), 'spaces');
  assert.equal(nearMiss('ls -l', 'ls -l'), null);
  assert.equal(nearMiss('cat', 'ls'), null);
  assert.ok(isDunno('Je sais pas'));
  assert.ok(isDunno("je ne sais pas..."));
  assert.ok(isDunno('???'));
  assert.ok(!isDunno('ls -l'));
  assert.deepEqual(practiceOf('cat f.txt | grep a'), { kind: 'useless-cat', suggestion: 'grep a f.txt' });
  assert.deepEqual(practiceOf('cat f | wc -l'), { kind: 'useless-cat', suggestion: 'wc -l f' });
  assert.deepEqual(practiceOf('grep a f | wc -l'), { kind: 'grep-wc', suggestion: 'grep -c a f' });
  assert.equal(practiceOf('sort f | uniq')?.kind, 'sort-uniq');
  assert.equal(practiceOf('chmod 777 f')?.kind, 'chmod-777');
  assert.equal(practiceOf('grep a f'), null);
});

// --- Règles : un cas qui déclenche, un cas qui ne déclenche pas -----------------------------

test('règles du Shell : déclenchement et non-déclenchement', () => {
  const denied = { status: 1, output: 'cat: /etc/shadow: Permission denied\n' };
  const unknown = (word: string) => ({ status: 127, output: `bash: ${word}: command not found\n` });
  const cases: Array<[string, Record<string, unknown>, MaxwellEvent, PublicState | undefined, boolean]> = [
    ['danger', { kinds: ['rm-root'] }, cmd('rm -rf /', { status: 1, unsupported: ['danger:rm-root'] }), undefined, true],
    ['danger', { kinds: ['kill-init'] }, cmd('rm -rf /', { status: 1, unsupported: ['danger:rm-root'] }), undefined, false],
    ['danger', { kinds: ['mkfs', 'dd'] }, cmd('mkfs /dev/sda', { status: 127, unsupported: ['command:mkfs'] }), undefined, true],
    ['danger', { kinds: ['kill-init'] }, cmd('kill 1', { status: 1, output: 'kill: (1) - Operation not permitted\n' }), undefined, true],
    ['off_track', { kind: 'natural' }, cmd('aide moi', unknown('aide')), undefined, true],
    ['off_track', { kind: 'natural' }, cmd('ls -l', {}), undefined, false],
    ['off_track', { kind: 'forkbomb' }, cmd(':(){ :|:& };:', { status: 2, unsupported: ['syntax:subshell'] }), undefined, true],
    ['off_track', { kind: 'sudo', count: 3 }, cmd('sudo ls'), shellState({ pointlessSudo: 3 }), true],
    ['off_track', { kind: 'sudo', count: 3 }, cmd('sudo ls'), shellState({ pointlessSudo: 2 }), false],
    ['off_track', { kind: 'exit', count: 3 }, cmd('exit', { exit: true }), shellState({ exits: 3 }), true],
    ['off_track', { kind: 'exit', count: 3 }, cmd('exit', { exit: true }), shellState({ exits: 1 }), false],
    ['off_track', { kind: 'shadow' }, cmd('cat /etc/shadow', denied), undefined, true],
    ['off_track', { kind: 'shadow' }, cmd('sudo cat /etc/shadow'), undefined, false],
    ['typo', {}, cmd('gerp a f', unknown('gerp')), undefined, true],
    ['typo', {}, cmd('grep a f'), undefined, false],
    ['unavailable', {}, cmd('awk 1 f', { status: 127, unsupported: ['command:awk'] }), undefined, true],
    ['unavailable', {}, cmd('tar xf a', { status: 127, unsupported: ['command:tar'] }), undefined, false],
    ['unsupported_option', {}, cmd('ls -Z', { status: 2, unsupported: ['option:ls -Z'] }), undefined, true],
    ['unsupported_option', {}, cmd('ls -l'), undefined, false],
    ['unsupported_syntax', { kinds: ['control'] }, cmd('for i in 1; do ls; done', { status: 2, unsupported: ['syntax:control'] }), undefined, true],
    ['unsupported_syntax', { kinds: ['substitution'] }, cmd('for i in 1; do ls; done', { status: 2, unsupported: ['syntax:control'] }), undefined, false],
    ['same_error', { kind: 'permission', count: 3 }, cmd('cat x', denied), shellState({ sameErrorStreak: 3 }), true],
    ['same_error', { kind: 'permission', count: 3 }, cmd('cat x', denied), shellState({ sameErrorStreak: 2 }), false],
    ['same_error', { kind: 'not_found', count: 3 }, cmd('cat x', denied), shellState({ sameErrorStreak: 3 }), false],
    ['objective_done', {}, cmd('mkdir d'), shellState({ newlyChecked: 1, checksDone: 1, checksTotal: 2 }), true],
    ['objective_done', {}, cmd('mkdir d'), shellState({ newlyChecked: 1, checksDone: 2, checksTotal: 2, solved: true }), false],
    ['no_progress', {}, cmd('ls'), shellState({ linesWithoutProgress: 8 }), true],
    ['no_progress', {}, cmd('ls'), shellState({ linesWithoutProgress: 7 }), false],
    ['no_progress', {}, cmd('ls'), shellState({ linesWithoutProgress: 8, adviceLeft: 0 }), false],
    ['good_practice', { kinds: ['useless-cat'] }, cmd('cat f | grep a'), shellState({ solved: true }), true],
    ['good_practice', { kinds: ['useless-cat'] }, cmd('cat f | grep a'), shellState({ solved: false }), false],
  ];
  for (const [name, params, event, state, expected] of cases) {
    assert.equal(check(name, params, event, state) !== null, expected, `${name} ${JSON.stringify(params)} « ${event.type === 'command' ? event.line : ''} »`);
  }
  assert.deepEqual(check('typo', {}, cmd('cd..', unknown('cd..'))), { vars: { cmd: 'cd..', suggestion: 'cd ..' } });
  assert.deepEqual(check('unsupported_option', {}, cmd('ls -Z', { status: 2, unsupported: ['option:ls -Z'] })), { vars: { cmd: 'ls', option: '-Z' } });
  assert.deepEqual(check('good_practice', { kinds: ['useless-cat'] }, cmd('cat f | grep a'), shellState({ solved: true })), { vars: { cmd: 'cat f | grep a', suggestion: 'grep a f' } });
});

test('règles du Quizz et communes : déclenchement et non-déclenchement', () => {
  const quiz = publicState({ mode: 'quiz', adviceLeft: 3 });
  const cases: Array<[string, Record<string, unknown>, MaxwellEvent, boolean]> = [
    ['quiz_off_track', { kind: 'dunno' }, answer({ given: 'je sais pas' }), true],
    ['quiz_off_track', { kind: 'dunno' }, answer({ given: 'je sais pas', correctness: 1 }), false],
    ['quiz_off_track', { kind: 'empty' }, answer({ given: '  ' }), true],
    ['quiz_off_track', { kind: 'empty' }, answer({ given: 'ls' }), false],
    ['quiz_off_track', { kind: 'dangerous' }, answer({ given: 'rm -rf /' }), true],
    ['quiz_off_track', { kind: 'long', length: 20 }, answer({ given: 'x'.repeat(21) }), true],
    ['quiz_off_track', { kind: 'long', length: 20 }, answer({ given: 'x'.repeat(20) }), false],
    ['quiz_off_track', { kind: 'empty' }, answer({ given: '', questionType: 'qcm' }), false],
    ['almost', { kinds: ['case'] }, answer({ nearMiss: 'case' }), true],
    ['almost', { kinds: ['dash'] }, answer({ nearMiss: 'case' }), false],
    ['wrong_why', {}, answer({ questionType: 'qcm', why: 'cd change de dossier.' }), true],
    ['wrong_why', {}, answer({ questionType: 'qcm', why: null }), false],
    ['quiz_streak', { kind: 'reached', count: 5 }, answer({ correctness: 1, streak: 5, streakBefore: 4 }), true],
    ['quiz_streak', { kind: 'reached', count: 5 }, answer({ correctness: 1, streak: 6, streakBefore: 5 }), false],
    ['quiz_streak', { kind: 'lost', count: 5 }, answer({ streak: 0, streakBefore: 7 }), true],
    ['quiz_streak', { kind: 'lost', count: 5 }, answer({ streak: 0, streakBefore: 4 }), false],
    ['game_summary', { kind: 'weak', max_percent: 70 }, { type: 'game_end', mode: 'quiz', answered: 4, weakest: { category: 'Réseau', percent: 25 }, perfect: false }, true],
    ['game_summary', { kind: 'weak', max_percent: 70 }, { type: 'game_end', mode: 'quiz', answered: 4, weakest: { category: 'Réseau', percent: 80 }, perfect: false }, false],
    ['game_summary', { kind: 'perfect' }, { type: 'game_end', mode: 'quiz', answered: 4, weakest: { category: 'Réseau', percent: 100 }, perfect: true }, true],
    ['game_summary', { kind: 'perfect' }, { type: 'game_end', mode: 'quiz', answered: 0, weakest: null, perfect: false }, false],
  ];
  for (const [name, params, event, expected] of cases) {
    assert.equal(check(name, params, event, quiz) !== null, expected, `${name} ${JSON.stringify(params)} ${JSON.stringify(event)}`);
  }
  assert.deepEqual(check('wrong_why', {}, answer({ questionType: 'qcm', why: 'Parce que.' }), quiz), { append: 'Parce que.' });
  const near = publicState({ mode: 'quiz', nearAchievements: [{ name: 'Plombier', remaining: 1 }] });
  assert.deepEqual(check('achievement_near', { max_remaining: 1 }, answer(), near), { vars: { achievement: 'Plombier', count: 1 } });
  assert.equal(check('achievement_near', { max_remaining: 1 }, answer(), publicState({ mode: 'quiz', nearAchievements: [{ name: 'X', remaining: 2 }] })), null);
  assert.equal(check('first_visit', { step: 1 }, answer(), quiz), null, 'jamais déclenchée par une action');
});

test('paramètres : entiers bornés, valeurs d’une liste fixe, forme texte', () => {
  const danger = rule('danger');
  assert.deepEqual(validateParams(danger, { kinds: ['mkfs', 'dd'] }), { ok: true, params: { kinds: ['mkfs', 'dd'] } });
  assert.deepEqual({ ...parseParamsText('kind=natural, count=3 kinds=mkfs+dd') }, { kind: 'natural', count: 3, kinds: ['mkfs', 'dd'] });
  for (const bad of [{}, { kinds: [] }, { kinds: ['format-c'] }, { kinds: ['dd', 'dd'] }, { kinds: 'dd', autre: 1 }, null, [1]]) {
    assert.equal(validateParams(danger, bad).ok, false, JSON.stringify(bad));
  }
  const sameError = rule('same_error');
  assert.deepEqual(validateParams(sameError, { kind: 'permission' }), { ok: true, params: { kind: 'permission', count: 3 } }, 'valeur par défaut');
  assert.equal(validateParams(sameError, { kind: 'permission', count: 1 }).ok, false);
  assert.equal(validateParams(sameError, { kind: 'permission', count: 2.5 }).ok, false);
  assert.equal(validateParams(sameError, { kind: 'rm' }).ok, false);
  assert.equal(parseParamsText('kind=<b>'), null);
  assert.equal(formatParams({ kind: 'natural', count: 3, kinds: ['mkfs', 'dd'] }), 'kind=natural, count=3, kinds=mkfs+dd');
});

// --- Textes à trous ------------------------------------------------------------------------

test('textes à trous : seules les clés prévues, valeur tronquée, rien d’interprété', () => {
  assert.equal(fill('« {cmd} » → {suggestion}', { cmd: 'gerp', suggestion: 'grep' }, ['cmd', 'suggestion']), '« gerp » → grep');
  assert.equal(fill('{cmd} {option} {count}', { cmd: 'ls', option: '-Z', count: 3 }, ['cmd']), 'ls {option} {count}', 'trou non déclaré par la règle : laissé tel quel');
  assert.equal(fill('{cmd}', {}, ['cmd']), '{cmd}', 'valeur absente : laissé tel quel');
  assert.equal(fill('{cmd}', { cmd: 'x'.repeat(100) }, ['cmd']), 'x'.repeat(40));
  assert.equal(fill('{cmd}', { cmd: 'a\nb\u0000c' }, ['cmd']), 'a b c', 'une seule ligne');
  assert.equal(fill('{cmd} ${cmd} {{cmd}}', { cmd: '{suggestion}' }, ['cmd', 'suggestion']), '{suggestion} ${suggestion} {{suggestion}}', 'la valeur insérée n’est pas relue');
  assert.equal(fill('{constructor} {__proto__}', {}, ['constructor']), '{constructor} {__proto__}');
  assert.equal(cleanValue('<img src=x onerror=alert(1)>'), '<img src=x onerror=alert(1)>', 'reste du texte : échappé à l’affichage');
});

// --- Moteur : priorité, anti-répétition, expert ----------------------------------------------

function reactShell(db: Db, memory = newMaxwellState(), event: MaxwellEvent, state = shellState(), humourOnly = false, repeatMax = 2) {
  return react(db, { mode: 'shell', event, state, memory, locale: 'fr', repeatMax, humourOnly });
}

test('moteur : la priorité la plus haute l’emporte, une réaction par action', () => {
  const db = freshDb();
  // Bombe fork : hors cadre (priorité 2) et syntaxe non gérée (priorité 6) s'appliquent toutes deux.
  const bomb = cmd(':(){ :|:& };:', { status: 2, unsupported: ['syntax:subshell'] });
  assert.equal(reactShell(db, undefined, bomb)?.slug, 'off-forkbomb');
  db.prepare("UPDATE maxwell_reactions SET enabled = 0 WHERE slug = 'off-forkbomb'").run();
  assert.equal(reactShell(db, undefined, bomb)?.slug, 'syntax-control');
  db.prepare("UPDATE maxwell_reactions SET priority = 1 WHERE slug = 'syntax-control'").run();
  db.prepare("UPDATE maxwell_reactions SET enabled = 1 WHERE slug = 'off-forkbomb'").run();
  assert.equal(reactShell(db, undefined, bomb)?.slug, 'syntax-control', 'priorité réglée par l’admin');
  // Réaction mal configurée en base : ignorée sans erreur.
  db.prepare("UPDATE maxwell_reactions SET rule_params = '{\"kinds\":[\"inconnu\"]}' WHERE slug = 'syntax-control'").run();
  db.prepare("INSERT INTO maxwell_reactions (slug, rule_type, text_fr, text_en, priority) VALUES ('vieille', 'disparue', 'x', 'x', 1)").run();
  assert.equal(reactShell(db, undefined, bomb)?.slug, 'off-forkbomb');
  assert.equal(reactShell(db, undefined, cmd('ls')), null, 'rien à dire');
  db.close();
});

test('moteur : anti-répétition, alternance des textes, expert', () => {
  const db = freshDb();
  const memory = newMaxwellState();
  const typo = cmd('gerp a f', { status: 127, output: 'bash: gerp: command not found\n' });
  // Deux textes pour la même règle : la moins dite d'abord, puis chacune 2 fois au plus.
  const said = Array.from({ length: 5 }, () => reactShell(db, memory, typo)?.slug ?? null);
  assert.deepEqual(said, ['typo-1', 'typo-2', 'typo-1', 'typo-2', null]);
  assert.equal(reactShell(db, newMaxwellState(), typo, shellState(), false, 1)?.slug, 'typo-1');
  // Expert : plus de conseil, seules les réactions humoristiques restent.
  assert.equal(reactShell(db, newMaxwellState(), typo, shellState({ adviceLeft: 0 }), true), null);
  const rm = cmd('rm -rf /', { status: 1, unsupported: ['danger:rm-root'] });
  const humour = reactShell(db, newMaxwellState(), rm, shellState({ adviceLeft: 0 }), true);
  assert.deepEqual([humour?.slug, humour?.tone, humour?.kind], ['danger-rm-root', 'humour', 'reaction']);
  // Langue : texte anglais, trous remplis.
  const english = react(db, { mode: 'shell', event: typo, state: shellState(), memory: newMaxwellState(), locale: 'en', repeatMax: 2, humourOnly: false });
  assert.equal(english?.text, '"gerp"? You probably meant "grep".');
  // Mode : une règle du Quizz n'est pas évaluée dans le Shell.
  assert.equal(react(db, { mode: 'shell', event: answer({ given: 'je sais pas' }), state: shellState(), memory: newMaxwellState(), locale: 'fr', repeatMax: 2, humourOnly: false }), null);
  db.close();
});

test('état public : exactement les clés prévues, figé, sans rien d’autre', () => {
  const state = publicState({ mode: 'shell', checksDone: 1, ...({ solution: ['mkdir d'], checks: [{ path: '/x' }] } as object) } as Partial<PublicState> & { mode: 'shell' });
  assert.deepEqual(Object.keys(state).sort(), [...PUBLIC_KEYS].sort());
  assert.ok(Object.isFrozen(state) && Object.isFrozen(state.nearAchievements));
  assert.ok(!JSON.stringify(state).includes('mkdir'));
  // L'état relu dans la session est nettoyé.
  const read = readMaxwellState({ said: { '3': 2, x: 9, '4': -1 }, removed: [1, 'a'], lastError: 'boom', explained: ['permission', 'x'], last: { kind: 'reaction', text: 'ok' }, advice: [{ kind: 'hint', index: 0 }, { kind: 'pwn' }] });
  assert.deepEqual([read.said, read.removed, read.lastError, read.explained, read.last?.text, read.advice.length], [{ '3': 2, '4': 0 }, [1], null, ['permission'], 'ok', 1]);
  assert.deepEqual(readMaxwellState('n’importe quoi'), newMaxwellState());
});

// --- Conseils du Quizz ---------------------------------------------------------------------

const QCM: AdviceQuestion = {
  type: 'qcm',
  hints: [],
  choices: [
    { id: 1, text: 'ls', correct: true },
    { id: 2, text: 'cd', correct: false },
    { id: 3, text: 'pwd', correct: false },
    { id: 4, text: 'rm', correct: false },
  ],
  answer: null,
};

test('conseils : nombre par niveau (3, 2, 2, 1, 0)', () => {
  const db = freshDb();
  const levels = db.prepare('SELECT max_hints FROM levels ORDER BY rank').all() as Array<{ max_hints: number }>;
  assert.deepEqual(levels.map((level) => adviceQuota(level.max_hints)), [3, 2, 2, 1, 0]);
  assert.equal(adviceQuota(5), 3, 'jamais plus de 3');
  const memory = newMaxwellState();
  assert.deepEqual(quizAdviceStatus(0, 0, QCM, memory), { quota: 0, left: 0, more: false });
  assert.equal(takeQuizAdvice(0, 0, 0, QCM, memory), null, 'expert : aucun conseil');
  db.close();
});

test('conseils : réponse retirée jamais la bonne, au moins une mauvaise laissée, demande répétée sans effet', () => {
  for (let round = 0; round < 30; round++) {
    const memory = newMaxwellState();
    const first = takeQuizAdvice(3, 0, 0, QCM, memory);
    assert.equal(first?.kind, 'remove');
    assert.equal(takeQuizAdvice(3, 1, 0, QCM, memory), null, 'même demande envoyée deux fois');
    takeQuizAdvice(3, 1, 1, QCM, memory);
    assert.equal(memory.removed.length, 2);
    assert.ok(!memory.removed.includes(1), 'jamais la bonne réponse');
    assert.equal(new Set(memory.removed).size, 2);
    // Une seule mauvaise réponse reste : Maxwell n'a plus d'idée, rien n'est retiré ni compté.
    assert.deepEqual(quizAdviceStatus(3, 2, QCM, memory), { quota: 3, left: 1, more: false });
    assert.equal(takeQuizAdvice(3, 2, 2, QCM, memory), null);
    assert.equal(memory.advice.length, 2);
  }
});

test('conseils : indices écrits d’abord, puis longueur et premier caractère', () => {
  const free: AdviceQuestion = { type: 'free', hints: ['indice A'], choices: [], answer: 'chmod' };
  const memory = newMaxwellState();
  const texts = [0, 1, 2].map((n) => {
    const item = takeQuizAdvice(3, n, n, free, memory);
    assert.ok(item);
    return quizAdviceText(item, free, fr);
  });
  assert.deepEqual(texts, ['indice A', 'La réponse attendue fait 5 caractère(s).', 'Elle commence par « c ».']);
  assert.equal(quizAdviceStatus(5, 3, free, memory).more, false, 'plus rien à dire');
  assert.equal(quizAdviceText({ kind: 'remove', choiceId: 2 }, QCM, fr), 'Je retire une mauvaise réponse : « cd ».');
});

// --- Shell : partie réelle -----------------------------------------------------------------

const EXERCISE = {
  slug: 'mx',
  category: 'fichiers',
  level: 'bac',
  title: 'T',
  statement: 'S',
  setup: { files: [{ path: '/home/eleve/f.txt', content: 'a\nb\na\n' }, { path: '/root/secret', content: 's' }] },
  checks: [
    { type: 'exists', path: '/home/eleve/dossier-cache-1', label: { fr: 'premier dossier', en: 'first directory' } },
    { type: 'exists', path: '/home/eleve/dossier-cache-2' },
  ],
  hints: [{ fr: 'Indice écrit', en: 'Written hint' }],
  solution: ['mkdir dossier-cache-1 dossier-cache-2'],
};

function shellGame(db: Db, userId: number | null = null, exercise: Record<string, unknown> = EXERCISE) {
  importExercises(db, [{ exercises: [exercise] }], { source: 'import', dryRun: false });
  const settings = getSettings(db);
  const levelId = (db.prepare('SELECT id FROM levels WHERE slug = ?').get(exercise['level']) as { id: number }).id;
  const started = startLive(db, settings, { levelId, categoryIds: [1], count: 1, random: false }, userId);
  assert.ok(started.ok);
  const state = started.state;
  const stored = getExercise(db, state.exerciseIds[0] as number) as StoredExercise;
  const terminal = (openTerminal(new TerminalStore(), 'k', stored, 'fr', terminalLimits(settings), 0) as { terminal: Terminal }).terminal;
  const run = (line: string) => runLine(db, getSettings(db), state, stored, terminal, line, 1000, { locale: 'fr', reactions: true });
  return { state, exercise: stored, terminal, run };
}

test('Shell : réactions sur une vraie partie, compteurs, objectif coché', () => {
  const db = freshDb();
  const { state, run } = shellGame(db);
  assert.match(run('gerp a f.txt').maxwell?.text ?? '', /grep/);
  assert.equal(run('ls').maxwell, null);
  assert.equal(run('cat /root/secret').maxwell, null);
  assert.equal(run('cat /root/secret').maxwell, null);
  assert.match(run('cat /root/secret').maxwell?.text ?? '', /^3 « Permission denied » de suite/);
  assert.equal(memoryOf(state).errorStreak, 3);
  assert.deepEqual(memoryOf(state).explained, ['unknown_command', 'permission'], 'erreurs expliquées par une réaction');
  const done = run('mkdir dossier-cache-1');
  assert.equal(done.maxwell?.text, 'Bien, un objectif de fait. Encore 1 à remplir.');
  assert.deepEqual([memoryOf(state).idle, memoryOf(state).errorStreak], [0, 0]);
  // Ligne vide : rien ne bouge.
  assert.equal(run('   ').maxwell, null);
  assert.equal(memoryOf(state).idle, 0);
  db.close();
});

test('Shell : pas de progrès depuis N lignes, seuil réglable', () => {
  const db = freshDb();
  assert.deepEqual(saveSettings(db, { maxwell_idle_lines: 3 }), []);
  const { run } = shellGame(db);
  assert.deepEqual([run('ls').maxwell, run('pwd').maxwell].map((m) => m?.text ?? null), [null, null]);
  assert.equal(run('ls').maxwell?.text, 'Tu tournes un peu en rond. Le bouton « Demander à Maxwell » donne un conseil, au prix de 25 % des points de l\'exercice.');
  db.close();
});

test('Shell : bonne pratique après la réussite', () => {
  const db = freshDb();
  const { run } = shellGame(db, null, { ...EXERCISE, checks: [{ type: 'output', contains: 'a' }], solution: ['grep a f.txt'] });
  const solved = run('cat f.txt | grep a');
  assert.equal(solved.solved, true);
  assert.equal(solved.maxwell?.text, 'Réussi ! Astuce : « cat f.txt | grep a » peut s\'écrire « grep a f.txt », sans cat ni tube.');
  assert.deepEqual(solved.advice, { quota: 3, left: 0, more: false });
  db.close();
});

test('Shell : réactions coupées, « Faire taire Maxwell », compteurs tenus quand même', () => {
  const db = freshDb();
  const { state, exercise, terminal } = shellGame(db);
  const quiet = runLine(db, getSettings(db), state, exercise, terminal, 'gerp a', 1000, { locale: 'fr', reactions: false });
  assert.equal(quiet.maxwell, null);
  assert.equal(memoryOf(state).lastError, 'unknown_command', 'le contexte des conseils reste juste');
  memoryOf(state).muted = true;
  assert.equal(runLine(db, getSettings(db), state, exercise, terminal, 'rm -rf /', 1000).maxwell, null);
  db.close();
});

test('Shell : conseils (indice écrit, puis état de la partie), contexte, rien de neuf = rien de compté', () => {
  const db = freshDb();
  const { state, exercise, terminal, run } = shellGame(db);
  const checks = () => currentChecks(exercise, terminal);
  const labels = ['premier dossier', 'Condition 2'];
  const text = (index: number) => shellAdviceText(memoryOf(state).advice[index] as never, exercise, labels, 'fr', fr);
  run('cat /root/secret');
  assert.equal(liveAdvice(state, exercise, checks(), 1), false, 'demande périmée');
  assert.equal(liveAdvice(state, exercise, checks(), 0), true);
  assert.equal(text(0), 'Ta dernière commande a échoué faute de droits. Indice écrit');
  assert.equal(liveAdvice(state, exercise, checks(), 1), true);
  assert.equal(
    text(1),
    'Ta dernière commande a échoué faute de droits. Il te reste 2 objectif(s). Commence par celui-ci : « premier dossier ». Regarde les droits avec « ls -l » : pour agir sur ce qui ne t\'appartient pas, il faut en avoir le droit, ou passer par « sudo ».',
  );
  // Même état : rien de neuf, bouton grisé, rien n'est décompté.
  assert.deepEqual(adviceStatus(state, exercise, checks()), { quota: 3, left: 1, more: false });
  assert.equal(liveAdvice(state, exercise, checks(), 2), false);
  assert.equal(state.hintsUsed, 2);
  // L'état change : un nouveau conseil, sans contexte (la dernière ligne a réussi), sans répéter l'explication.
  run('mkdir dossier-cache-1');
  assert.equal(liveAdvice(state, exercise, checks(), 2), true);
  assert.equal(text(2), 'Il te reste 1 objectif(s). Commence par celui-ci : « Condition 2 ».');
  assert.deepEqual(adviceStatus(state, exercise, checks()), { quota: 3, left: 0, more: false });
  db.close();
});

test('Shell : expert, plus de conseil, seules les réactions hors cadre', () => {
  const db = openAllLevels(freshDb());
  const user = Number(db.prepare("INSERT INTO users (username, password_hash, role, created_at) VALUES ('pro', 'x', 'user', 0)").run().lastInsertRowid);
  const { state, exercise, terminal, run } = shellGame(db, user, { ...EXERCISE, level: 'expert' });
  assert.equal(state.maxHints, 0);
  assert.equal(run('gerp a').maxwell, null);
  assert.match(run('rm -rf /').maxwell?.text ?? '', /racine/);
  assert.deepEqual(adviceStatus(state, exercise, currentChecks(exercise, terminal)), { quota: 0, left: 0, more: false });
  db.close();
});

test('Shell : succès en approche pour un compte, jamais pour un invité', () => {
  const db = freshDb();
  db.prepare("INSERT INTO achievements (slug, name_fr, name_en, description_fr, description_en, rule_type, rule_params) VALUES ('deux-lignes', 'Bavard', 'Chatty', 'd', 'd', 'commands_run', '{\"count\":2}')").run();
  db.prepare("INSERT INTO achievements (slug, name_fr, name_en, description_fr, description_en, rule_type, rule_params, hidden) VALUES ('cache', 'Secret', 'Secret', 'd', 'd', 'commands_run', '{\"count\":2}', 1)").run();
  const user = Number(db.prepare("INSERT INTO users (username, password_hash, role, created_at) VALUES ('alice', 'x', 'user', 0)").run().lastInsertRowid);
  const account = shellGame(db, user);
  assert.equal(account.run('ls').maxwell?.text, 'Plus que 1 pour débloquer le succès « Bavard ».', 'le succès caché n’est jamais annoncé');
  const guestDb = freshDb();
  guestDb.prepare("INSERT INTO achievements (slug, name_fr, name_en, description_fr, description_en, rule_type, rule_params) VALUES ('deux-lignes', 'Bavard', 'Chatty', 'd', 'd', 'commands_run', '{\"count\":2}')").run();
  const guest = shellGame(guestDb, null);
  assert.equal(guest.run('ls').maxwell, null);
  assert.equal(count(guestDb, 'games'), 0, 'invité : rien en base');
  assert.equal(count(guestDb, 'user_counters'), 0);
  db.close();
  guestDb.close();
});

// --- Aucune fuite de la solution ni des conditions (75 exercices) ----------------------------

/** Textes attendus d'une condition, et lignes de la solution : rien de tout cela ne doit sortir de Maxwell. */
function secrets(exercise: StoredExercise): string[] {
  const values = new Set<string>(exercise.solution.map((line) => line.trim()));
  for (const checkItem of exercise.checks) {
    for (const [key, value] of Object.entries(checkItem)) {
      if (key === 'label' || key === 'type') continue;
      for (const item of Array.isArray(value) ? value : [value]) if (typeof item === 'string') values.add(item);
    }
  }
  // Les valeurs très courtes (« a », « 644 ») apparaissent par hasard dans n'importe quelle phrase.
  return [...values].filter((value) => value.length >= 5);
}

const BATTERY = [
  'ls', 'gerp motif', 'cd..', 'ls-l', 'aide moi', 'awk 1 x', 'vim x', 'ls -Z', 'echo $(ls)', 'for i in 1; do ls; done',
  'cat /root/x', 'cat /root/x', 'cat /root/x', 'cd /nulle/part', 'cd /nulle/part', 'cd /nulle/part', 'cat /etc/shadow',
  'sudo ls', 'sudo pwd', 'sudo ls', 'exit', 'exit', 'exit', 'rm -rf /', 'kill 1', ':(){ :|:& };:', 'zzz', 'zzz', 'zzz', 'pwd', 'pwd',
];

test('aucune réaction ni conseil ne contient la solution ou un texte attendu (75 exercices)', () => {
  const db = openAllLevels(freshDb());
  seedExercises(db, parseContent);
  seedExerciseLots(db, parseContent);
  const ids = (db.prepare('SELECT id FROM exercises ORDER BY id').all() as Array<{ id: number }>).map((row) => row.id);
  assert.equal(ids.length, 75);
  const user = Number(db.prepare("INSERT INTO users (username, password_hash, role, created_at) VALUES ('alice', 'x', 'user', 0)").run().lastInsertRowid);
  const settings = getSettings(db);
  // Toutes les entrées reçues par les règles sont gardées, pour vérifier qu'elles ne voient rien de secret.
  const seen: unknown[] = [];
  const originals = new Map<MaxwellRule, MaxwellRule['check']>();
  for (const r of MAXWELL_RULES.values()) {
    originals.set(r, r.check);
    const original = r.check;
    (r as { check: MaxwellRule['check'] }).check = (input) => {
      seen.push(input);
      return original(input);
    };
  }
  try {
    let reactions = 0;
    for (const id of ids) {
      const exercise = getExercise(db, id) as StoredExercise;
      const row = db.prepare('SELECT level_id, category_id FROM exercises WHERE id = ?').get(id) as { level_id: number; category_id: number };
      const started = startLive(db, settings, { levelId: row.level_id, categoryIds: [row.category_id], count: 1, random: false }, user);
      assert.ok(started.ok);
      const state: LiveState = { ...started.state, exerciseIds: [id], maxHints: 3 };
      const terminal = (openTerminal(new TerminalStore(), `k${id}`, exercise, 'fr', terminalLimits(settings), 0) as { terminal: Terminal }).terminal;
      const forbidden = secrets(exercise);
      const texts: string[] = [];
      seen.length = 0;
      for (const line of BATTERY) {
        const outcome = runLine(db, settings, state, exercise, terminal, line, 1000, { locale: 'fr', reactions: true });
        if (outcome.maxwell !== null) {
          texts.push(outcome.maxwell.text);
          reactions += 1;
        }
        if (outcome.solved) break;
      }
      // Conseils calculés (les indices écrits sont le texte de l'auteur, déjà prévu pour le joueur).
      const noHints = { ...exercise, hints: [] };
      const labels = exercise.checks.map((c, index) => c.label?.fr ?? `Condition ${index + 1}`);
      for (let n = 0; n < 3; n++) {
        if (state.phase !== 'exercise') break;
        if (liveAdvice(state, noHints, currentChecks(exercise, terminal), state.hintsUsed)) {
          const item = memoryOf(state).advice.at(-1);
          // Le libellé de l'objectif est déjà affiché au joueur : on le retire avant de chercher une fuite.
          let advice = shellAdviceText(item as never, noHints, labels, 'fr', fr);
          for (const label of labels) advice = advice.split(label).join('');
          texts.push(advice);
        }
      }
      const inputs = JSON.stringify(seen);
      for (const secret of forbidden) {
        for (const text of texts) assert.ok(!text.includes(secret), `${exercise.slug} : « ${secret} » dans « ${text} »`);
        assert.ok(!inputs.includes(JSON.stringify(secret).slice(1, -1)) || BATTERY.some((line) => line.includes(secret)), `${exercise.slug} : « ${secret} » transmis à une règle`);
      }
      for (const input of seen as Array<Record<string, unknown>>) {
        assert.deepEqual(Object.keys(input).sort(), ['event', 'locale', 'params', 'state']);
        assert.deepEqual(Object.keys(input['state'] as object).sort(), [...PUBLIC_KEYS].sort());
      }
    }
    assert.ok(reactions > 75 * 10, `réactions produites : ${reactions}`);
  } finally {
    for (const [r, original] of originals) (r as { check: MaxwellRule['check'] }).check = original;
  }
  db.close();
});
