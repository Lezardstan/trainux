import assert from 'node:assert/strict';
import { test } from 'node:test';
import { COMMANDS } from '../src/shell/commands/index.js';
import { parse } from '../src/shell/parser.js';
import { DEFAULT_SHELL_LIMITS, Shell } from '../src/shell/shell.js';
import { createBaseSystem, FsError, normalizePath, Vfs } from '../src/shell/vfs.js';

function sh(locale: 'fr' | 'en' = 'fr'): Shell {
  return new Shell(createBaseSystem(), COMMANDS, locale);
}
function code(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof FsError) return error.code;
    throw error;
  }
  return 'ok';
}

// --- Système de fichiers -----------------------------------------------------------------

test('vfs : chemins normalisés', () => {
  assert.equal(normalizePath('/home/eleve', '../x/./y//z/..'), '/home/x/y');
  assert.equal(normalizePath('/', '../../..'), '/');
  assert.equal(normalizePath('/a', '/b'), '/b');
});

test('vfs : droits vérifiés pour eleve, pas pour root', () => {
  const fs = createBaseSystem();
  const eleve = fs.actorFor('eleve');
  const root = fs.actorFor('root');
  assert.equal(code(() => fs.readFile(eleve, '/', '/etc/shadow')), 'EACCES');
  assert.equal(code(() => fs.readFile(root, '/', '/etc/shadow')), 'ok');
  assert.equal(code(() => fs.writeFile(eleve, '/', '/etc/hostname', 'x')), 'EACCES');
  assert.equal(code(() => fs.writeFile(eleve, '/', '/etc/nouveau', 'x')), 'EACCES');
  assert.equal(code(() => fs.readdir(eleve, '/', '/root')), 'EACCES');
  assert.equal(code(() => fs.writeFile(eleve, '/home/eleve', 'a.txt', 'bonjour\n')), 'ok');
  assert.equal(fs.readFile(eleve, '/home/eleve', 'a.txt'), 'bonjour\n');
  fs.chmod(eleve, '/home/eleve', 'a.txt', 0o000);
  assert.equal(code(() => fs.readFile(eleve, '/home/eleve', 'a.txt')), 'EACCES');
  assert.equal(code(() => fs.chmod(eleve, '/', '/etc/hostname', 0o777)), 'EPERM');
  assert.equal(code(() => fs.chown(eleve, '/home/eleve', 'a.txt', 'root', null)), 'EPERM');
});

test('vfs : dossiers, liens, suppression, renommage', () => {
  const fs = createBaseSystem();
  const a = fs.actorFor('eleve');
  const home = '/home/eleve';
  fs.mkdir(a, home, 'd');
  assert.equal(code(() => fs.mkdir(a, home, 'd')), 'EEXIST');
  assert.equal(code(() => fs.mkdir(a, home, 'x/y')), 'ENOENT');
  fs.writeFile(a, home, 'd/f', 'un\n');
  assert.equal(code(() => fs.rmdir(a, home, 'd')), 'ENOTEMPTY');
  assert.equal(code(() => fs.unlink(a, home, 'd')), 'EISDIR');
  fs.symlink(a, home, 'd/f', 'lien');
  assert.equal(fs.readFile(a, home, 'lien'), 'un\n');
  fs.link(a, home, 'd/f', 'dur');
  fs.writeFile(a, home, 'dur', 'deux\n', true);
  assert.equal(fs.readFile(a, home, 'd/f'), 'un\ndeux\n');
  fs.rename(a, home, 'd/f', 'g');
  assert.equal(code(() => fs.readFile(a, home, 'lien')), 'ENOENT'); // lien cassé
  assert.equal(fs.readFile(a, home, 'g'), 'un\ndeux\n');
  assert.equal(code(() => fs.rename(a, home, 'd', 'd/dedans')), 'EINVAL');
  fs.rmdir(a, home, 'd');
  assert.deepEqual(fs.readdir(a, home, '.').sort(), ['dur', 'g', 'lien']);
  // Boucle de liens : arrêt propre.
  fs.symlink(a, home, 'b2', 'b1');
  fs.symlink(a, home, 'b1', 'b2');
  assert.equal(code(() => fs.readFile(a, home, 'b1')), 'ELOOP');
  // /dev/null avale tout.
  fs.writeFile(a, home, '/dev/null', 'perdu');
  assert.equal(fs.readFile(a, home, '/dev/null'), '');
});

test('vfs : limites de taille et de nombre', () => {
  const fs = createBaseSystem({ maxInodes: 40, maxBytes: 3000 });
  const a = fs.actorFor('eleve');
  assert.equal(code(() => fs.writeFile(a, '/tmp', 'gros', 'x'.repeat(5000))), 'ENOSPC');
  let reached = 'ok';
  for (let i = 0; i < 60 && reached === 'ok'; i++) reached = code(() => fs.writeFile(a, '/tmp', `f${i}`, ''));
  assert.equal(reached, 'ENOSPC');
});

test('vfs : sauvegarde et relecture identiques', () => {
  const fs = createBaseSystem();
  const a = fs.actorFor('eleve');
  fs.mkdir(a, '/home/eleve', 'd');
  fs.writeFile(a, '/home/eleve', 'd/f', 'contenu');
  fs.link(a, '/home/eleve', 'd/f', 'dur');
  const json = JSON.stringify(fs.toJSON());
  const copy = Vfs.fromJSON(JSON.parse(json));
  assert.equal(JSON.stringify(copy.toJSON()), json);
  copy.writeFile(copy.actorFor('eleve'), '/home/eleve', 'dur', '+', true);
  assert.equal(copy.readFile(copy.actorFor('eleve'), '/home/eleve', 'd/f'), 'contenu+');
  assert.equal(fs.readFile(a, '/home/eleve', 'd/f'), 'contenu'); // l'original n'a pas bougé
});

// --- Analyse de la ligne -------------------------------------------------------------------

test('analyse : tubes, listes, redirections', () => {
  const r = parse('A=1 cat < in | sort >> out 2>&1 ; echo ok && echo oui || echo non');
  assert.ok(r.ok);
  assert.equal(r.items.length, 4);
  assert.deepEqual(r.items.map((i) => i.next), [';', '&&', '||', null]);
  assert.deepEqual(r.items.map((i) => i.pipeline.length), [2, 1, 1, 1]);
  const first = r.items[0]?.pipeline[0];
  assert.equal(first?.assignments[0]?.name, 'A');
  assert.deepEqual(first?.redirects.map((x) => x.mode), ['read']);
  assert.deepEqual(r.items[0]?.pipeline[1]?.redirects.map((x) => `${x.fd}${x.mode}`), ['1append', '2merge']);
});

test('analyse : erreurs de syntaxe et constructions non gérées', () => {
  for (const line of ['echo "abc', "echo 'abc", '| ls', 'ls |', 'ls ;;', 'ls >', 'a && && b']) {
    const r = parse(line);
    assert.ok(!r.ok && r.kind === 'syntax', line);
  }
  const cases: Array<[string, string]> = [
    ['echo $(id)', 'substitution'],
    ['echo `id`', 'substitution'],
    ['echo $((1+1))', 'arithmetic'],
    ['(ls)', 'subshell'],
    ['cat << EOF', 'heredoc'],
    ['sleep 1 &', 'background'],
    ['echo {a,b}', 'braces'],
    ['for i in 1 2; do echo $i; done', 'control'],
    ['if true; then ls; fi', 'control'],
    ['echo ${HOME:-x}', 'parameter'],
    ['ls &> f', 'redirect'],
  ];
  for (const [line, detail] of cases) {
    const r = parse(line);
    assert.ok(!r.ok && r.kind === 'unsupported', line);
    assert.equal(r.detail, detail, line);
  }
  const long = parse(`echo ${'a'.repeat(5000)}`);
  assert.ok(!long.ok);
  assert.ok(parse('').ok && parse('   # commentaire').ok);
});

// --- Interpréteur --------------------------------------------------------------------------

test('shell : guillemets, variables, code de sortie', () => {
  const s = sh();
  assert.equal(s.run('echo "a  b" \'c  $HOME\' d\\ e').output, 'a  b c  $HOME d e\n');
  assert.equal(s.run('echo $HOME "$USER" ${USER}x $INCONNUE.').output, '/home/eleve eleve elevex .\n');
  assert.equal(s.run('X="a   b"; echo $X; echo "$X"').output, 'a b\na   b\n');
  assert.equal(s.run('false; echo $?').output, '1\n');
  assert.equal(s.run('true && echo oui || echo non').output, 'oui\n');
  assert.equal(s.run('false && echo oui || echo non').output, 'non\n');
  assert.equal(s.run('false && echo a ; echo b').output, 'b\n');
  assert.equal(s.run('echo ~ ~/x "~"').output, '/home/eleve /home/eleve/x ~\n');
  assert.equal(s.run('echo -n a; echo -e "b\\tc"').output, 'ab\tc\n');
  assert.equal(s.run('').status, 0);
});

test('shell : tubes et redirections', () => {
  const s = sh();
  assert.equal(s.run('echo bonjour > f; cat f').output, 'bonjour\n');
  assert.equal(s.run('echo suite >> f; cat f | cat -n').output, '     1\tbonjour\n     2\tsuite\n');
  assert.equal(s.run('cat < f | cat | cat').pipes, 2);
  assert.equal(s.run('cat absent').output, 'cat: absent: No such file or directory\n');
  assert.equal(s.run('cat absent 2> err; cat err').output, 'cat: absent: No such file or directory\n');
  assert.equal(s.run('cat absent 2> /dev/null').output, '');
  assert.equal(s.run('cat absent f > tout 2>&1; cat tout').output, 'cat: absent: No such file or directory\nbonjour\nsuite\n');
  assert.equal(s.run('cat absent 2>&1 | cat -n').output, '     1\tcat: absent: No such file or directory\n');
  // Comme bash : « > f » vide f avant que cat ne le lise.
  assert.equal(s.run('cat f > f; cat f').output, '');
  const denied = s.run('echo x > /etc/passwd');
  assert.equal(denied.output, 'bash: /etc/passwd: Permission denied\n');
  assert.equal(denied.status, 1);
  assert.equal(s.run('cat < absent').status, 1);
});

test('shell : jokers', () => {
  const s = sh();
  s.run('echo 1 > a.txt; echo 2 > b.txt; echo 3 > c.log; echo 4 > .cache');
  assert.equal(s.run('echo *').output, 'a.txt b.txt c.log\n');
  assert.equal(s.run('echo *.txt ?.log [ab].txt [!a].txt').output, 'a.txt b.txt c.log a.txt b.txt b.txt\n');
  assert.equal(s.run('echo .c*').output, '.cache\n');
  assert.equal(s.run('echo "*" \\* *.rien').output, '* * *.rien\n'); // sans résultat : le motif reste tel quel
  assert.equal(s.run('echo /e*/host*').output, '/etc/hostname /etc/hosts\n');
  assert.equal(s.run('cat *.txt').output, '1\n2\n');
  assert.equal(s.run('echo /root/*').output, '/root/*\n'); // dossier illisible : pas de fuite de noms
  const many = new Shell(createBaseSystem({ maxInodes: 5000, maxBytes: 100000 }), COMMANDS, 'fr', { ...DEFAULT_SHELL_LIMITS, maxGlob: 20 });
  for (let i = 0; i < 60; i++) many.fs.writeFile(many.actor(), '/tmp', `f${i}`, '');
  assert.ok(many.run('echo /tmp/*').output.split(' ').length <= 21);
});

test('shell : cd, variables, invite', () => {
  const s = sh();
  assert.equal(s.prompt(), '[eleve@trainux ~]$ ');
  assert.equal(s.run('cd /etc; pwd; echo $PWD').output, '/etc\n/etc\n');
  assert.equal(s.prompt(), '[eleve@trainux etc]$ ');
  assert.equal(s.run('cd -').output, '/home/eleve\n');
  assert.equal(s.run('cd /root').output, 'bash: cd: /root: Permission denied\n');
  assert.equal(s.run('cd /etc/hostname').output, 'bash: cd: /etc/hostname: Not a directory\n');
  assert.equal(s.run('cd /nulle/part').status, 1);
  assert.equal(s.run('cd; pwd').output, '/home/eleve\n');
  assert.equal(s.run('export A=1 B="x y"; echo $A $B; unset A; echo [$A]').output, '1 x y\n[]\n');
  assert.ok(s.run('env').output.includes('HOME=/home/eleve\n'));
  assert.equal(s.run('export 1x=2').status, 1);
});

test('shell : sudo agit comme root', () => {
  const s = sh();
  assert.equal(s.run('cat /etc/shadow').status, 1);
  const r = s.run('sudo cat /etc/shadow');
  assert.equal(r.status, 0);
  assert.deepEqual(r.commands, ['sudo', 'cat']);
  // La redirection reste faite par eleve, comme sous Linux.
  assert.equal(s.run('sudo echo x > /etc/essai').status, 1);
  assert.equal(s.run('sudo -u root cat f').unsupported[0], 'option:sudo -u');
});

test('shell : limites du simulateur annoncées clairement', () => {
  const fr = sh('fr');
  const awk = fr.run('awk "{print}" f');
  assert.match(awk.output, /^trainux: awk : commande non disponible dans ce simulateur/);
  assert.equal(awk.status, 127);
  assert.deepEqual(awk.unsupported, ['command:awk']);
  // Une commande qui n'existe pas sous Linux garde le vrai message de bash.
  const typo = fr.run('lss');
  assert.equal(typo.output, 'bash: lss: command not found\n');
  assert.deepEqual(typo.unsupported, []);
  assert.match(fr.run('echo $(id)').output, /^trainux: substitution de commande/);
  assert.match(fr.run('cat --show-all f').output, /option « --show-all » non gérée/);
  assert.match(fr.run('./script.sh').output, /No such file or directory/);
  fr.run('echo x > script.sh');
  const script = fr.run('./script.sh');
  assert.match(script.output, /scripts et de programmes n'est pas gérée/);
  assert.equal(script.status, 126);
  assert.match(sh('en').run('vim f').output, /^trainux: vim: command not available in this simulator/);
  assert.equal(fr.run('echo "abc').output.startsWith('bash: '), true);
  assert.ok(fr.run('help').output.includes('echo'));
  assert.equal(fr.run('clear').clear, true);
});

test('shell : garde-fous (sortie, nombre de commandes, historique)', () => {
  const s = new Shell(createBaseSystem(), COMMANDS, 'fr', { ...DEFAULT_SHELL_LIMITS, maxOutput: 100, maxCommands: 5, maxGlob: 10, maxHistory: 3 });
  const big = s.run(`echo ${'x'.repeat(300)}`);
  assert.ok(big.output.length < 200);
  assert.match(big.output, /sortie tronquée/);
  const many = s.run('true;true;true;true;true;true;true');
  assert.match(many.output, /trop de commandes/);
  // Entrées hostiles : rien ne doit lever d'exception ni toucher autre chose que le simulateur.
  for (const line of ['\u0000', '$(rm -rf /)', '`reboot`', '__proto__=1; echo $__proto__', 'constructor', 'cat ../../../../etc/passwd', '> /dev/null', '2>&1', ';', '&&', '\\', '$', '${', '"$', 'echo ${}']) {
    const r = s.run(line);
    assert.equal(typeof r.status, 'number', line);
  }
  assert.equal(s.history.length, 3);
  assert.equal(s.run('constructor').output, 'bash: constructor: command not found\n');
});

test('shell : état repris entre deux lignes', () => {
  const a = sh();
  a.run('cd /tmp; export X=1; echo t > f');
  const b = new Shell(Vfs.fromJSON(JSON.parse(JSON.stringify(a.fs.toJSON()))), COMMANDS, 'fr', DEFAULT_SHELL_LIMITS, a.state());
  assert.equal(b.run('pwd; echo $X; cat f').output, '/tmp\n1\nt\n');
});
