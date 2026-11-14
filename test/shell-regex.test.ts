import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Regex, RegexBudget, RegexBudgetError, RegexError } from '../src/shell/regex.js';

function re(source: string, extended = false, ignoreCase = false, steps = 100_000): Regex {
  return Regex.compile(source, { extended, ignoreCase }, new RegexBudget(steps));
}
function found(source: string, text: string, extended = false): string | null {
  return re(source, extended).exec(text)?.groups[0] ?? null;
}

test('regex : syntaxe de base', () => {
  assert.equal(found('abc', 'xxabcxx'), 'abc');
  assert.equal(found('a.c', 'abc'), 'abc');
  assert.equal(found('ab*c', 'ac abbbc'), 'ac');
  assert.equal(found('^ab', 'abab'), 'ab');
  assert.equal(found('^b', 'ab'), null);
  assert.equal(found('b$', 'ab'), 'b');
  assert.equal(found('a$', 'ab'), null);
  assert.equal(found('[0-9][0-9]*', 'port 8080 ouvert'), '8080');
  assert.equal(found('[^a-z ]', 'abc Def'), 'D');
  assert.equal(found('[[:digit:]]\\{2,3\\}', 'a1 b12345'), '123');
  assert.equal(found('[]x]', 'a]'), ']');
  assert.equal(found('\\.txt$', 'a.txt'), '.txt');
  assert.equal(found('\\.txt$', 'atxt'), null);
  // En syntaxe de base, + ? | ( ) sont du texte ; \+ \? \| \( \) sont spéciaux.
  assert.equal(found('a+b', 'aab a+b'), 'a+b');
  assert.equal(found('a\\+b', 'aab'), 'aab');
  assert.equal(found('(a|b)', 'x(a|b)'), '(a|b)');
  assert.equal(found('\\(a\\|b\\)c', 'xbc'), 'bc');
  assert.equal(found('*a', '*a'), '*a');
  assert.equal(found('a^b$c', 'a^b$c'), 'a^b$c');
});

test('regex : syntaxe étendue, groupes, références', () => {
  assert.equal(found('(ab)+c', 'xababc', true), 'ababc');
  assert.equal(found('colou?r', 'color', true), 'color');
  assert.equal(found('^(pomme|kiwi) [0-9]+$', 'kiwi 12', true), 'kiwi 12');
  assert.equal(found('a{2,}', 'a aaa', true), 'aaa');
  assert.equal(found('a{x', 'a{x', true), 'a{x');
  assert.equal(found('\\(a\\)', '(a)', true), '(a)');
  const m = re('([a-z]+)@([a-z.]+)', true).exec('mail: bob@exemple.fr ok');
  assert.deepEqual(m?.groups, ['bob@exemple.fr', 'bob', 'exemple.fr']);
  assert.equal(m?.index, 6);
  assert.equal(found('\\(.\\)\\1', 'abccd'), 'cc');
  assert.equal(found('\\bchat\\b', 'un chat noir'), 'chat');
  assert.equal(found('\\bchat\\b', 'chaton'), null);
  assert.equal(found('\\<ch', 'achat chien'), 'ch');
  assert.equal(found('\\w+', '!! mot_1 ?', true), 'mot_1');
  assert.equal(re('ABC', false, true).test('xabcx'), true);
  assert.equal(re('[a-c]+', true, true).exec('xABCx')?.groups[0], 'ABC');
  assert.equal(found('', 'abc'), '');
  assert.equal(found('(a|)b', 'b', true), 'b');
  assert.equal(found('(a*)*b', 'aab', true), 'aab');
});

test('regex : motifs invalides refusés', () => {
  for (const [source, extended] of [['[abc', false], ['\\(a', false], ['a\\)', false], ['(a', true], ['a)', true], ['a\\{2', false], ['a{3,2}', true], ['a{2000}', true], ['[[:nimp:]]', false], ['\\2', false], ['abc\\', false], ['[z-a]', false], ['x'.repeat(600), false]] as const) {
    assert.throws(() => re(source, extended), RegexError, source);
  }
  assert.throws(() => re('[[:constructor:]]'), RegexError);
});

test('regex : un motif explosif est arrêté par le budget', () => {
  const line = `${'a'.repeat(40)}b`;
  const started = Date.now();
  assert.throws(() => re('(a+)+$', true, false, 50_000).test(line), RegexBudgetError);
  assert.throws(() => re('(a|aa)+$', true, false, 50_000).test(line), RegexBudgetError);
  assert.throws(() => re('\\(a*\\)*\\(a*\\)*\\(a*\\)*c', false, false, 50_000).test(line), RegexBudgetError);
  assert.ok(Date.now() - started < 2000);
  // Le budget est partagé entre toutes les recherches d'une commande.
  const budget = new RegexBudget(3000);
  const shared = Regex.compile('x', {}, budget);
  assert.throws(() => {
    for (let i = 0; i < 100; i++) shared.test('y'.repeat(100));
  }, RegexBudgetError);
  // Très longue ligne : pas de dépassement de pile.
  const long = 'ab'.repeat(20_000);
  assert.throws(() => re('(ab)*c', true, false, 10_000_000).test(long), RegexBudgetError);
  assert.equal(re('(ab)*c', true, false, 10_000_000).test('ab'.repeat(300) + 'c'), true);
  assert.equal(re('.*z', false, false, 10_000_000).test(long.slice(0, 2000)), false);
  assert.throws(() => re('.*z', false, false, 100_000).test(long), RegexBudgetError);
});
