// Test live, sous-étape C : exercices (état de départ, conditions, import, export, console).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildAdminApp } from '../src/admin/app.js';
import { importDirectory } from '../src/core/content-dir.js';
import { parseContent, parseValue, toJson, toYaml, ContentError } from '../src/core/content.js';
import { checkExercise, exerciseLotsDir, exportExercises, getExercise, importExercises, listExercises, seedExerciseLots, seedExercises, starterFile, validateExercise } from '../src/core/exercises.js';
import { COMMANDS } from '../src/shell/commands/index.js';
import { buildShell, evaluate, verifyExercise, type Check, type Setup } from '../src/shell/exercise.js';
import { addUser, ADMIN_PASSWORD, Client, count, extractCsrf, freshDb, LAN_IP, testConfig } from './helpers.js';

const STARTER = fs.readFileSync(starterFile(), 'utf8');
const lan = { 'x-forwarded-for': LAN_IP };

function base(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    slug: 'essai',
    category: 'fichiers',
    level: 'bac',
    title: { fr: 'Essai', en: 'Try' },
    statement: 'Créez le dossier d.',
    checks: [{ type: 'exists', path: '/home/eleve/d', kind: 'dir' }],
    solution: ['mkdir d'],
    ...extra,
  };
}
function errorsOf(raw: unknown): string[] {
  const errors: string[] = [];
  checkExercise(raw, 'x', errors);
  return errors;
}
const setupOf = (raw: Record<string, unknown>): Setup => (validateExercise(base({ setup: raw }), 'x', []) as { setup: Setup }).setup;
const checksOf = (list: unknown[]): Check[] => (validateExercise(base({ checks: list }), 'x', []) as { checks: Check[] }).checks;

// --- État de départ ---------------------------------------------------------------------

test('exercice : état de départ construit dans le simulateur', () => {
  const shell = buildShell(
    setupOf({
      cwd: '/srv/data',
      hostname: 'srv1',
      groups: ['dev'],
      users: ['bob', { name: 'zoe', groups: ['dev'], home: false, shell: '/sbin/nologin' }],
      files: [
        { path: '/srv/data', dir: true, owner: 'eleve', mode: '750' },
        { path: '/srv/data/a/b/note.txt', content: 'bonjour\n', owner: 'bob', group: 'dev', mode: 640 },
        { path: '/home/eleve/moi.txt', content: 'x' },
        { path: '/home/eleve/rangement/sous/doc.txt', content: 'd' },
        { path: '/home/eleve/lien', link: 'moi.txt' },
        { path: '/etc/secret', content: 's', mode: '600' },
      ],
      services: [{ name: 'nginx', active: true, enabled: true }, { name: 'sshd', active: false }, { name: 'appli', description: 'Appli', active: true, port: 8080 }],
      processes: [{ command: '/usr/bin/boucle --fort', user: 'eleve' }],
    }),
    COMMANDS,
    'fr',
  );
  const out = (line: string): string => shell.run(line).output;
  assert.equal(shell.prompt(), '[eleve@srv1 data]$ ');
  assert.equal(out('pwd; hostname; cat /etc/hostname'), '/srv/data\nsrv1\nsrv1\n');
  assert.equal(out('stat -c "%a %U:%G" /srv/data /srv/data/a /srv/data/a/b/note.txt ~/moi.txt /etc/secret'), '750 eleve:eleve\n755 root:root\n640 bob:dev\n644 eleve:eleve\n600 root:root\n');
  // Dossiers créés implicitement dans le dossier du joueur : à lui, pour qu'il puisse y travailler.
  assert.equal(out('stat -c "%U:%G" ~/rangement ~/rangement/sous; mv ~/rangement/sous/doc.txt ~/rangement/ && echo ok'), 'eleve:eleve\neleve:eleve\nok\n');
  assert.equal(out('cat ~/lien; cat /etc/secret'), 'xcat: /etc/secret: Permission denied\n');
  assert.equal(out('id zoe; id -Gn bob; ls /home; grep zoe /etc/passwd'), 'uid=1002(zoe) gid=1003(zoe) groups=1003(zoe),1001(dev)\nbob\nbob  eleve\nzoe:x:1002:1003::/home/zoe:/sbin/nologin\n');
  assert.equal(out('systemctl is-active nginx sshd appli; systemctl is-enabled nginx; pgrep -l boucle | cut -d" " -f2; ss -tln | grep -c 8080'), 'active\ninactive\nactive\nenabled\nboucle\n2\n');
  assert.equal(out('cd -'), 'bash: cd: OLDPWD not set\n');

  // États incohérents : refusés à la construction.
  assert.throws(() => buildShell(setupOf({ files: [{ path: '/x', owner: 'inconnu' }] }), COMMANDS, 'fr'), /propriétaire « inconnu » inconnu/);
  assert.throws(() => buildShell(setupOf({ users: [{ name: 'bob', groups: ['nulle'] }] }), COMMANDS, 'fr'), /groupe « nulle » inconnu/);
  assert.throws(() => buildShell(setupOf({ services: [{ name: 'inconnu', active: true }] }), COMMANDS, 'fr'), /description obligatoire/);
  assert.throws(() => buildShell(setupOf({ cwd: '/nulle/part' }), COMMANDS, 'fr'), /cwd/);
  assert.throws(() => buildShell(setupOf({ files: [{ path: '/etc/hostname/x', content: '' }] }), COMMANDS, 'fr'));
});

// --- Conditions -----------------------------------------------------------------------------

test('exercice : chaque type de condition', () => {
  const shell = buildShell(setupOf({ groups: ['dev'], users: [{ name: 'bob', groups: ['dev'] }], files: [{ path: '/home/eleve/f', content: 'un\ndeux 22\n' }], processes: [{ command: '/bin/tourne' }] }), COMMANDS, 'fr');
  const cases: Array<[Record<string, unknown>, string, boolean]> = [
    // [condition, commande à lancer avant, résultat attendu après]
    [{ type: 'exists', path: '/home/eleve/f' }, 'true', true],
    [{ type: 'exists', path: '/home/eleve/f', kind: 'dir' }, 'true', false],
    [{ type: 'exists', path: '/home/eleve/l', kind: 'link' }, 'ln -s absent l', true],
    [{ type: 'exists', path: '/home/eleve/l' }, 'true', false], // lien cassé : la cible n'existe pas
    [{ type: 'absent', path: '/home/eleve/l' }, 'rm l', true],
    [{ type: 'content', path: '/home/eleve/f', equals: 'un\ndeux 22' }, 'true', true],
    [{ type: 'content', path: '/home/eleve/f', equals: 'un' }, 'true', false],
    [{ type: 'content', path: '/home/eleve/f', contains: 'deux' }, 'true', true],
    [{ type: 'content', path: '/home/eleve/f', not_contains: 'trois' }, 'true', true],
    [{ type: 'content', path: '/home/eleve/f', matches: '^deux [0-9]+$' }, 'true', true],
    [{ type: 'content', path: '/home/eleve/f', matches: '^un deux' }, 'true', false],
    [{ type: 'content', path: '/home/eleve/absent', not_contains: 'x' }, 'true', false],
    [{ type: 'content', path: '/home', contains: '' }, 'true', false],
    [{ type: 'mode', path: '/home/eleve/f', mode: '600' }, 'chmod 600 f', true],
    [{ type: 'mode', path: '/home/eleve/f', mode: 644 }, 'true', false],
    [{ type: 'owner', path: '/home/eleve/f', owner: 'eleve', group: 'wheel' }, 'chgrp wheel f', true],
    [{ type: 'owner', path: '/home/eleve/f', owner: 'root' }, 'true', false],
    [{ type: 'link', path: '/home/eleve/l', target: 'f' }, 'ln -s f l', true],
    [{ type: 'link', path: '/home/eleve/l', target: '/home/eleve/f' }, 'true', false],
    [{ type: 'same_file', path: '/home/eleve/dur', other: '/home/eleve/f' }, 'ln f dur', true],
    [{ type: 'same_file', path: '/home/eleve/l', other: '/home/eleve/f' }, 'true', false],
    [{ type: 'user', name: 'bob', groups: ['dev'], not_groups: ['wheel'], locked: false, shell: '/bin/bash', home: '/home/bob', group: 'bob' }, 'true', true],
    [{ type: 'user', name: 'bob', locked: true }, 'sudo passwd -l bob', true],
    [{ type: 'user', name: 'bob', groups: ['wheel'] }, 'sudo usermod -aG wheel bob', true],
    [{ type: 'user', name: 'bob', exists: false }, 'sudo userdel bob', true],
    [{ type: 'user', name: 'bob' }, 'true', false],
    [{ type: 'group', name: 'dev' }, 'true', true],
    [{ type: 'group', name: 'ops', exists: false }, 'true', true],
    [{ type: 'group', name: 'ops' }, 'sudo groupadd ops', true],
    [{ type: 'service', name: 'nginx', active: true, enabled: false }, 'sudo systemctl start nginx', true],
    [{ type: 'service', name: 'nginx.service', enabled: true }, 'true', false],
    [{ type: 'service', name: 'absent', active: false }, 'true', false],
    [{ type: 'process', command: 'tourne', running: true }, 'true', true],
    [{ type: 'process', command: 'tourne', running: false }, 'sudo pkill tourne', true],
    [{ type: 'hostname', equals: 'srv9' }, 'sudo hostname srv9', true],
    [{ type: 'cwd', path: '/tmp' }, 'cd /tmp', true],
    [{ type: 'output', equals: 'bonjour' }, 'echo bonjour', true],
    [{ type: 'output', contains: 'jour', command: 'cat' }, 'echo bonjour', false],
    [{ type: 'output', contains: 'jour', command: 'cat' }, 'echo bonjour | cat', true],
    [{ type: 'output', matches: '^[0-9]+$' }, 'echo 42', true],
  ];
  for (const [raw, line, expected] of cases) {
    const [check] = checksOf([raw]);
    assert.ok(check !== undefined, JSON.stringify(raw));
    const last = shell.run(line);
    assert.deepEqual(evaluate(shell, [check], last), [expected], `${JSON.stringify(raw)} après « ${line} »`);
  }
  // Avant toute commande, une condition sur la sortie est fausse.
  assert.deepEqual(evaluate(shell, checksOf([{ type: 'output', contains: '' }]), null), [false]);
  // Les conditions sont lues avec les droits root : un fichier fermé au joueur reste contrôlable.
  shell.run('cd; echo x > prive; chmod 000 prive');
  assert.deepEqual(evaluate(shell, checksOf([{ type: 'content', path: '/home/eleve/prive', equals: 'x' }]), null), [true]);
  // Motif explosif dans une condition : faux, sans blocage.
  shell.run(`echo ${'a'.repeat(40)}b > long`);
  assert.deepEqual(evaluate(shell, checksOf([{ type: 'content', path: '/home/eleve/long', matches: '(a+)+$' }]), null), [false]);
});

// --- Contrôle de forme --------------------------------------------------------------------------

test('exercice : contrôle de forme', () => {
  assert.deepEqual(errorsOf(base()), []);
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ slug: 'Mauvais Slug' }, /x\.slug : identifiant invalide/],
    [{ title: '' }, /x\.title : texte vide/],
    [{ statement: 'a'.repeat(2001) }, /x\.statement : trop long/],
    [{ inconnu: 1 }, /champ inconnu « inconnu »/],
    [{ checks: [] }, /x\.checks : 1 à 20 conditions/],
    [{ checks: [{ type: 'magie' }] }, /x\.checks\[1\]\.type : type de condition inconnu/],
    [{ checks: [{ type: 'exists', path: 'relatif' }] }, /chemin absolu attendu/],
    [{ checks: [{ type: 'exists', path: '/a/../b' }] }, /chemin non normalisé/],
    [{ checks: [{ type: 'exists', path: '/a', kind: 'socket' }] }, /file, dir ou link/],
    [{ checks: [{ type: 'exists', path: '/a', extra: 1 }] }, /champ inconnu « extra »/],
    [{ checks: [{ type: 'content', path: '/a' }] }, /une seule de ces clés/],
    [{ checks: [{ type: 'content', path: '/a', equals: 'x', contains: 'y' }] }, /une seule de ces clés/],
    [{ checks: [{ type: 'content', path: '/a', matches: '(a' }] }, /expression régulière invalide/],
    [{ checks: [{ type: 'mode', path: '/a', mode: '999' }] }, /droits en octal/],
    [{ checks: [{ type: 'owner', path: '/a' }] }, /owner ou group attendu/],
    [{ checks: [{ type: 'user', name: 'Bob' }] }, /nom invalide/],
    [{ checks: [{ type: 'user', name: 'bob', locked: 'oui' }] }, /true ou false/],
    [{ checks: [{ type: 'service', name: 'nginx' }] }, /active ou enabled attendu/],
    [{ checks: [{ type: 'process', command: 'x' }] }, /running : true ou false/],
    [{ checks: [{ type: 'output', contains: 'x', command: 'awk' }] }, /commande absente du simulateur/],
    [{ checks: [{ type: 'exists', path: '/a', label: { fr: '' } }] }, /label\.fr : texte vide/],
    [{ solution: [] }, /1 à 20 lignes de commande/],
    [{ solution: ['a\nb'] }, /une seule ligne par élément/],
    [{ solution: 'mkdir d' }, /1 à 20 lignes/],
    [{ hints: ['a', 'b', 'c', 'd', 'e', 'f'] }, /liste de 5 éléments au plus/],
    [{ enabled: 'oui' }, /enabled : true ou false/],
    [{ setup: [] }, /x\.setup : objet attendu/],
    [{ setup: { fichiers: [] } }, /champ inconnu « fichiers »/],
    [{ setup: { files: [{ path: '/a', content: 'x', dir: true }] } }, /un seul de content, dir, link/],
    [{ setup: { files: [{ path: '/a', dir: false }] } }, /dir : true attendu/],
    [{ setup: { files: [{ path: '/a', content: 'x'.repeat(20_001) }] } }, /texte trop long/],
    [{ setup: { files: [{ path: '/a', content: 'x\u0000y' }] } }, /caractère interdit/],
    [{ setup: { files: [{ path: '/a', mode: 'rwx' }] } }, /droits en octal/],
    [{ setup: { files: Array.from({ length: 101 }, (_, i) => ({ path: `/f${i}` })) } }, /liste de 100 éléments au plus/],
    [{ setup: { files: Array.from({ length: 11 }, (_, i) => ({ path: `/f${i}`, content: 'x'.repeat(19_000) })) } }, /contenu total trop gros/],
    [{ setup: { users: ['root'] } }, /ce compte existe déjà/],
    [{ setup: { users: [{ name: 'bob', home: 'oui' }] } }, /home : true ou false/],
    [{ setup: { services: [{ name: 'x', port: 70000 }] } }, /port : entier entre 1 et 65535/],
    [{ setup: { hostname: 'a b' } }, /hostname : nom invalide/],
    [{ setup: { cwd: 'ici' } }, /cwd : chemin absolu/],
    [{ setup: { processes: [{ command: '' }] } }, /command : texte vide/],
  ];
  for (const [extra, pattern] of cases) assert.match(errorsOf(base(extra)).join(' | '), pattern, JSON.stringify(extra).slice(0, 80));
  for (const bad of [null, 3, 'texte', []]) assert.match(errorsOf(bad).join(), /exercice invalide/);
  // Clés piégées : simples champs inconnus.
  assert.match(errorsOf(JSON.parse('{"__proto__": {"x": 1}, "constructor": 1}')).join(), /champ inconnu/);
});

test('exercice : essai dans le simulateur à chaque contrôle', () => {
  assert.match(errorsOf(base({ checks: [{ type: 'exists', path: '/etc/hostname' }] })).join(), /x\.checks : les conditions sont déjà remplies au départ/);
  assert.match(errorsOf(base({ solution: ['mkdir autre'] })).join(), /x\.checks\[1\] : condition non remplie après la solution/);
  assert.match(errorsOf(base({ solution: ['mkdir d', 'awk 1 d'] })).join(), /x\.solution\[2\] : utilise un élément non géré par le simulateur \(command:awk\)/);
  assert.match(errorsOf(base({ solution: ['mkdir $(echo d)'] })).join(), /solution\[1\] : utilise un élément non géré/);
  assert.match(errorsOf(base({ setup: { files: [{ path: '/x', owner: 'personne' }] } })).join(), /x\.setup : état de départ impossible/);
  const ok = verifyExercise(setupOf({}), checksOf([{ type: 'exists', path: '/home/eleve/d' }]), ['mkdir d'], COMMANDS);
  assert.deepEqual(ok, { ok: true, problems: [] });
});

// --- Exercices de départ, import, export -----------------------------------------------------------

test('exercices de départ : tous valides, répartis sur les niveaux et les catégories', () => {
  const db = freshDb();
  const report = importExercises(db, parseContent(STARTER), { source: 'seed', dryRun: false });
  assert.deepEqual(report.errors, []);
  assert.ok(report.created >= 30, `${report.created} exercices`);
  assert.equal(count(db, 'exercises'), report.created);
  const perLevel = db.prepare('SELECT l.slug, COUNT(*) AS n FROM exercises e JOIN levels l ON l.id = e.level_id GROUP BY l.slug').all() as Array<{ slug: string; n: number }>;
  assert.deepEqual(perLevel.map((row) => row.slug).sort(), ['bac', 'bac+2', 'bac+3', 'expert', 'pro']);
  assert.ok(perLevel.every((row) => row.n >= 5));
  assert.equal((db.prepare('SELECT COUNT(DISTINCT category_id) AS n FROM exercises').get() as { n: number }).n, 7); // la catégorie regex n'a ses exercices que dans data/exercices/lot3.yaml
  // Chaque exercice a ses textes dans les deux langues, et ils diffèrent.
  const rows = db.prepare('SELECT slug, title_fr, title_en, statement_fr, statement_en FROM exercises').all() as Array<Record<string, string>>;
  for (const row of rows) assert.ok(row['statement_fr'] !== row['statement_en'] && row['title_en'] !== '', row['slug']);
  db.close();
});

test('exercices : import tout ou rien, mise à jour, contrôle seul', () => {
  const db = freshDb();
  const doc = (list: unknown[]) => [{ exercises: list }];
  const dry = importExercises(db, doc([base()]), { source: 'import', dryRun: true });
  assert.deepEqual([dry.ok, dry.created, count(db, 'exercises')], [true, 1, 0]);
  const first = importExercises(db, doc([base(), base({ slug: 'second' })]), { source: 'import', dryRun: false });
  assert.deepEqual([first.ok, first.created, first.updated], [true, 2, 0]);
  const again = importExercises(db, doc([base({ title: 'Nouveau titre', enabled: false })]), { source: 'import', dryRun: false });
  assert.deepEqual([again.created, again.updated, count(db, 'exercises')], [0, 1, 2]);
  const stored = getExercise(db, 1);
  assert.deepEqual([stored?.title, stored?.enabled, stored?.solution], [{ fr: 'Nouveau titre', en: 'Nouveau titre' }, false, ['mkdir d']]);

  // Une erreur sur un seul exercice : rien n'est enregistré.
  const mixed = importExercises(db, doc([base({ slug: 'bon' }), base({ slug: 'mauvais', solution: ['true'] })]), { source: 'import', dryRun: false });
  assert.equal(mixed.ok, false);
  assert.match(mixed.errors[0] ?? '', /document\.exercises\[2\]\.checks\[1\] : condition non remplie/);
  assert.equal(count(db, 'exercises'), 2);
  for (const [bad, pattern] of [
    [doc([base({ slug: 'a', category: 'inconnue' })]), /catégorie « inconnue » inconnue/],
    [doc([base({ slug: 'a', level: 'inconnu' })]), /niveau « inconnu » inconnu/],
    [doc([base({ slug: 'a' }), base({ slug: 'a' })]), /présent deux fois/],
    [[{ questions: [] }], /document\.exercises : liste d'exercices attendue/],
    [[{ exercises: [], autre: 1 }], /champ inconnu « autre »/],
    [[{ exercises: Array(501).fill(base()) }], /500 exercices au plus/],
  ] as const) {
    const report = importExercises(db, bad as unknown[], { source: 'import', dryRun: false });
    assert.equal(report.ok, false);
    assert.match(report.errors.join(' | '), pattern);
    assert.deepEqual([report.created, report.updated, count(db, 'exercises')], [0, 0, 2]);
  }
  db.close();
});

test('exercices : export réimportable tel quel (YAML et JSON)', () => {
  const db = freshDb();
  importExercises(db, parseContent(STARTER), { source: 'seed', dryRun: false });
  const total = count(db, 'exercises');
  const all = exportExercises(db, null);
  for (const text of [toYaml(all), toJson(all)]) {
    const other = freshDb();
    const report = importExercises(other, parseContent(text), { source: 'import', dryRun: false });
    assert.deepEqual([report.ok, report.created], [true, total], report.errors.join('\n'));
    assert.deepEqual(exportExercises(other, null), all);
    other.close();
  }
  const rights = exportExercises(db, 'droits');
  assert.equal((rights[0]?.['exercises'] as unknown[]).length, count(db, 'exercises', "category_id = (SELECT id FROM categories WHERE slug = 'droits')"));
  assert.deepEqual(exportExercises(db, 'absente'), []);
  assert.match(toYaml(rights), /mode: "744"/); // droits écrits en octal lisible
  db.close();
});

test('exercices : un contenu trafiqué en base est refusé à la lecture', () => {
  const db = freshDb();
  importExercises(db, [{ exercises: [base()] }], { source: 'import', dryRun: false });
  assert.ok(getExercise(db, 1) !== null);
  db.prepare('UPDATE exercises SET checks = ? WHERE id = 1').run(JSON.stringify([{ type: 'exists', path: '../../etc/passwd' }]));
  assert.equal(getExercise(db, 1), null);
  db.prepare('UPDATE exercises SET checks = ? WHERE id = 1').run('{"__proto__": 1}');
  assert.equal(getExercise(db, 1), null);
  assert.deepEqual(exportExercises(db, null), []);
  db.close();
});

test('exercices de départ : chargés une seule fois', () => {
  const db = freshDb();
  assert.match(seedExercises(db, parseContent) ?? '', /^exercices de départ : \d+ créé\(s\)$/);
  const total = count(db, 'exercises');
  db.prepare('DELETE FROM exercises').run();
  assert.equal(seedExercises(db, parseContent), null); // supprimés par l'admin : ils ne reviennent pas
  assert.equal(count(db, 'exercises'), 0);
  const other = freshDb();
  assert.match(seedExercises(other, parseContent, '/nulle/part.yaml') ?? '', /exercices de départ illisibles/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trainux-ex-'));
  fs.writeFileSync(path.join(dir, 'bad.yaml'), 'exercises:\n  - slug: x\n');
  assert.match(seedExercises(other, parseContent, path.join(dir, 'bad.yaml')) ?? '', /exercices de départ refusés/);
  assert.equal(seedExercises(other, parseContent) !== null, true); // l'échec n'a pas posé le drapeau
  assert.ok(total > 0 && count(other, 'exercises') === total);

  // Dossier d'import au démarrage : les fichiers d'exercices y sont reconnus.
  fs.rmSync(path.join(dir, 'bad.yaml'));
  fs.writeFileSync(path.join(dir, 'ex.yaml'), toYaml([{ exercises: [base({ slug: 'depuis-dossier' })] }]));
  assert.deepEqual(importDirectory(other, dir), ['import de ex.yaml : 1 exercice(s) créé(s)']);
  assert.deepEqual(importDirectory(other, dir), []);
  fs.rmSync(dir, { recursive: true });
  db.close();
  other.close();
});

test('exercices supplémentaires : tous valides et, avec ceux de départ, au moins 2 par catégorie et par niveau', () => {
  const db = freshDb();
  assert.deepEqual(importExercises(db, parseContent(STARTER), { source: 'seed', dryRun: false }).errors, []);
  const files = fs.readdirSync(exerciseLotsDir()).filter((name) => name.endsWith('.yaml'));
  assert.ok(files.length >= 1);
  for (const name of files) {
    const report = importExercises(db, parseContent(fs.readFileSync(path.join(exerciseLotsDir(), name), 'utf8')), { source: 'seed', dryRun: false });
    assert.deepEqual(report.errors, [], name);
    assert.equal(report.updated, 0, `${name} : un slug reprend un exercice existant`);
  }
  const grid = db
    .prepare('SELECT c.slug AS c, l.slug AS l, COUNT(e.id) AS n FROM categories c CROSS JOIN levels l LEFT JOIN exercises e ON e.category_id = c.id AND e.level_id = l.id GROUP BY c.id, l.id')
    .all() as Array<{ c: string; l: string; n: number }>;
  const known = grid.filter((row) => ['bac', 'bac+2', 'bac+3', 'pro', 'expert'].includes(row.l));
  assert.equal(known.length, 40);
  for (const row of known) assert.ok(row.n >= 2, `${row.c} / ${row.l} : ${row.n} exercice(s)`);
  const rows = db.prepare('SELECT slug, title_fr, title_en, statement_fr, statement_en FROM exercises').all() as Array<Record<string, string>>;
  for (const row of rows) assert.ok(row['statement_fr'] !== row['statement_en'] && row['title_en'] !== '', row['slug']);
  db.close();
});

test('exercices supplémentaires : chaque lot chargé une seule fois, y compris sur une base existante', () => {
  const db = freshDb();
  assert.match(seedExercises(db, parseContent) ?? '', /créé/); // base existante : exercices de départ déjà là
  const before = count(db, 'exercises');
  const first = seedExerciseLots(db, parseContent);
  assert.ok(first.length >= 1 && first.every((m) => /^exercices [a-z0-9_-]+\.yaml : \d+ créé\(s\), 0 mis à jour$/.test(m)), first.join(' / '));
  assert.ok(count(db, 'exercises') > before);
  db.prepare('DELETE FROM exercises').run();
  assert.deepEqual(seedExerciseLots(db, parseContent), []); // supprimés par l'admin : ils ne reviennent pas
  assert.equal(count(db, 'exercises'), 0);

  // Dossier de test : lot invalide (réessayé), lien symbolique ignoré, lot ajouté plus tard.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trainux-lots-'));
  const other = freshDb();
  fs.writeFileSync(path.join(dir, 'mauvais.yaml'), 'exercises:\n  - slug: x\n');
  fs.symlinkSync('/etc/passwd', path.join(dir, 'lien.yaml'));
  fs.writeFileSync(path.join(dir, 'Majuscule.yaml'), 'ignoré');
  assert.match(seedExerciseLots(other, parseContent, dir).join(), /^exercices mauvais\.yaml refusés/);
  assert.match(seedExerciseLots(other, parseContent, dir).join(), /refusés/); // pas de drapeau : réessayé
  fs.rmSync(path.join(dir, 'mauvais.yaml'));
  fs.writeFileSync(path.join(dir, 'lot9.yaml'), toYaml([{ exercises: [base({ slug: 'du-lot-9' })] }]));
  assert.deepEqual(seedExerciseLots(other, parseContent, dir), ['exercices lot9.yaml : 1 créé(s), 0 mis à jour']);
  assert.deepEqual(seedExerciseLots(other, parseContent, dir), []);
  assert.deepEqual(seedExerciseLots(other, parseContent, path.join(dir, 'absent')), []);
  fs.rmSync(dir, { recursive: true });
  db.close();
  other.close();
});

test('parseValue : une seule valeur, sans alias', () => {
  assert.equal(parseValue('  '), undefined);
  assert.deepEqual(parseValue('- a\n- b: 1\n'), ['a', { b: 1 }]);
  assert.deepEqual(parseValue('{"a": [1]}'), { a: [1] });
  for (const bad of ['a: 1\n---\nb: 2', 'a: &x 1\nb: *x', 'a: 1\na: 2', '[', 'x'.repeat(300_001)]) assert.throws(() => parseValue(bad), ContentError, bad.slice(0, 20));
});

// --- Console --------------------------------------------------------------------------------------------

async function console_() {
  const db = freshDb();
  await addUser(db, 'root1', 'admin');
  const app = buildAdminApp(testConfig(), db);
  const client = new Client(app, lan);
  await client.login('root1', ADMIN_PASSWORD);
  const csrf = extractCsrf((await client.get('/')).body);
  return { db, app, client, csrf };
}

const form = (csrf: string, extra: Record<string, string> = {}) => ({
  _csrf: csrf,
  slug: 'console-1',
  category: 'droits',
  level: 'bac+2',
  enabled: '1',
  title_fr: 'Protéger',
  title_en: '',
  statement_fr: 'Fermez « f » aux autres.',
  statement_en: 'Close "f" to others.',
  setup: 'files:\n  - { path: /home/eleve/f, content: "x", mode: "644" }\n',
  checks: '- type: mode\n  path: /home/eleve/f\n  mode: "600"\n',
  solution: 'chmod 600 f\n\n',
  hint_fr_1: 'chmod',
  ...extra,
});

test('console : créer, modifier, supprimer un exercice', async () => {
  const { app, client, csrf, db } = await console_();
  assert.match((await client.get('/')).body, /href="\/exercises"/);
  const empty = await client.get('/exercises/new');
  assert.equal(empty.statusCode, 200);
  assert.match(empty.body, /name="setup"/);

  const created = await client.post('/exercises/new', form(csrf));
  assert.equal(created.statusCode, 303);
  assert.equal(created.headers['location'], '/exercises/1');
  const page = (await client.get('/exercises/1')).body;
  assert.match(page, /value="console-1"/);
  assert.match(page, /mode: &quot;600&quot;/); // YAML réaffiché, échappé
  assert.match(page, /<option value="droits" selected>/);
  assert.match(page, />chmod 600 f<\/textarea>/);
  const stored = getExercise(db, 1);
  assert.deepEqual([stored?.title.en, stored?.hints.length, stored?.setup.files[0]?.mode], ['Protéger', 1, 0o644]);
  assert.equal(count(db, 'audit_log', "action = 'exercise_created' AND detail = 'console-1'"), 1);

  // Refus : les erreurs s'affichent, la saisie est conservée, rien ne change.
  for (const [extra, pattern] of [
    [{ solution: 'chmod 644 f' }, /condition non remplie après la solution/],
    [{ checks: '- type: mode\n  path: [' }, /conditions : texte illisible/],
    [{ setup: 'a: &x 1\nb: *x' }, /état de départ : les alias YAML/],
    [{ checks: '' }, /1 à 20 conditions attendues/],
    [{ slug: 'Pas Bon' }, /identifiant invalide/],
    [{ category: 'nulle' }, /catégorie « nulle » inconnue/],
    [{ solution: '' }, /1 à 20 lignes de commande/],
  ] as const) {
    const refused = await client.post('/exercises/1', form(csrf, extra));
    assert.equal(refused.statusCode, 400, JSON.stringify(extra));
    assert.match(refused.body, pattern);
  }
  assert.match((await client.post('/exercises/1', form(csrf, { statement_fr: '<script>alert(1)</script>', solution: 'true' }))).body, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.equal(getExercise(db, 1)?.statement.fr, 'Fermez « f » aux autres.');

  const updated = await client.post('/exercises/1', form(csrf, { slug: 'console-2', enabled: '', solution: 'chmod go-r f' }));
  assert.equal(updated.statusCode, 303);
  assert.deepEqual([getExercise(db, 1)?.slug, getExercise(db, 1)?.enabled], ['console-2', false]);
  // Un identifiant déjà pris par un autre exercice est refusé.
  await client.post('/exercises/new', form(csrf, { slug: 'autre' }));
  assert.match((await client.post('/exercises/2', form(csrf, { slug: 'console-2' }))).body, /identifiant déjà utilisé par un autre exercice/);
  const duplicate = await client.post('/exercises/new', form(csrf, { slug: 'console-2' }));
  assert.equal(duplicate.statusCode, 400);
  assert.match(duplicate.body, /identifiant déjà utilisé par un autre exercice/);
  assert.equal(count(db, 'exercises'), 2);

  const list = (await client.get('/exercises')).body;
  assert.match(list, /<a href="\/exercises\/1">console-2<\/a>/);
  assert.match(list, /désactivé/);
  const droits = (db.prepare("SELECT id FROM categories WHERE slug = 'fichiers'").get() as { id: number }).id;
  assert.match((await client.get(`/exercises?category=${droits}`)).body, /Aucun exercice/);
  assert.equal((await client.get('/exercises?category=abc')).statusCode, 400);

  const removed = await client.post('/exercises/1', { _csrf: csrf, action: 'delete' });
  assert.equal(removed.statusCode, 303);
  assert.equal(count(db, 'exercises'), 1);
  assert.equal((await client.get('/exercises/1')).statusCode, 404);
  assert.equal((await client.post('/exercises/1', form(csrf))).statusCode, 404);
  assert.equal((await client.get('/exercises/0')).statusCode, 400);
  await app.close();
});

test('console : import et export des exercices', async () => {
  const { app, client, csrf, db } = await console_();
  const file = (content: string, filename = 'exercices.yaml') => ({ field: 'file', filename, content });
  const dry = await client.upload('/exercises/import', { _csrf: csrf, dry_run: '1' }, file(STARTER));
  assert.match(dry.body, /Fichier valide\. Rien n’a été enregistré/);
  assert.equal(count(db, 'exercises'), 0);
  const res = await client.upload('/exercises/import', { _csrf: csrf }, file(STARTER, 'depart.yaml'));
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /Exercices créés : \d\d/);
  const total = count(db, 'exercises');
  assert.equal(count(db, 'audit_log', "action = 'exercise_import'"), 1);
  assert.match((await client.upload('/exercises/import', { _csrf: csrf }, file(STARTER))).body, new RegExp(`Exercices mis à jour : ${total}`));

  const bad = await client.upload('/exercises/import', { _csrf: csrf }, file('exercises:\n  - slug: x\n    category: fichiers\n'));
  assert.equal(bad.statusCode, 400);
  assert.match(bad.body, /Fichier refusé : \d+ erreur/);
  assert.equal((await client.upload('/exercises/import', { _csrf: csrf }, file('a: [1'))).statusCode, 400);
  assert.equal((await client.upload('/exercises/import', { _csrf: csrf }, file(''))).statusCode, 400);
  assert.equal((await client.upload('/exercises/import', {}, file(STARTER))).statusCode, 403); // sans jeton
  // Un fichier de questions envoyé ici est refusé proprement.
  assert.match((await client.upload('/exercises/import', { _csrf: csrf }, file('category: { slug: x }\nquestions: []\n'))).body, /liste d&#39;exercices attendue|liste d'exercices attendue/);

  const yaml = await client.get('/exercises/export');
  assert.equal(yaml.statusCode, 200);
  assert.match(String(yaml.headers['content-disposition']), /trainux-exercices-tout\.yaml/);
  assert.equal((parseContent(yaml.body)[0] as { exercises: unknown[] }).exercises.length, total);
  const json = await client.get('/exercises/export?category=texte&format=json');
  assert.match(String(json.headers['content-type']), /application\/json/);
  assert.ok((JSON.parse(json.body) as Array<{ exercises: unknown[] }>)[0]?.exercises.length);
  assert.equal((await client.get('/exercises/export?category=absente')).statusCode, 404);
  assert.equal((await client.get('/exercises/export?format=exe')).statusCode, 400);

  // La liste montre le tableau de répartition.
  assert.match((await client.get('/exercises')).body, /<h2>Nombre d&#39;exercices<\/h2>|<h2>Nombre d'exercices<\/h2>/);
  assert.equal(listExercises(db, { categoryId: null, levelId: null }).length, total);
  await app.close();
});

test('console : exercices réservés à l’admin connecté, depuis le réseau local', async () => {
  const db = freshDb();
  await addUser(db, 'root1', 'admin');
  const app = buildAdminApp(testConfig(), db);
  for (const url of ['/exercises', '/exercises/new', '/exercises/import', '/exercises/export', '/exercises/1']) {
    const anonymous = await new Client(app, lan).get(url);
    assert.equal(anonymous.statusCode, 303, url);
    assert.equal(anonymous.headers['location'], '/login');
    assert.equal((await new Client(app, { 'x-forwarded-for': '8.8.8.8' }).get(url)).statusCode, 403, url);
  }
  await app.close();
});
