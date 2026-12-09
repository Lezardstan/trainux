import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../src/shell/arith.js';
import { SCRIPT_COMMANDS } from '../src/shell/commands/script.js';
import { COMMANDS } from '../src/shell/commands/index.js';
import { parseScript } from '../src/shell/script-parser.js';
import { SCRIPT_SHELL_LIMITS, Shell } from '../src/shell/shell.js';
import { createBaseSystem, Vfs } from '../src/shell/vfs.js';

function sh(locale: 'fr' | 'en' = 'fr'): Shell {
  return new Shell(createBaseSystem(), SCRIPT_COMMANDS, locale, SCRIPT_SHELL_LIMITS, undefined, { scripting: true });
}
/** Exécute un script et retourne ce qui s'affiche. */
function run(source: string, args: string[] = []): string {
  return sh().runScript(source, args).output;
}

// --- Analyse ---------------------------------------------------------------------------------

test('script : analyse des constructions', () => {
  for (const src of [
    'if a; then b; elif c; then d; else e; fi',
    'for i in 1 2; do echo $i; done',
    'for ((i=0; i<3; i++)); do :; done',
    'while read -r l; do :; done < f',
    'until false; do break; done',
    'case $x in a|b) echo;; *) ;; esac',
    'f() { local x; }',
    'function g { :; }',
    '( cd /tmp ) && { echo; } > f 2>&1',
    'x=$(ls | wc -l); y=`id`; z=$((1+2))',
    '[[ -f a && $b =~ ^x(y|z)$ ]]',
    'a=(1 2 "3 4"); a+=(5); a[2]=x',
    'cat <<EOF\n$x\nEOF\necho fin',
    'echo ${x:-d} ${#x} ${x%%.*} ${x/a/b} ${x:1:2} ${a[@]} ${!a[@]}',
  ]) {
    assert.ok(parseScript(src).ok, src);
  }
});

test('script : erreurs de syntaxe avec numéro de ligne, constructions non gérées', () => {
  const r = parseScript('echo a\nif true; then\n  echo b\nfi fi');
  assert.ok(!r.ok && r.kind === 'syntax' && r.line === 4, JSON.stringify(r));
  const eof = parseScript('while true; do\necho');
  assert.ok(!eof.ok && eof.detail === 'syntax error: unexpected end of file');
  for (const [src, detail] of [['sleep 1 &', 'background'], ['diff <(ls) f', 'procsubst'], ['select x in a; do :; done', 'select']] as const) {
    const u = parseScript(src);
    assert.ok(!u.ok && u.kind === 'unsupported' && u.detail === detail, src);
  }
  for (const src of ['echo "abc', "echo 'x", 'then', 'fi', 'done', '(', 'echo ${', 'a && ', '| x', 'case x in', 'f() echo']) {
    const bad = parseScript(src);
    assert.ok(!bad.ok, src);
  }
  const deep = parseScript('$('.repeat(500));
  assert.ok(!deep.ok);
});

// --- Exécution ---------------------------------------------------------------------------------

test('script : variables, calcul, conditions, boucles', () => {
  assert.equal(run('x=3; echo $((x * 2 + 1)) $(( 2 ** 10 )) $(( 7 % 3 )) $(( x > 2 ? 1 : 0 ))'), '7 1024 1 1\n');
  assert.equal(run('if [ 3 -gt 2 ]; then echo oui; else echo non; fi'), 'oui\n');
  assert.equal(run('for i in 1 2 3; do echo -n "$i "; done; echo'), '1 2 3 \n');
  assert.equal(run('for ((i = 0; i < 3; i++)); do echo $i; done'), '0\n1\n2\n');
  assert.equal(run('n=0; while (( n < 5 )); do n=$((n + 1)); done; echo $n'), '5\n');
  assert.equal(run('k=0; until [ $k -ge 3 ]; do ((k++)); done; echo $k'), '3\n');
  assert.equal(run('for i in 1 2 3; do for j in a b; do [ $j = b ] && continue 2; echo $i$j; done; done'), '1a\n2a\n3a\n');
  assert.equal(run('for i in 1 2 3; do [ $i = 2 ] && break; echo $i; done'), '1\n');
  assert.equal(run('case "photo.JPG" in *.png|*.jpg) echo petit;; *.[Jj][Pp][Gg]) echo grand;; *) echo autre;; esac'), 'grand\n');
  assert.equal(run('[[ "abc123" =~ ^([a-z]+)([0-9]+)$ ]] && echo "${BASH_REMATCH[1]}-${BASH_REMATCH[2]}"'), 'abc-123\n');
  assert.equal(run('[[ $HOME == /home/* && ! -d /nope ]] && echo ok'), 'ok\n');
  assert.equal(run('test -f /etc/passwd && [ -d /tmp ] && [ ! -e /x ] && [ -z "" ] && [ abc != abd ] && echo ok'), 'ok\n');
  assert.equal(run('echo {1..3} a{b,c}d {c..a} {01..03}'), '1 2 3 abd acd c b a 01 02 03\n');
});

test('script : fonctions, local, return, récursivité', () => {
  assert.equal(run('f() { local x=loc; echo "$x $1 $#"; return 3; }; x=glob; f a b; echo "$? $x"'), 'loc a 2\n3 glob\n');
  assert.equal(run('fact() { if (( $1 <= 1 )); then echo 1; else echo $(( $1 * $(fact $(( $1 - 1 ))) )); fi; }; fact 6'), '720\n');
  const deep = run('f() { f; }; f; echo jamais');
  assert.match(deep, /maximum function nesting level/);
  assert.doesNotMatch(deep, /jamais/);
});

test('script : développements ${...}, tableaux, découpage', () => {
  const f = 'f=archive.tar.gz; ';
  assert.equal(run(`${f}echo \${f%.gz} \${f%%.*} \${f#*.} \${f##*.} \${f/tar/zip} \${f^^} \${#f} \${f:0:7}`), 'archive.tar archive tar.gz gz archive.zip.gz ARCHIVE.TAR.GZ 14 archive\n');
  assert.equal(run('echo "${u:-def} ${u-d2} ${u:=set} $u ${u:+alt}"'), 'def d2 set set alt\n');
  assert.equal(run('a=(un deux "trois quatre"); a+=(cinq); echo ${#a[@]} ${a[2]} ${a[-1]}; for x in "${a[@]}"; do echo "[$x]"; done'), '4 trois quatre cinq\n[un]\n[deux]\n[trois quatre]\n[cinq]\n');
  assert.equal(run('a=(x y z); unset "a[1]"; echo ${!a[@]}; n=a; r=n; echo ${!r}'), '0 2\na\n');
  assert.equal(run('v="a  b"; set -- $v; echo $#; set -- "$v"; echo $#'), '2\n1\n');
  assert.equal(run('s="a,b,,c"; IFS=, read -r p q r t <<< "$s"; echo "[$p][$q][$r][$t]"'), '[a][b][][c]\n');
  assert.equal(run('echo "$@" $# $1', ['x y', 'z']), 'x y z 2 x y\n');
  // Sans valeur, "$@" et "${t[@]}" ne donnent aucun mot (mais "" en donne un).
  assert.equal(run('f() { echo $#; }; f "$@"; f "$@"""; f "a$@"; f ""; for x in "$@"; do echo boucle; done'), '0\n1\n1\n1\n');
  assert.equal(run('p=(1 2); p=("${p[@]:0:0}"); echo ${#p[@]}; v=(); w=("${v[@]}"); echo ${#w[@]}'), '0\n0\n');
});

test('script : une commande dans « while read » ne vide pas l\'entrée de la boucle', () => {
  const lines = 'printf "a\\nb\\nc\\n" > ~/l; ';
  assert.equal(run(`${lines}while read -r n; do sudo useradd "u$n"; echo $n; done < ~/l`), 'a\nb\nc\n');
  assert.equal(run(`${lines}sudo useradd -m x; while read -r n; do sudo userdel -r x 2> /dev/null; echo $n; done < ~/l`), 'a\nb\nc\n');
  assert.equal(run(`${lines}while read -r n; do head -1 /etc/hostname > /dev/null; grep -s z /etc/hostname; echo $n; done < ~/l`), 'a\nb\nc\n');
  // Une commande qui lit vraiment l'entrée la consomme toujours, comme sous bash.
  assert.equal(run(`${lines}while read -r n; do echo $n; sudo cat > /dev/null; done < ~/l`), 'a\n');
});

test('script : substitution, redirections, documents en ligne, tubes', () => {
  assert.equal(run('x=$(echo a; echo b); y=`echo c`; echo "$x" $y "$(echo $(echo d))"'), 'a\nb c d\n');
  assert.equal(run('{ echo out; echo err >&2; } > /tmp/o 2>/dev/null; cat /tmp/o'), 'out\n');
  assert.equal(run('ls /nope 2>&1 | wc -l'), '1\n');
  assert.equal(run('echo a &> /tmp/b; cat /tmp/b'), 'a\n');
  assert.equal(run('n=x; cat <<EOF\nn=$n\nEOF\ncat <<\'EOF\'\nn=$n\nEOF'), 'n=x\nn=$n\n');
  assert.equal(run('cat <<-FIN\n\tindenté\n\tFIN'), 'indenté\n');
  assert.equal(run('tr a-z A-Z <<< "bonjour"'), 'BONJOUR\n');
  // Un tube tourne dans un sous-shell : la variable n'est pas modifiée.
  assert.equal(run('c=0; printf "a\\nb\\n" | while read -r l; do c=9; done; echo $c'), '0\n');
  assert.equal(run('printf "a:1\\nb:2\\n" > /tmp/f; while IFS=: read -r k v; do echo "$v$k"; done < /tmp/f'), '1a\n2b\n');
  assert.equal(run('( cd /tmp; z=1 ); echo "$PWD ${z:-vide}"'), '/home/eleve vide\n');
});

test('script : printf, read, mapfile, seq, let, declare', () => {
  assert.equal(run('printf "%-5s|%5s|%05d|%.2f|%x|%%\\n" ab cd 42 3.14159 255'), 'ab   |   cd|00042|3.14|ff|%\n');
  assert.equal(run('printf "%s\\n" a b c'), 'a\nb\nc\n');
  assert.equal(run('printf -v v "%03d" 7; echo $v'), '007\n');
  assert.equal(run('read -r -a t <<< "un deux trois"; echo ${t[2]} ${#t[@]}'), 'trois 3\n');
  assert.equal(run('printf "l1\\nl2\\n" > /tmp/l; mapfile -t L < /tmp/l; echo ${L[1]} ${#L[@]}'), 'l2 2\n');
  assert.equal(run('seq 3; seq -s, 2 2 6'), '1\n2\n3\n2,4,6\n');
  assert.equal(run('let "a = 5 * 2"; echo $a'), '10\n');
  const ro = sh().runScript('declare -r C=1\nC=2\necho jamais');
  assert.equal(ro.output, 'script.sh: line 2: C: readonly variable\n');
  assert.equal(ro.status, 1);
});

test('script : exit, set -e, set -u, set -x, codes de sortie', () => {
  const r = sh().runScript('echo a\nexit 4\necho b');
  assert.equal(r.output, 'a\n');
  assert.equal(r.status, 4);
  assert.equal(run('set -e; echo a; false; echo b'), 'a\n');
  assert.equal(run('set -e; false || true; if false; then :; fi; ! false; echo survit'), 'survit\n');
  assert.equal(run('set -u\necho $absente\necho non'), 'script.sh: line 2: absente: unbound variable\n');
  assert.equal(run('set -x; echo hi'), '+ echo hi\nhi\n');
  assert.equal(run('x=${y:?manquant}; echo non'), 'script.sh: line 1: y: manquant\n');
  assert.equal(run('commande_inconnue\necho $?'), 'script.sh: line 1: commande_inconnue: command not found\n127\n');
  assert.equal(run('echo $(( 1 / 0 )); echo suite'), 'script.sh: line 1: 1 / 0 : division by 0 (error token is "0")\nsuite\n');
});

test('script : fichiers scripts (./x.sh, bash, source), droits', () => {
  const s = sh();
  const prep = 'printf \'#!/bin/bash\\necho "s $1 $#"\\nexit 7\\n\' > /tmp/s.sh; ';
  assert.equal(s.runScript(`${prep}/tmp/s.sh a; echo $?`).output, 'script.sh: line 1: /tmp/s.sh: Permission denied\n126\n');
  assert.equal(s.runScript('chmod +x /tmp/s.sh; /tmp/s.sh a b; echo $?; bash /tmp/s.sh z; echo $?').output, 's a 2\n7\ns z 1\n7\n');
  assert.equal(s.runScript('source /tmp/s.sh q; echo jamais').output, 's q 1\n');
  assert.equal(s.runScript('printf "#!/usr/bin/python3\\nprint(1)\\n" > /tmp/p; chmod +x /tmp/p; /tmp/p').output, 'trainux: /tmp/p : interpréteur « /usr/bin/python3 » non géré (seul bash est simulé)\n');
});

test('script : garde-fous (boucle infinie, sortie, accolades, calcul)', () => {
  const loop = sh().runScript('while true; do :; done; echo jamais');
  assert.match(loop.output, /trop d'étapes/);
  assert.equal(loop.status, 1);
  assert.ok(loop.unsupported.includes('limit:steps'));
  assert.match(run('yes() { while :; do echo yyyyyyyyyyyyyyyy; done; }; yes'), /sortie tronquée|trop d'étapes/);
  assert.match(run('echo {1..5000}'), /Argument list too long/);
  for (const src of ['$((', '${', '`', 'echo $((1+))', 'x=(', 'a[', '[[ ]]', '((', 'case', ':(){ :|:& };:', '$(echo $(echo $(echo)))', '\u0000', 'echo ${x/', 'f() { f | f; }; f']) {
    const r = sh().runScript(src);
    assert.equal(typeof r.status, 'number', src);
    assert.doesNotMatch(r.output, /internal error|undefined|\[object|NaN/, src);
  }
});

test('script : calcul entier sur 64 bits', () => {
  const vars = new Map<string, string>([['x', '5'], ['e', 'x*2']]);
  const scope = { get: (n: string) => vars.get(n) ?? '', set: (n: string, v: string) => void vars.set(n, v) };
  assert.equal(evaluate('x + e', scope), 15n);
  assert.equal(evaluate('2**63', scope), -9223372036854775808n);
  assert.equal(evaluate('y = x++ + ++x', scope), 12n);
  assert.equal(vars.get('x'), '7');
  assert.equal(evaluate('0x1f + 010 + 2#101', scope), 44n);
  assert.equal(evaluate('0 && 1/0', scope), 0n);
  assert.throws(() => evaluate('1/0', scope));
  assert.throws(() => evaluate('08', scope));
});

test('script : terminal en mode script (état gardé entre deux lignes)', () => {
  const a = sh();
  a.run('hi() { echo "hi $1"; }; arr=(x y)');
  const b = new Shell(Vfs.fromJSON(JSON.parse(JSON.stringify(a.fs.toJSON()))), SCRIPT_COMMANDS, 'fr', SCRIPT_SHELL_LIMITS, JSON.parse(JSON.stringify(a.state())), { scripting: true });
  assert.equal(b.run('hi there; echo ${arr[1]}').output, 'hi there\ny\n');
  const exit = b.run('exit 2');
  assert.equal(exit.exit, true);
  assert.equal(b.run('(exit 3); echo $?').output, '3\n');
  // Le mode habituel reste inchangé : pas de boucles.
  const classic = new Shell(createBaseSystem(), COMMANDS, 'fr');
  assert.match(classic.run('for i in 1; do :; done').output, /non géré/);
});
