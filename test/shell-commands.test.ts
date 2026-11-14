import assert from 'node:assert/strict';
import { test } from 'node:test';
import { COMMANDS } from '../src/shell/commands/index.js';
import { applyMode } from '../src/shell/commands/accounts.js';
import { DEFAULT_SHELL_LIMITS, Shell } from '../src/shell/shell.js';
import { createBaseSystem, Vfs } from '../src/shell/vfs.js';

function sh(locale: 'fr' | 'en' = 'fr'): Shell {
  return new Shell(createBaseSystem(), COMMANDS, locale);
}
/** Exécute une ligne et retourne ce qui s'affiche. */
function out(s: Shell, line: string): string {
  return s.run(line).output;
}
const FRUITS = 'echo -e "pomme 3\\npoire 10\\nkiwi 2\\npomme 3" > f';

// --- Fichiers ------------------------------------------------------------------------------

test('commandes : ls', () => {
  const s = sh();
  out(s, 'mkdir d; echo abc > f; touch .cache; ln -s f lien');
  assert.equal(out(s, 'ls'), 'd  f  lien\n');
  assert.equal(out(s, 'ls -a'), '.  ..  .cache  d  f  lien\n');
  assert.equal(out(s, 'ls -A | cat'), '.cache\nd\nf\nlien\n'); // dans un tube : un nom par ligne
  assert.equal(out(s, 'ls -1r'), 'lien\nf\nd\n');
  const long = out(s, 'ls -l');
  assert.match(long, /^total 12\ndrwxr-xr-x 2 eleve eleve 4096 Nov +\d+ \d\d:\d\d d\n-rw-r--r-- 1 eleve eleve +4 .* f\nlrwxrwxrwx 1 eleve eleve +1 .* lien -> f\n$/);
  assert.match(out(s, 'ls -ld /tmp /etc/shadow'), /^---------- 1 root root .* \/etc\/shadow\ndrwxrwxrwt \d+ root root 4096 .* \/tmp\n$/);
  assert.match(out(s, 'ls -lh /etc/passwd'), /^-rw-r--r-- 1 root root +\d+ /);
  assert.equal(out(s, 'ls absent'), "ls: cannot access 'absent': No such file or directory\n");
  assert.equal(s.run('ls absent').status, 2);
  assert.equal(out(s, 'ls /root'), "ls: cannot open directory '/root': Permission denied\n");
  assert.equal(out(s, 'sudo ls /root'), '');
  assert.equal(out(s, 'ls f d'), 'f\n\nd:\n');
  out(s, 'mkdir -p d/e; touch d/e/x');
  assert.equal(out(s, 'ls -R d'), 'd:\ne\n\nd/e:\nx\n');
  assert.match(out(s, 'ls --color'), /option « --color » non gérée/);
  out(s, 'echo aaaaaaaaaaaaaaaa > gros');
  assert.equal(out(s, 'ls -S | head -1'), 'd\n');
  assert.equal(out(s, 'ls -t | head -1'), 'gros\n');
});

test('commandes : créer, copier, déplacer, supprimer', () => {
  const s = sh();
  assert.equal(out(s, 'mkdir a/b'), "mkdir: cannot create directory 'a/b': No such file or directory\n");
  assert.equal(out(s, 'mkdir -pv a/b'), "mkdir: created directory 'a'\nmkdir: created directory 'a/b'\n");
  assert.equal(out(s, 'mkdir a'), "mkdir: cannot create directory 'a': File exists\n");
  assert.equal(out(s, 'mkdir -p a/b; mkdir -m 700 secret; stat -c %a secret'), '700\n');
  assert.equal(out(s, 'mkdir /etc/x'), "mkdir: cannot create directory '/etc/x': Permission denied\n");
  assert.equal(out(s, 'touch a/f1 a/b/f2; touch -c absent; ls absent 2> /dev/null; echo $?'), '2\n');
  assert.equal(out(s, 'touch /etc/x'), "touch: cannot touch '/etc/x': Permission denied\n");
  assert.equal(out(s, 'rmdir a'), "rmdir: failed to remove 'a': Directory not empty\n");
  assert.equal(out(s, 'rm a'), "rm: cannot remove 'a': Is a directory\n");
  assert.equal(out(s, 'rm absent'), "rm: cannot remove 'absent': No such file or directory\n");
  assert.equal(out(s, 'rm -f absent; echo $?'), '0\n');

  assert.equal(out(s, 'echo un > a/f1; cp a/f1 copie; cat copie'), 'un\n');
  assert.equal(out(s, 'cp a z'), "cp: -r not specified; omitting directory 'a'\n");
  assert.equal(out(s, 'cp -r a z; ls z z/b'), 'z:\nb  f1\n\nz/b:\nf2\n');
  assert.equal(out(s, 'cp -r a a/dedans'), "cp: cannot copy a directory, 'a', into itself, 'a/dedans'\n");
  assert.equal(out(s, 'cp copie copie'), "cp: 'copie' and 'copie' are the same file\n");
  assert.equal(out(s, 'cp copie a/f1 z; ls z'), 'b  copie  f1\n');
  assert.equal(out(s, 'cp copie a/f1 absent'), "cp: target 'absent' is not a directory\n");
  assert.equal(out(s, 'cp'), 'cp: missing file operand\n');
  assert.equal(out(s, 'chmod 750 copie; cp copie c2; stat -c %a c2'), '750\n');
  assert.equal(out(s, 'cp /etc/shadow x'), "cp: cannot copy '/etc/shadow' to 'x': Permission denied\n");

  assert.equal(out(s, 'mv copie nouveau; ls'), 'a  c2  nouveau  secret  z\n');
  assert.equal(out(s, 'mv nouveau c2 secret; ls secret'), 'c2  nouveau\n');
  assert.equal(out(s, 'mv absent x'), "mv: cannot stat 'absent': No such file or directory\n");
  assert.equal(out(s, 'mv a a/b/c'), "mv: cannot move 'a' to 'a/b/c': Invalid argument\n");
  assert.equal(out(s, 'mv /etc/hosts .'), "mv: cannot move '/etc/hosts' to './hosts': Permission denied\n");

  assert.equal(out(s, 'rm -rv z | tail -1'), "removed directory 'z'\n");
  assert.equal(out(s, 'rm -r a secret; ls'), '');
  assert.equal(out(s, 'rm -rf /etc/hosts; ls /etc/hosts'), "rm: cannot remove '/etc/hosts': Permission denied\n/etc/hosts\n");
});

test('commandes : rm protège la racine et le note', () => {
  const s = sh();
  const r = s.run('rm -rf /');
  assert.match(r.output, /it is dangerous to operate recursively/);
  assert.deepEqual(r.unsupported, ['danger:rm-root']);
  const forced = s.run('sudo rm -rf --no-preserve-root /');
  assert.match(forced.output, /la suppression de \/ est refusée par le simulateur/);
  assert.equal(out(s, 'ls /'), 'bin  dev  etc  home  opt  root  tmp  usr  var\n');
  // « rm -rf /* » en tant que joueur : chaque entrée résiste.
  assert.equal(s.run('rm -rf /*').status, 1);
  assert.equal(out(s, 'ls / | wc -l'), '9\n');
});

test('commandes : liens, stat, file, basename, dirname', () => {
  const s = sh();
  out(s, 'echo texte > f; ln -s f lien; ln f dur; mkdir d');
  assert.equal(out(s, 'cat lien dur'), 'texte\ntexte\n');
  assert.equal(out(s, 'stat -c "%h %s %F" f'), '2 6 regular file\n');
  assert.equal(out(s, 'stat -c "%F %N" lien'), 'symbolic link %N\n');
  assert.equal(out(s, 'ln d dur2'), "ln: failed to create hard link 'dur2': hard link not allowed for directory\n");
  assert.equal(out(s, 'ln -s f lien'), "ln: failed to create symbolic link 'lien': File exists\n");
  assert.equal(out(s, 'ln -sf /etc/hosts lien; cat lien | wc -l'), '2\n');
  assert.equal(out(s, 'ln -s /etc/hostname d; ls d'), 'hostname\n');
  assert.match(out(s, 'stat f'), /^ {2}File: f\n {2}Size: 6 .*regular file\n.*Links: 2\nAccess: \(0644\/-rw-r--r--\) {2}Uid: \( 1000\/ {3}eleve\)/);
  assert.equal(out(s, 'stat absent'), "stat: cannot statx 'absent': No such file or directory\n");
  out(s, 'touch vide; echo "#!/bin/bash" > s.sh; echo é > u; ln -s nulle casse');
  assert.equal(out(s, 'file f vide s.sh u d lien casse /dev/null /etc/shadow absent'), [
    'f: ASCII text', 'vide: empty', 's.sh: Bourne-Again shell script, ASCII text executable', 'u: Unicode text, UTF-8 text', 'd: directory',
    'lien: symbolic link to /etc/hosts', 'casse: broken symbolic link to nulle', '/dev/null: character special (1/3)',
    '/etc/shadow: regular file, no read permission', "absent: cannot open `absent' (No such file or directory)", '',
  ].join('\n'));
  assert.equal(out(s, 'basename /a/b/c.txt; basename /a/b/c.txt .txt; dirname /a/b/c.txt; dirname f; dirname /f'), 'c.txt\nc\n/a/b\n.\n/\n');
});

test('commandes : find', () => {
  const s = sh();
  out(s, 'mkdir -p a/b; touch a/x.txt a/b/y.TXT a/b/z.log; echo 123456 > a/gros; chmod 600 a/gros; ln -s x.txt a/lien');
  assert.equal(out(s, 'find a'), 'a\na/b\na/b/y.TXT\na/b/z.log\na/gros\na/lien\na/x.txt\n');
  assert.equal(out(s, 'find a -name "*.txt"'), 'a/x.txt\n');
  assert.equal(out(s, 'find a -iname "*.txt"'), 'a/b/y.TXT\na/x.txt\n');
  assert.equal(out(s, 'find a -type d'), 'a\na/b\n');
  assert.equal(out(s, 'find a -type l'), 'a/lien\n');
  assert.equal(out(s, 'find a -maxdepth 1 -type f'), 'a/gros\na/x.txt\n');
  assert.equal(out(s, 'find a -mindepth 2'), 'a/b/y.TXT\na/b/z.log\n');
  assert.equal(out(s, 'find a -type f -size +5c'), 'a/gros\n');
  assert.equal(out(s, 'find a -type f -empty | wc -l'), '3\n');
  assert.equal(out(s, 'find a -perm 600'), 'a/gros\n');
  assert.equal(out(s, 'find a -type f -perm -400 | wc -l'), '4\n');
  assert.equal(out(s, 'find /etc -maxdepth 1 -user root -name "host*"'), '/etc/hostname\n/etc/hosts\n');
  assert.equal(out(s, 'find a -newer a/x.txt -type f'), 'a/b/y.TXT\na/b/z.log\na/gros\n');
  assert.equal(out(s, 'cd a; find . -name "*.log"; cd ..'), './b/z.log\n');
  assert.equal(out(s, 'find a -name "*.log" -delete; find a -name "*.log"'), '');
  assert.equal(out(s, 'find a/b -delete; ls a'), 'gros  lien  x.txt\n'); // le dossier de départ est supprimé aussi
  assert.equal(out(s, 'cd a; find . -delete; cd ..; ls -a a'), '.  ..\n'); // sauf « . »
  assert.equal(out(s, 'find absent'), "find: 'absent': No such file or directory\n");
  assert.match(out(s, 'find a -exec rm {} ;'), /option « -exec » non gérée/);
  assert.match(out(s, 'find a -name'), /missing argument/);
  assert.equal(s.run('find /root').status, 1);
});

// --- Texte ---------------------------------------------------------------------------------

test('commandes : head, tail, wc', () => {
  const s = sh();
  out(s, 'echo -e "1\\n2\\n3\\n4\\n5\\n6\\n7\\n8\\n9\\n10\\n11\\n12" > n');
  assert.equal(out(s, 'head n | wc -l'), '10\n');
  assert.equal(out(s, 'head -n 2 n; head -3 n | tail -1; head -n -10 n'), '1\n2\n3\n1\n2\n');
  assert.equal(out(s, 'tail -n 2 n; tail -1 n; tail -n +11 n'), '11\n12\n12\n11\n12\n');
  assert.equal(out(s, 'head -c 3 n; tail -c 3 n'), '1\n212\n');
  assert.equal(out(s, 'head -n 1 n /etc/hostname'), '==> n <==\n1\n\n==> /etc/hostname <==\ntrainux\n');
  assert.equal(out(s, 'head -n x n'), "head: invalid number of lines: 'x'\n");
  assert.match(out(s, 'tail -f n'), /option « -f » non gérée/);
  assert.equal(out(s, 'head absent'), 'head: absent: No such file or directory\n');
  assert.equal(out(s, 'wc -l n; wc -l < n; echo "a b  c" | wc -w; echo abc | wc -c'), '12 n\n12\n3\n4\n');
  assert.equal(out(s, 'wc n'), '12 12 27 n\n');
  assert.equal(out(s, 'wc -l n /etc/hostname'), '12 n\n 1 /etc/hostname\n13 total\n');
  assert.equal(out(s, 'echo a | wc'), '      1       1       2\n');
});

test('commandes : sort, uniq, cut, tr', () => {
  const s = sh();
  out(s, FRUITS);
  assert.equal(out(s, 'sort f'), 'kiwi 2\npoire 10\npomme 3\npomme 3\n');
  assert.equal(out(s, 'sort -r f | head -1; sort -u f | wc -l'), 'pomme 3\n3\n');
  assert.equal(out(s, 'sort -k2 -n f | head -2'), 'kiwi 2\npomme 3\n');
  assert.equal(out(s, 'sort -k2 f | head -1; sort -t" " -k2n -r f | head -1'), 'poire 10\npoire 10\n');
  assert.equal(out(s, 'echo -e "b\\nA\\na\\nB" | sort; echo -e "b\\nA\\nB" | sort -f'), 'A\nB\na\nb\nA\nB\nb\n');
  assert.equal(out(s, 'sort -k0 f'), 'trainux: sort : option « -k 0 » non gérée par ce simulateur\n');
  assert.equal(out(s, 'sort f | uniq'), 'kiwi 2\npoire 10\npomme 3\n');
  assert.equal(out(s, 'sort f | uniq -c'), '      1 kiwi 2\n      1 poire 10\n      2 pomme 3\n');
  assert.equal(out(s, 'sort f | uniq -d; sort f | uniq -u | wc -l; echo -e "a\\nA" | uniq -i'), 'pomme 3\n2\na\n');
  assert.equal(out(s, 'uniq f | wc -l'), '4\n'); // lignes identiques non consécutives : gardées

  assert.equal(out(s, 'cut -d" " -f1 f | head -2'), 'pomme\npoire\n');
  assert.equal(out(s, 'cut -d: -f1,3 /etc/passwd'), 'root:0\neleve:1000\n');
  assert.equal(out(s, 'echo a:b:c:d | cut -d: -f2-; echo a:b:c:d | cut -d: -f-2; echo abcdef | cut -c2-4,6'), 'b:c:d\na:b\nbcdf\n');
  assert.equal(out(s, 'echo sans | cut -d: -f2; echo sans | cut -s -d: -f2'), 'sans\n');
  assert.equal(out(s, 'cut -f0 f'), "cut: invalid field value '0'\n");
  assert.equal(out(s, 'cut f'), 'cut: you must specify a list of bytes, characters, or fields\n');

  assert.equal(out(s, 'echo Bonjour | tr a-z A-Z; echo Bonjour | tr "[:upper:]" "[:lower:]"'), 'BONJOUR\nbonjour\n');
  assert.equal(out(s, 'echo "a  b   c" | tr -s " "; echo a1b22 | tr -d 0-9; echo a,b | tr , "\\n"'), 'a b c\nab\na\nb\n');
  assert.equal(out(s, 'echo "ab-12" | tr -cd "[:alnum:]"; echo; echo aabbcc | tr -s ab xy'), 'ab12\nxycc\n');
  assert.equal(out(s, 'echo a | tr a'), "tr: missing operand after 'a'\n");
  assert.equal(out(s, 'echo a | tr "[:nimp:]" x'), 'tr: invalid set\n');
});

test('commandes : grep', () => {
  const s = sh();
  out(s, `${FRUITS}; mkdir d; echo "Pomme verte" > d/g; echo rien > d/h`);
  assert.equal(out(s, 'grep pomme f'), 'pomme 3\npomme 3\n');
  assert.equal(out(s, 'grep -n "^p" f'), '1:pomme 3\n2:poire 10\n4:pomme 3\n');
  assert.equal(out(s, 'grep -c pomme f; grep -vc pomme f; grep -i POIRE f'), '2\n2\npoire 10\n');
  assert.equal(out(s, 'grep -E "(kiwi|poire) [0-9]+$" f | wc -l; grep "kiwi\\|poire" f | wc -l'), '2\n2\n');
  assert.equal(out(s, 'grep -o "[0-9]*" f | sort -n | tail -1; grep -w pom f; grep -x "kiwi 2" f'), '10\nkiwi 2\n');
  assert.equal(out(s, 'grep -F "." f; echo "a.b" | grep -F .'), 'a.b\n');
  assert.equal(out(s, 'grep -ri pomme d f'), 'd/g:Pomme verte\nf:pomme 3\nf:pomme 3\n');
  assert.equal(out(s, 'grep -rl rien .; grep -l pomme f d/h; grep -h kiwi f d/g; grep -H kiwi f'), './d/h\nf\nkiwi 2\nf:kiwi 2\n');
  assert.equal(out(s, 'grep -m1 pomme f; grep -e kiwi -e poire f'), 'pomme 3\npoire 10\nkiwi 2\n');
  assert.equal(out(s, 'cat f | grep -q kiwi && echo oui; grep -q absent f || echo non'), 'oui\nnon\n');
  assert.equal(s.run('grep absent f').status, 1);
  assert.equal(out(s, 'grep x absent'), 'grep: absent: No such file or directory\n');
  assert.equal(s.run('grep x absent').status, 2);
  assert.equal(out(s, 'grep -s x absent'), '');
  assert.equal(out(s, 'grep x d'), 'grep: d: Is a directory\n');
  assert.equal(out(s, 'grep "[a" f'), 'grep: Unmatched [, [^, [:, [., or [=\n');
  assert.equal(out(s, 'grep'), 'Usage: grep [OPTION]... PATTERNS [FILE]...\n');
  assert.match(out(s, 'grep -A2 x f'), /option « -A » non gérée/);
  assert.equal(out(s, 'grep --color=auto kiwi f'), 'kiwi 2\n');
  assert.equal(out(s, 'grep root /etc/shadow'), 'grep: /etc/shadow: Permission denied\n');
  // Motif explosif : arrêté, annoncé, et la session continue.
  const r = s.run(`echo ${'a'.repeat(40)}b | grep -E "(a+)+$"`);
  assert.match(r.output, /expression régulière trop coûteuse/);
  assert.deepEqual(r.unsupported, ['regex:grep']);
  assert.equal(out(s, 'echo ok'), 'ok\n');
});

test('commandes : sed', () => {
  const s = sh();
  out(s, FRUITS);
  assert.equal(out(s, 'sed s/pomme/POMME/ f | head -1; echo aaa | sed s/a/b/; echo aaa | sed s/a/b/g; echo aaa | sed s/a/b/2'), 'POMME 3\nbaa\nbbb\naba\n');
  assert.equal(out(s, "sed -n '2,3p' f; sed -n '$p' f; sed -n '/kiwi/p' f"), 'poire 10\nkiwi 2\npomme 3\nkiwi 2\n');
  assert.equal(out(s, "sed '/pomme/d' f; sed '1d;$d' f; sed '2,$d' f"), 'poire 10\nkiwi 2\npoire 10\nkiwi 2\npomme 3\n');
  assert.equal(out(s, "sed '/poire/,/kiwi/d' f | wc -l; sed '2!d' f; sed 2q f | wc -l"), '2\npoire 10\n2\n');
  assert.equal(out(s, "sed 's/\\(p[a-z]*\\) \\([0-9]*\\)/\\2 \\1/' f | head -1; sed -E 's/([a-z]+) ([0-9]+)/\\2:\\1/' f | tail -1"), '3 pomme\n3:pomme\n');
  assert.equal(out(s, "echo chemin | sed 's/.*/[&]/'; echo /usr/bin | sed 's#/usr#/opt#'; echo a/b | sed 's/\\//-/'"), '[chemin]\n/opt/bin\na-b\n');
  assert.equal(out(s, "echo Abc | sed 's/abc/x/I'; echo abc | sed 'y/abc/xyz/'; echo abc | sed -n 's/b/B/p'; echo abc | sed 's/x*/-/g'"), 'x\nxyz\naBc\n-a-b-c-\n');
  assert.equal(out(s, "sed -e 's/pomme/p/' -e 's/p /P /' f | head -1; sed -n '/kiwi/=' f"), 'P 3\n3\n');
  assert.equal(out(s, "echo -e 'a\\nb' | sed '1a apres'; echo a | sed 'i avant'; echo -e 'a\\nb' | sed '2c change'"), 'a\napres\nb\navant\na\na\nchange\n');
  assert.equal(out(s, "sed -i 's/kiwi/KIWI/' f; grep -c KIWI f; sed -i s/x/y/"), '1\nsed: no input files\n');
  assert.equal(out(s, "sed -i s/a/b/ /etc/hosts"), "sed: can't read /etc/hosts: Permission denied\n");
  assert.equal(out(s, "sed 's/a/b' f"), 'sed: -e expression #1: unterminated command\n');
  assert.equal(out(s, "sed 's/[a/b/' f"), 'sed: -e expression #1: Unmatched [, [^, [:, [., or [=\n');
  assert.match(out(s, "sed 'N;P' f"), /non gérée par ce simulateur/);
  assert.equal(out(s, 'sed'), 'Usage: sed [OPTION]... {script-only-if-no-other-script} [input-file]...\n');
  assert.equal(out(s, 'sed p absent'), 'sed: absent: No such file or directory\n');
});

test('commandes : tee, xargs', () => {
  const s = sh();
  assert.equal(out(s, 'echo a | tee x y; cat x y; echo b | tee -a x > /dev/null; cat x'), 'a\na\na\na\nb\n');
  assert.equal(out(s, 'echo z | tee /etc/x'), 'tee: /etc/x: Permission denied\nz\n');
  assert.equal(out(s, 'echo z | sudo tee /etc/x > /dev/null; cat /etc/x'), 'z\n');
  assert.equal(out(s, 'echo x y | xargs rm; ls'), '');
  assert.equal(out(s, 'echo a b c | xargs; echo a b c | xargs -n 2 echo -'), 'a b c\n- a b\n- c\n');
  assert.equal(out(s, 'echo a | xargs inconnue'), 'bash: inconnue: command not found\n');
  assert.equal(out(s, 'touch t1 t2; ls | xargs wc -l | tail -1'), '0 total\n');
  assert.match(out(s, 'echo a | xargs -I{} echo {}'), /option « -I\{\} » non gérée/);
});

// --- Droits et comptes -------------------------------------------------------------------------

test('commandes : chmod', () => {
  assert.equal(applyMode('644', 0, false), 0o644);
  assert.equal(applyMode('u+x', 0o644, false), 0o744);
  assert.equal(applyMode('go-r', 0o644, false), 0o600);
  assert.equal(applyMode('a=r', 0o777, false), 0o444);
  assert.equal(applyMode('+x', 0o644, false), 0o755);
  assert.equal(applyMode('u=rwx,g=rx,o=', 0, false), 0o750);
  assert.equal(applyMode('a+X', 0o644, false), 0o644);
  assert.equal(applyMode('a+X', 0o644, true), 0o755);
  assert.equal(applyMode('u+s,g+s,+t', 0o755, true), 0o7755);
  assert.equal(applyMode('g-s', 0o2755, true), 0o755);
  assert.equal(applyMode('888', 0, false), null);
  assert.equal(applyMode('u+z', 0, false), null);

  const s = sh();
  out(s, 'mkdir -p d/e; touch f d/x d/e/y');
  assert.equal(out(s, 'chmod 640 f; stat -c %A f; chmod -w f; stat -c %a f; chmod u+x,o+r f; stat -c %a f'), '-rw-r-----\n440\n544\n');
  assert.equal(out(s, 'chmod -R go-rwx d; stat -c %a d d/x d/e/y'), '700\n600\n600\n');
  assert.equal(out(s, 'chmod 4755 f; ls -l f | cut -c1-10; chmod 1777 d; ls -ld d | cut -c1-10'), '-rwsr-xr-x\ndrwxrwxrwt\n');
  assert.equal(out(s, 'chmod zz f'), "chmod: invalid mode: 'zz'\n");
  assert.equal(out(s, 'chmod 644'), "chmod: missing operand after '644'\n");
  assert.equal(out(s, 'chmod 644 absent'), "chmod: cannot access 'absent': No such file or directory\n");
  assert.equal(out(s, 'chmod 777 /etc/passwd'), "chmod: changing permissions of '/etc/passwd': Operation not permitted\n");
  // Les droits sont réellement appliqués.
  assert.equal(out(s, 'echo x > g; chmod 000 g; cat g'), 'cat: g: Permission denied\n');
  assert.equal(out(s, 'chmod u+r g; cat g; echo y >> g'), 'x\nbash: g: Permission denied\n');
  assert.equal(out(s, 'chmod 600 d; ls d; cd d'), "ls: cannot access 'd/e': Permission denied\nls: cannot access 'd/x': Permission denied\nbash: cd: d: Permission denied\n");
});

test('commandes : chown, chgrp, id, groups', () => {
  const s = sh();
  out(s, 'touch f; mkdir -p d/e');
  assert.equal(out(s, 'chown root f'), "chown: changing ownership of 'f': Operation not permitted\n");
  assert.equal(out(s, 'sudo chown root:root f; stat -c %U:%G f'), 'root:root\n');
  assert.equal(out(s, 'sudo chown eleve f; sudo chown :wheel f; stat -c %U:%G f'), 'eleve:wheel\n');
  assert.equal(out(s, 'chgrp eleve f; chgrp wheel f; stat -c %G f'), 'wheel\n'); // membre des deux groupes
  assert.equal(out(s, 'chgrp root f'), "chgrp: changing group of 'f': Operation not permitted\n");
  assert.equal(out(s, 'chown inconnu f; chown eleve:inconnu f; chgrp inconnu f'), "chown: invalid user: 'inconnu'\nchown: invalid group: 'eleve:inconnu'\nchgrp: invalid group: 'inconnu'\n");
  assert.equal(out(s, 'sudo chown -R root:wheel d; stat -c %U:%G d/e'), 'root:wheel\n');
  assert.equal(out(s, 'chown eleve'), "chown: missing operand after 'eleve'\n");
  assert.equal(out(s, 'id'), 'uid=1000(eleve) gid=1000(eleve) groups=1000(eleve),10(wheel)\n');
  assert.equal(out(s, 'id -u; id -un; id -g; id -Gn; sudo id -u; sudo whoami; whoami'), '1000\neleve\n1000\neleve wheel\n0\nroot\neleve\n');
  assert.equal(out(s, 'id root; id personne'), "uid=0(root) gid=0(root) groups=0(root)\nid: 'personne': no such user\n");
  assert.equal(out(s, 'groups; groups root'), 'eleve wheel\nroot : root\n');
});

test('commandes : comptes et groupes', () => {
  const s = sh();
  assert.match(out(s, 'useradd bob'), /^useradd: Permission denied\./);
  assert.equal(out(s, 'sudo useradd bob; id bob; grep bob /etc/passwd; ls -ld /home/bob | cut -d" " -f1,3,4'), 'uid=1001(bob) gid=1001(bob) groups=1001(bob)\nbob:x:1001:1001::/home/bob:/bin/bash\ndrwx------ bob bob\n');
  assert.equal(out(s, 'sudo grep bob /etc/shadow; grep bob /etc/group'), 'bob:!!::0:99999:7:::\nbob:x:1001:\n');
  assert.equal(s.run('sudo useradd bob').status, 9);
  assert.equal(out(s, 'sudo useradd Bob'), "useradd: invalid user name 'Bob': use --badname to ignore\n");
  assert.equal(out(s, 'sudo useradd -g nulle x; sudo useradd -G nulle x'), "useradd: group 'nulle' does not exist\nuseradd: group 'nulle' does not exist\n");
  assert.equal(out(s, 'sudo groupadd dev; sudo groupadd -g 2000 ops; grep -E "dev|ops" /etc/group'), 'dev:x:1002:\nops:x:2000:\n');
  assert.equal(out(s, 'sudo useradd -M -s /sbin/nologin -g dev -G ops,wheel -u 1500 svc; id svc; ls /home; grep svc /etc/passwd'), 'uid=1500(svc) gid=1002(dev) groups=1002(dev),2000(ops),10(wheel)\nbob  eleve\nsvc:x:1500:1002::/home/svc:/sbin/nologin\n');
  assert.equal(out(s, 'sudo usermod -aG dev bob; id -Gn bob; sudo usermod -G ops bob; id -Gn bob; sudo usermod -g dev -s /bin/sh bob; id -gn bob'), 'bob dev\nbob ops\ndev\n');
  assert.equal(out(s, 'sudo usermod -a bob'), 'usermod: -a flag is ONLY allowed with the -G flag\n');
  assert.equal(out(s, 'sudo usermod -aG dev personne'), "usermod: user 'personne' does not exist\n");
  assert.equal(out(s, 'grep "^ops" /etc/group'), 'ops:x:2000:bob,svc\n');
  assert.equal(out(s, 'sudo groupdel dev'), "groupdel: cannot remove the primary group of user 'bob'\n");
  assert.equal(out(s, 'sudo groupdel ops; id -Gn svc; sudo groupdel ops'), "dev wheel\ngroupdel: group 'ops' does not exist\n");
  assert.equal(out(s, 'sudo passwd -S bob; sudo passwd -u bob | tail -1; sudo passwd -S bob | cut -d" " -f2; sudo passwd -l bob > /dev/null; sudo grep bob /etc/shadow'), 'bob LK 2026-11-13 0 99999 7 -1\npasswd: Success\nPS\nbob:!!::0:99999:7:::\n');
  assert.match(out(s, 'passwd'), /la saisie d'un mot de passe n'est pas simulée/);
  assert.equal(out(s, 'passwd -l bob'), 'passwd: Only root can do that.\n');
  assert.equal(out(s, 'sudo userdel -r bob; id bob; ls /home; grep -c bob /etc/passwd'), "id: 'bob': no such user\neleve\n0\n");
  assert.match(out(s, 'sudo userdel eleve'), /ce compte ne peut pas être supprimé/);
  assert.equal(out(s, 'sudo userdel personne'), "userdel: user 'personne' does not exist\n");
  // Les fichiers d'un autre compte sont réellement protégés.
  assert.equal(out(s, 'sudo useradd zoe; ls /home/zoe; sudo touch /tmp/a-zoe; sudo chown zoe /tmp/a-zoe; rm -f /tmp/a-zoe'), "ls: cannot open directory '/home/zoe': Permission denied\nrm: cannot remove '/tmp/a-zoe': Operation not permitted\n");
});

// --- Machine -----------------------------------------------------------------------------------

test('commandes : ps, kill, pgrep, pkill', () => {
  const s = sh();
  assert.equal(out(s, 'ps'), '    PID TTY          TIME CMD\n   1200 pts/0    00:00:00 bash\n   1201 pts/0    00:00:00 ps\n');
  assert.match(out(s, 'ps -ef'), /^UID +PID +PPID .*\nroot +1 +0 .*systemd/);
  assert.match(out(s, 'ps aux'), /^USER +PID %CPU .*\n(.*\n)*chrony +\d+ .*chronyd/);
  assert.equal(out(s, 'ps -e | grep -c sshd; ps -u chrony | wc -l; ps -p 1 | tail -1 | tr -s " "'), '1\n2\n 1 ? 00:00:00 systemd\n');
  assert.match(out(s, 'ps -Z'), /option « -Z » non gérée/);
  const pid = out(s, 'pgrep sshd').trim();
  assert.match(pid, /^\d+$/);
  assert.equal(out(s, 'pgrep -l crond | cut -d" " -f2; pgrep -u eleve; pgrep absent; echo $?'), 'crond\n1200\n1\n');
  assert.equal(out(s, `kill ${pid}`), `bash: kill: (${pid}) - Operation not permitted\n`);
  assert.equal(out(s, 'kill 99999; kill abc; kill'), 'bash: kill: (99999) - No such process\nbash: kill: abc: arguments must be process or job IDs\nkill: usage: kill [-s sigspec | -n signum | -sigspec] pid | jobspec ... or kill -l [sigspec]\n');
  assert.equal(out(s, 'kill -FOO 1'), 'bash: kill: FOO: invalid signal specification\n');
  assert.equal(out(s, `sudo kill -9 ${pid}; pgrep sshd; systemctl is-active sshd`), 'inactive\n');
  assert.match(out(s, 'journalctl -u sshd -n 1'), /sshd\.service: Main process exited, code=killed, status=9\/KILL/);
  assert.equal(out(s, 'sudo kill -s TERM 1; sudo kill -KILL 1; ps -p 1 | wc -l'), '2\n'); // systemd ne meurt pas
  assert.equal(out(s, 'kill -0 1200; kill 1200; echo encore'), 'encore\n');
  assert.equal(out(s, 'sudo pkill -9 crond; pgrep crond; pkill sshd; echo $?'), '1\n');
  assert.equal(out(s, 'pkill rsyslogd'), 'pkill: killing pid 704 failed: Operation not permitted\n');
  assert.match(out(s, 'kill -l'), /^ 1\) SIGHUP\n/);
  assert.equal(s.run('kill -9 1200').exit, true);
});

test('commandes : systemctl, journalctl', () => {
  const s = sh();
  assert.match(out(s, 'systemctl status sshd'), /^● sshd\.service - OpenSSH server daemon\n +Loaded: loaded \(.*; enabled; .*\n +Active: active \(running\) since .*\n +Main PID: \d+ \(sshd\)\n/);
  assert.match(out(s, 'systemctl status nginx.service'), /^○ nginx\.service .*\n.*disabled.*\n +Active: inactive \(dead\)\n$/);
  assert.equal(s.run('systemctl status nginx').status, 3);
  assert.equal(out(s, 'systemctl status absent'), 'Unit absent.service could not be found.\n');
  assert.equal(out(s, 'systemctl is-active sshd nginx; systemctl is-enabled sshd nginx'), 'active\ninactive\nenabled\ndisabled\n');
  assert.equal(out(s, 'systemctl start nginx'), 'Failed to start nginx.service: Access denied\n');
  assert.equal(out(s, 'sudo systemctl start nginx; systemctl is-active nginx; pgrep -l nginx | cut -d" " -f2'), 'active\nnginx\n');
  assert.equal(out(s, 'ss -tln | grep -c ":80 "'), '2\n');
  assert.equal(out(s, 'sudo systemctl stop nginx; systemctl is-active nginx; pgrep nginx; ss -tln | grep -c ":80 "'), 'inactive\n0\n');
  assert.equal(out(s, 'sudo systemctl enable --now nginx; systemctl is-enabled nginx; systemctl is-active nginx'), "Created symlink '/etc/systemd/system/multi-user.target.wants/nginx.service' → '/usr/lib/systemd/system/nginx.service'.\nenabled\nactive\n");
  assert.equal(out(s, 'sudo systemctl disable nginx; systemctl is-enabled nginx; systemctl is-active nginx'), "Removed '/etc/systemd/system/multi-user.target.wants/nginx.service'.\ndisabled\nactive\n");
  const before = out(s, 'pgrep nginx');
  assert.notEqual(out(s, 'sudo systemctl restart nginx; pgrep nginx'), before);
  assert.equal(out(s, 'sudo systemctl start absent'), 'Failed to start absent.service: Unit absent.service not found.\n');
  assert.equal(out(s, 'sudo systemctl reload nginx; sudo systemctl stop nginx; sudo systemctl reload nginx'), 'nginx.service is not active, cannot reload.\n');
  assert.match(out(s, 'systemctl list-units --type=service'), /sshd\.service +loaded active +running OpenSSH/);
  assert.match(out(s, 'systemctl list-unit-files'), /nginx\.service +disabled disabled\n(.*\n)*\n6 unit files listed\.\n$/);
  assert.match(out(s, 'systemctl'), /5 loaded units listed/);
  assert.match(out(s, 'systemctl mask nginx'), /action « mask » non gérée/);
  assert.match(out(s, 'systemctl --user status'), /option « --user » non gérée/);
  assert.equal(out(s, 'systemctl start'), 'Too few arguments.\n');
  assert.equal(out(s, 'systemctl daemon-reload; sudo systemctl daemon-reload'), 'Failed to reload daemon: Access denied\n');

  assert.match(out(s, 'journalctl -u nginx -n 2'), /^\w{3} \d\d \d\d:\d\d:\d\d trainux systemd\[1\]: Reloaded nginx\.service.*\n.*Stopped nginx\.service.*\n$/);
  assert.match(out(s, 'journalctl -r --no-pager | head -1'), /Stopped nginx/);
  assert.equal(out(s, 'journalctl -u absent; journalctl -n 0'), '-- No entries --\n-- No entries --\n');
  assert.match(out(s, 'journalctl -f'), /le suivi en continu \(-f\) n'est pas simulé/);
  assert.match(out(s, 'journalctl --since today'), /option « --since » non gérée/);
});

test('commandes : disque, système, réseau', () => {
  const s = sh();
  assert.match(out(s, 'df'), /^Filesystem +1K-blocks +Used +Available Use% Mounted on\n(.*\n)*\/dev\/mapper\/rl-root +17811456 +\d+ +\d+ +13% \/\n/);
  assert.match(out(s, 'df -hT'), /\/dev\/mapper\/rl-root +xfs +17G +2\.1G +15G +13% \/\n/);
  out(s, 'mkdir -p d/e; echo abc > d/f; echo abc > d/e/g');
  assert.equal(out(s, 'du d; du -s d; du -sh d; du -a d | wc -l'), '4\td/e\n8\td\n8\td\n8.0K\td\n4\n');
  assert.equal(out(s, 'du absent'), "du: cannot access 'absent': No such file or directory\n");
  assert.match(out(s, 'du -s /root'), /^du: cannot read directory '\/root': Permission denied\n0\t\/root\n$/);

  assert.equal(out(s, 'uname; uname -r; uname -sm; uname -n'), 'Linux\n6.12.0-55.9.1.el10_0.x86_64\nLinux x86_64\ntrainux\n');
  assert.match(out(s, 'uname -a'), /^Linux trainux 6\.12.* x86_64 GNU\/Linux\n$/);
  assert.equal(out(s, 'hostname; hostname -I'), 'trainux\n192.168.1.10 \n');
  assert.equal(out(s, 'hostname srv1'), 'hostname: you must be root to change the host name\n');
  assert.equal(out(s, 'sudo hostnamectl set-hostname srv1; hostname; cat /etc/hostname; uname -n'), 'srv1\nsrv1\nsrv1\n');
  assert.equal(s.prompt(), '[eleve@srv1 ~]$ ');
  assert.equal(out(s, 'sudo hostname "a b"'), 'hostname: the specified hostname is invalid\n');
  assert.match(out(s, 'hostnamectl'), /Static hostname: srv1\n(.*\n)*Operating System: Rocky Linux 10/);
  assert.match(out(s, 'date'), /^\w{3} \w{3} [ \d]\d \d\d:\d\d:\d\d UTC 2026\n$/);
  assert.match(out(s, 'date +%F; date "+%Y/%m/%d %H:%M:%S"; date +%s'), /^2026-11-\d\d\n2026\/11\/\d\d \d\d:\d\d:\d\d\n\d{10}\n$/);
  assert.match(out(s, 'date +%Q'), /option « %Q » non gérée/);
  assert.match(out(s, 'date -s demain'), /non gérée/);
  assert.match(out(s, 'uptime'), /load average/);
  assert.match(out(s, 'free -h'), /^ +total +used +free.*\nMem: +1\.7Gi/);
  assert.match(out(s, 'free -m'), /Mem: +1770 /);

  assert.match(out(s, 'ip a'), /^1: lo: <LOOPBACK,UP,LOWER_UP>.*\n.*\n +inet 127\.0\.0\.1\/8 scope host lo\n.*\n2: eth0: .*state UP.*\n +link\/ether 52:54:00:12:34:56 .*\n +inet 192\.168\.1\.10\/24 brd 192\.168\.1\.255 /);
  assert.equal(out(s, 'ip -br addr show eth0'), 'eth0             UP             192.168.1.10/24\n');
  assert.match(out(s, 'ip link'), /^1: lo: .*\n +link\/loopback .*\n2: eth0: .*\n +link\/ether .*\n$/);
  assert.equal(out(s, 'ip route'), 'default via 192.168.1.1 dev eth0 proto static metric 100\n192.168.1.0/24 dev eth0 proto kernel scope link src 192.168.1.10 metric 100\n');
  assert.equal(out(s, 'ip a show wlan0'), 'Device "wlan0" does not exist.\n');
  assert.match(out(s, 'sudo ip addr add 10.0.0.1/24 dev eth0'), /la modification du réseau n'est pas simulée/);
  assert.match(out(s, 'ip neigh'), /objet « neigh » non géré/);
  assert.equal(s.run('ip').status, 255);

  assert.match(out(s, 'ping -c 2 localhost'), /^PING localhost \(127\.0\.0\.1\) 56\(84\) bytes of data\.\n64 bytes from 127\.0\.0\.1: icmp_seq=1 ttl=64 time=0\.\d+ ms\n.*\n\n--- localhost ping statistics ---\n2 packets transmitted, 2 received, 0% packet loss, time 1000ms\n$/);
  assert.match(out(s, 'ping serveur-web'), /4 packets transmitted, 4 received.*\n\[trainux: arrêt automatique après 4 paquets\]\n$/);
  assert.match(out(s, 'ping -c 1 192.168.1.99'), /Destination Host Unreachable\n\n.*\n1 packets transmitted, 0 received, 100% packet loss/);
  assert.equal(s.run('ping -c 1 8.8.8.8').status, 1);
  assert.equal(out(s, 'ping nimporte; ping; ping -c 0 localhost'), "ping: nimporte: Name or service not known\nping: usage error: Destination address required\nping: invalid argument: '0'\n");
  assert.equal(out(s, 'ping -c 500 localhost | grep -c "bytes from"'), '10\n'); // borné

  assert.equal(out(s, 'ss -tln'), 'Netid State  Recv-Q Send-Q Local Address:Port  Peer Address:Port Process\ntcp   LISTEN 0      128            0.0.0.0:22          0.0.0.0:*\ntcp   LISTEN 0      128               [::]:22             [::]:*\n');
  assert.match(out(s, 'ss -tl'), /0\.0\.0\.0:ssh /);
  assert.match(out(s, 'ss -uln'), /^.*\nudp +UNCONN .*127\.0\.0\.1:323 .*\n$/);
  assert.match(out(s, 'ss -tn'), /ESTAB .*192\.168\.1\.10:22 +192\.168\.1\.42:51234\n$/);
  assert.doesNotMatch(out(s, 'ss -tlnp'), /users:/);
  assert.match(out(s, 'sudo ss -tlnp'), /users:\(\("sshd",pid=\d+,fd=3\)\)/);
});

test('commandes : aide, historique, divers', () => {
  const s = sh();
  assert.match(out(s, 'man ls'), /^NOM\n +ls - liste le contenu d'un dossier\n\nUTILISATION\n +ls \[-l\]/);
  assert.match(out(sh('en'), 'man ls'), /^NAME\n +ls - list the content of a directory\n\nSYNOPSIS/);
  assert.equal(out(s, 'man; man inconnue'), "What manual page do you want?\nFor example, try 'man man'.\nNo manual entry for inconnue\n");
  assert.equal(out(s, 'which ls grep; which awk'), '/usr/bin/ls\n/usr/bin/grep\n/usr/bin/which: no awk in (/usr/local/bin:/usr/bin:/bin)\n');
  assert.equal(out(s, 'history | tail -2 | tr -s " "'), ' 3 which ls grep; which awk\n 4 history | tail -2 | tr -s " "\n');
  assert.equal(out(s, 'history -c; history | wc -l'), '0\n');
  assert.equal(out(s, 'sleep 5; sleep; sleep x'), "sleep: missing operand\nsleep: invalid time interval 'x'\n");
  const r = s.run('exit');
  assert.equal(r.exit, true);
  assert.equal(r.output, 'logout\n');
  // Chaque commande a une description dans les deux langues, et « help » les liste toutes.
  const help = out(s, 'help');
  for (const [name, definition] of COMMANDS) {
    assert.ok(definition.summary.fr.length > 3 && definition.summary.en.length > 3, name);
    assert.ok(help.includes(`  ${name} `), name);
  }
  assert.ok(COMMANDS.size >= 60);
});

test('commandes : options inconnues et entrées hostiles', () => {
  const s = sh();
  // Toute commande reçoit une option inconnue et des arguments étranges sans jamais planter.
  const odd = ['--zzz', '-Z', '', '-', '--', '../../../etc/shadow', '/dev/null', '__proto__', 'constructor', '\u0000', 'a'.repeat(300), '-n', '99999999999', '[', '$(id)', "'", '%s%n', '*'];
  for (const name of COMMANDS.keys()) {
    for (const arg of odd) {
      for (const line of [`${name} '${arg.replace(/'/g, '')}'`, `echo x | ${name} '${arg.replace(/'/g, '')}' y`, `sudo ${name} '${arg.replace(/'/g, '')}'`]) {
        const r = new Shell(Vfs.fromJSON(s.fs.toJSON()), COMMANDS, 'fr', DEFAULT_SHELL_LIMITS).run(line);
        assert.equal(typeof r.status, 'number', line);
        assert.doesNotMatch(r.output, /internal error|undefined|\[object|NaN/, line);
      }
    }
  }
});

test('commandes : garde-fous de taille', () => {
  const s = new Shell(createBaseSystem(), COMMANDS, 'fr', { ...DEFAULT_SHELL_LIMITS, maxPipe: 5000 });
  out(s, `echo ${'x'.repeat(2000)} > gros`);
  // Dix fois le fichier dans un tube : la donnée passée à la commande suivante est bornée.
  assert.equal(out(s, 'cat gros gros gros gros gros gros gros gros gros gros | wc -c'), '5000\n');
  // Disque simulé plein : erreur propre.
  const small = new Shell(createBaseSystem({ maxInodes: 60, maxBytes: 4000 }), COMMANDS, 'fr');
  assert.match(out(small, `echo ${'x'.repeat(3000)} > a; cp a b`), /No space left on device/);
  assert.match(out(small, 'mkdir -p 1/2/3/4/5/6/7/8/9/10/11/12/13/14/15/16/17/18/19/20/21/22/23/24/25/26/27/28/29/30/31/32/33/34/35/36/37/38/39/40/41/42/43/44/45/46/47/48/49/50'), /No space left on device/);
});

test('commandes : garde-fous contre les lignes coûteuses', () => {
  const s = sh();
  s.fs.writeFile(s.actor(), '/home/eleve', 'g', 'a\n'.repeat(150_000));
  const many = Array(900).fill('g').join(' ');
  const started = Date.now();
  // Entrée cumulée trop grosse : refus annoncé, pas de traitement.
  const sorted = s.run(`sort ${many} | wc -l`);
  assert.match(sorted.output, /^trainux: sort : entrée trop volumineuse pour ce simulateur\n0\n$/);
  assert.deepEqual(sorted.unsupported, ['limit:sort']);
  assert.equal(out(s, `cat ${many} | wc -c`), `${DEFAULT_SHELL_LIMITS.maxPipe}\n`);
  // Le budget des expressions régulières vaut pour toute la ligne, pas par commande.
  s.fs.writeFile(s.actor(), '/home/eleve', 'l', `${'a'.repeat(5000)}\n`);
  const greps = s.run(Array(60).fill('grep -cE "(a|aa)+$" l').join('; '));
  assert.equal(greps.unsupported.filter((tag) => tag === 'regex:grep').length, 60);
  // Trop d'arguments après développement des jokers.
  out(s, 'mkdir m; cd m');
  for (let i = 0; i < 700; i++) s.fs.writeFile(s.actor(), '/home/eleve/m', `f${i}`, '');
  assert.match(out(s, 'echo * * * * * * *'), /^bash: echo: Argument list too long\n$/);
  assert.ok(Date.now() - started < 3000);
});
