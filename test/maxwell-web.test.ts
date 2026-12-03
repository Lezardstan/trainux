// Maxwell, pages : bouton de conseil, bulle, réactions, préférences, présentation, console
// admin, champ why, import et export, sécurité des pages.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildAdminApp } from '../src/admin/app.js';
import { exportDocuments, importDocuments } from '../src/core/content.js';
import type { Db } from '../src/core/db.js';
import { importExercises } from '../src/core/exercises.js';
import { exportReactions, importReactions, introBubbles, listReactions } from '../src/core/maxwell/engine.js';
import { getSettings, saveSettings } from '../src/core/settings.js';
import { buildWebApp } from '../src/web/app.js';
import { addUser, ADMIN_PASSWORD, Client, count, extractCsrf, freshDb, LAN_IP, openAllLevels, testConfig, USER_PASSWORD } from './helpers.js';

const config = testConfig();
const JSON_HEADERS = (csrf: string) => ({ accept: 'application/json', 'x-csrf-token': csrf });

/** Base de test : questions du quizz (bac et expert) et un exercice du Shell. */
function seeded(): Db {
  const db = openAllLevels(freshDb());
  const report = importDocuments(
    db,
    [
      {
        category: { slug: 'fichiers' },
        questions: [
          {
            level: 'bac',
            type: 'qcm',
            text: 'Quelle commande liste un dossier ?',
            choices: [
              { text: 'ls', correct: true },
              { text: 'cd', why: { fr: 'cd change de dossier, il ne liste rien.', en: 'cd changes directory, it lists nothing.' } },
              { text: 'pwd' },
              { text: 'rm' },
            ],
          },
          { level: 'bac', type: 'free', text: 'Option récursive de rm ?', answer: '-r', hints: ['Une lettre.'] },
          { level: 'bac', type: 'qcm', text: 'Deux réponses', choices: [{ text: 'oui', correct: true }, { text: 'non' }] },
          { level: 'expert', type: 'free', text: 'Question expert', answer: 'x' },
        ],
      },
    ],
    { source: 'import', dryRun: false },
  );
  assert.ok(report.ok, report.errors.join('\n'));
  const exercises = importExercises(
    db,
    [
      {
        exercises: [
          {
            slug: 'mx-web',
            category: 'fichiers',
            level: 'bac',
            title: 'Créer deux dossiers',
            statement: 'Créez les dossiers demandés.',
            setup: { files: [{ path: '/root/secret', content: 's' }] },
            checks: [
              { type: 'exists', path: '/home/eleve/jeton-zz1', label: { fr: 'premier dossier', en: 'first directory' } },
              { type: 'exists', path: '/home/eleve/jeton-zz2', label: { fr: 'second dossier', en: 'second directory' } },
            ],
            hints: [{ fr: 'Indice du Shell', en: 'Shell hint' }],
            solution: ['mkdir jeton-zz1 jeton-zz2'],
          },
        ],
      },
    ],
    { source: 'import', dryRun: false },
  );
  assert.deepEqual(exercises.errors, []);
  return db;
}

async function guest(app: ReturnType<typeof buildWebApp>): Promise<{ client: Client; csrf: string }> {
  const client = new Client(app);
  await client.post('/guest', { _csrf: await client.csrf() });
  return { client, csrf: extractCsrf((await client.get('/quiz')).body) };
}

async function member(app: ReturnType<typeof buildWebApp>, db: Db, name = 'alice'): Promise<{ client: Client; csrf: string }> {
  await addUser(db, name);
  const client = new Client(app);
  await client.login(name, USER_PASSWORD);
  return { client, csrf: extractCsrf((await client.get('/quiz')).body) };
}

function questionId(html: string): string {
  const match = /name="q" value="([0-9]+)"/.exec(html);
  assert.ok(match, 'page de question attendue');
  return match[1] as string;
}

/** Démarre une partie de quizz sur une seule question (par son énoncé). */
async function quizOn(client: Client, csrf: string, db: Db, text: string): Promise<string> {
  const question = db.prepare('SELECT id, level_id FROM questions WHERE text_fr = ?').get(text) as { id: number; level_id: number };
  db.prepare('UPDATE questions SET enabled = (text_fr = ?)').run(text);
  await client.post('/quiz', { _csrf: csrf, level: String(question.level_id), category: '1', count: '1' });
  const page = (await client.get('/quiz/play')).body;
  assert.equal(questionId(page), String(question.id));
  return page;
}

/** Aucun script ni style en ligne, aucun attribut d'événement (politique CSP du site). */
function assertCsp(html: string, where: string): void {
  assert.ok(!/<script(?![^>]*\ssrc="\/static\/[a-z.]+\?v=[0-9a-f]{12}")/i.test(html), `${where} : script en ligne`);
  assert.ok(!/<style/i.test(html) && !/<[^>]*\son[a-z]+=/i.test(html) && !/<[^>]*\sstyle="/i.test(html), `${where} : style ou événement en ligne`);
}

function bubble(html: string): string | null {
  const match = /<p class="maxwell-text" id="maxwell-text">([^<]*)<\/p>/.exec(html);
  const hidden = /id="maxwell-bubble" role="status" hidden>/.test(html);
  return match === null || hidden ? null : (match[1] as string);
}

// --- Migration -------------------------------------------------------------------------------

test('migration 008 : réactions de départ, why, préférences, réglages par défaut', () => {
  const db = freshDb();
  const reactions = listReactions(db);
  assert.ok(reactions.length >= 40, `${reactions.length} réactions`);
  assert.ok(reactions.every((item) => item.valid && item.enabled), 'toutes valides');
  assert.equal(new Set(reactions.map((item) => item.rule)).size, 17, 'chaque règle a au moins un texte');
  const columns = (table: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
  assert.ok(columns('choices').includes('why_fr') && columns('choices').includes('why_en'));
  assert.ok(columns('users').includes('maxwell_reactions') && columns('users').includes('maxwell_intro_seen'));
  const settings = getSettings(db);
  assert.deepEqual([settings.maxwell_quiz, settings.maxwell_shell, settings.maxwell_idle_lines, settings.maxwell_repeat_max], [1, 1, 8, 2]);
  assert.equal(introBubbles(db, 'fr').length, 3);
  // Le lot de départ repasse tel quel par la validation de l'import.
  assert.deepEqual(importReactions(db, exportReactions(db).reactions), { ok: true, errors: [], created: 0, updated: reactions.length });
  db.close();
});

// --- Conseils du Quizz -------------------------------------------------------------------------

test('quizz : bouton « Demander à Maxwell », réponse retirée stable, jamais la bonne', async () => {
  const db = seeded();
  const app = buildWebApp(config, db);
  const { client, csrf } = await guest(app);
  let page = await quizOn(client, csrf, db, 'Quelle commande liste un dossier ?');
  assert.match(page, /<button type="submit" class="hint" id="hint-button" title="3 conseil\(s\) restant\(s\)\. Chaque conseil retire 25 % des points de la question\."[^>]*>Demander à Maxwell \(3\)<\/button>/);
  assert.doesNotMatch(page, /retirée par Maxwell/, 'rien de retiré avant la demande');
  const q = questionId(page);
  const asked = await client.post('/quiz/hint', { n: '0', q }, JSON_HEADERS(csrf));
  const data = JSON.parse(asked.body) as { ok: boolean; advice: string; used: number; left: number; more: boolean };
  assert.deepEqual([data.ok, data.used, data.left, data.more], [true, 1, 2, true]);
  const removed = /^Je retire une mauvaise réponse : « (cd|pwd|rm) »\.$/.exec(data.advice)?.[1];
  assert.ok(removed, data.advice);
  // Rechargement : la même réponse reste retirée, elle n'est plus proposée.
  for (let i = 0; i < 3; i++) {
    page = (await client.get('/quiz/play')).body;
    assert.match(page, new RegExp(`<s>${removed}</s> <span class="note">\\(retirée par Maxwell\\)</span>`));
    assert.equal((page.match(/retirée par Maxwell/g) ?? []).length, 1);
    assert.match(page, /name="choice" value="[0-9]+"> ls<\/label>/, 'la bonne réponse reste proposée');
    assert.equal(bubble(page), data.advice, 'sans script : la bulle est rendue par le serveur');
  }
  await client.post('/quiz/hint', { _csrf: csrf, n: '1', q });
  page = (await client.get('/quiz/play')).body;
  assert.equal((page.match(/retirée par Maxwell/g) ?? []).length, 2);
  // Une seule mauvaise réponse reste : bouton grisé, rien n'est retiré ni compté.
  assert.match(page, /<button type="submit" class="hint" id="hint-button"[^>]* disabled>Maxwell n&#39;a plus d&#39;idée<\/button>|<button type="submit" class="hint" id="hint-button"[^>]* disabled>Maxwell n'a plus d'idée<\/button>/);
  await client.post('/quiz/hint', { _csrf: csrf, n: '2', q });
  assert.equal(((await client.get('/quiz/play')).body.match(/retirée par Maxwell/g) ?? []).length, 2);
  await client.post('/quiz/answer', { _csrf: csrf, q, choice: q });
  assert.match((await client.get('/quiz/play')).body, /\(conseils utilisés : 2\)/);
  await app.close();
});

test('quizz : réponse libre (indice écrit, longueur, premier caractère) ; expert sans bouton', async () => {
  const db = seeded();
  const app = buildWebApp(config, db);
  const { client, csrf } = await member(app, db);
  const page = await quizOn(client, csrf, db, 'Option récursive de rm ?');
  const q = questionId(page);
  const advice: string[] = [];
  for (const n of ['0', '1', '2']) advice.push((JSON.parse((await client.post('/quiz/hint', { n, q }, JSON_HEADERS(csrf))).body) as { advice: string }).advice);
  assert.deepEqual(advice, ['Une lettre.', 'La réponse attendue fait 2 caractère(s).', 'Elle commence par « - ».']);
  const after = (await client.get('/quiz/play')).body;
  assert.match(after, /<h2>Conseils de Maxwell<\/h2>\s*<ol id="advice-list">\s*<li>Une lettre\.<\/li>\s*<li>La réponse attendue fait 2 caractère\(s\)\.<\/li>/);
  assert.ok(!after.includes('action="/quiz/hint"'), 'trois conseils : bouton retiré');
  await client.post('/quiz/answer', { _csrf: csrf, q, answer: '-r' });
  assert.equal((db.prepare('SELECT hints_used FROM game_answers').get() as { hints_used: number }).hints_used, 3, 'compté comme des indices');
  // Expert : aucun conseil, pas de bouton.
  await client.post('/quiz/next', { _csrf: csrf });
  const expert = await quizOn(client, csrf, db, 'Question expert');
  assert.ok(!expert.includes('action="/quiz/hint"'));
  assert.ok(!expert.includes('Demander à Maxwell'));
  assert.match(expert, /class="maxwell-face"/, 'Maxwell reste là pour ses réactions hors cadre');
  await client.post('/quiz/hint', { _csrf: csrf, n: '0', q: questionId(expert) });
  assert.doesNotMatch((await client.get('/quiz/play')).body, /Conseils de Maxwell<\/h2>\s*<ol id="advice-list">\s*<li>/);
  await app.close();
});

// --- Réactions du Quizz ---------------------------------------------------------------------------

test('quizz : réactions après validation (hors cadre, presque juste, why, série), jamais avant', async () => {
  const db = seeded();
  const app = buildWebApp(config, db);
  const { client, csrf } = await guest(app);
  let page = await quizOn(client, csrf, db, 'Option récursive de rm ?');
  assert.equal(bubble(page), null, 'aucune bulle avant la réponse');
  const sent = await client.post('/quiz/answer', { q: questionId(page), answer: 'je sais pas' }, JSON_HEADERS(csrf));
  assert.deepEqual(JSON.parse(sent.body), {
    ok: true,
    maxwell: { kind: 'reaction', tone: 'humour', text: '« Je ne sais pas », c\'est honnête. Lis bien l\'explication : la prochaine fois, ce sera « je sais ».' },
  });
  const feedback = (await client.get('/quiz/play')).body;
  assert.match(feedback, /class="maxwell-bubble humour" id="maxwell-bubble" role="status">/);
  await client.post('/quiz/next', { _csrf: csrf });

  page = await quizOn(client, csrf, db, 'Option récursive de rm ?');
  await client.post('/quiz/answer', { _csrf: csrf, q: questionId(page), answer: 'r' });
  assert.equal(bubble((await client.get('/quiz/play')).body), 'Presque ! Il manquait le tiret : une option s&#39;écrit avec « - » devant.');
  await client.post('/quiz/next', { _csrf: csrf });

  page = await quizOn(client, csrf, db, 'Quelle commande liste un dossier ?');
  const cd = /name="choice" value="([0-9]+)"> cd<\/label>/.exec(page)?.[1] as string;
  await client.post('/quiz/answer', { _csrf: csrf, q: questionId(page), choice: cd });
  assert.equal(bubble((await client.get('/quiz/play')).body), 'Pas tout à fait. cd change de dossier, il ne liste rien.');
  // Fermer la bulle (×) : elle ne revient pas au rechargement.
  await client.post('/maxwell/dismiss', { _csrf: csrf, mode: 'quiz' });
  assert.equal(bubble((await client.get('/quiz/play')).body), null);
  await client.post('/quiz/next', { _csrf: csrf });
  assert.equal(count(db, 'games'), 0, 'invité : rien en base');
  await app.close();
});

test('quizz : bilan de fin de partie, catégorie la plus faible', async () => {
  const db = seeded();
  const app = buildWebApp(config, db);
  const { client, csrf } = await guest(app);
  db.prepare("UPDATE questions SET enabled = (level_id = 1 AND type = 'free')").run();
  await client.post('/quiz', { _csrf: csrf, level: '1', category: '1', count: '1' });
  const page = (await client.get('/quiz/play')).body;
  await client.post('/quiz/answer', { _csrf: csrf, q: questionId(page), answer: 'faux' });
  await client.post('/quiz/next', { _csrf: csrf });
  const result = (await client.get('/quiz/result')).body;
  assert.equal(bubble(result), 'Bilan : c&#39;est en « Fichiers et navigation » que tu as eu le plus de mal (0 % de réussite). Une partie sur cette seule catégorie t&#39;aidera à progresser.');
  assert.equal(bubble((await client.get('/quiz/result')).body), bubble(result), 'calculé une fois, stable');
  await app.close();
});

// --- Shell ------------------------------------------------------------------------------------

async function liveGame(app: ReturnType<typeof buildWebApp>, client: Client, csrf: string) {
  await client.post('/live', { _csrf: csrf, level: '1', category: '1', count: '1' });
  const run = async (line: string) => JSON.parse((await client.post('/live/run', { line }, JSON_HEADERS(csrf))).body) as Record<string, unknown>;
  return run;
}

test('Shell : réaction dans la réponse, bulle et ligne grise, conseil par script, faire taire', async () => {
  const db = seeded();
  const app = buildWebApp(config, db);
  const { client, csrf } = await guest(app);
  const run = await liveGame(app, client, csrf);
  let page = (await client.get('/live/play')).body;
  assert.match(page, /<aside class="maxwell" id="maxwell" data-mode="live" data-prefix="maxwell: \{text\}">/);
  assert.match(page, /<img class="maxwell-face" src="\/static\/maxwell\.svg\?v=[0-9a-f]{12}"/);
  assert.match(page, /<script src="\/static\/maxwell\.js\?v=[0-9a-f]{12}" defer><\/script>/);
  assert.match(page, />Demander à Maxwell \(3\)<\/button>/);
  assert.doesNotMatch(page, /jeton-zz/, 'ni la solution ni les chemins attendus');

  const typo = await run('gerp a b');
  assert.deepEqual(typo['maxwell'], { kind: 'reaction', tone: 'pedagogic', text: '« gerp » ? Tu voulais sans doute taper « grep ».' });
  assert.deepEqual(typo['advice'], { left: 3, more: true, used: 0 });
  // Sans script : la dernière bulle est rendue au rechargement.
  assert.equal(bubble((await client.get('/live/play')).body), '« gerp » ? Tu voulais sans doute taper « grep ».');

  // Conseil demandé par le script : indice écrit d'abord, précédé du contexte de la dernière commande.
  const asked = JSON.parse((await client.post('/live/hint', { n: '0' }, JSON_HEADERS(csrf))).body) as Record<string, unknown>;
  assert.deepEqual(asked, { ok: true, advice: 'Ta dernière commande n\'existe pas dans ce simulateur. Indice du Shell', used: 1, left: 2, more: true });
  // La même demande envoyée dix fois en même temps ne compte qu'une fois.
  await Promise.all(Array.from({ length: 10 }, () => client.post('/live/hint', { n: '1' }, JSON_HEADERS(csrf))));
  page = (await client.get('/live/play')).body;
  assert.equal((page.match(/<li>Ta dernière commande/g) ?? []).length, 2);
  assert.match(page, /Il te reste 2 objectif\(s\)\. Commence par celui-ci : « premier dossier »\./);
  assert.doesNotMatch(page, /jeton-zz/);

  // Faire taire Maxwell : plus de réaction pour cette partie, les conseils restent.
  await client.post('/maxwell/mute', { _csrf: csrf, mode: 'live' });
  assert.equal((await run('rm -rf /'))['maxwell'], null);
  page = (await client.get('/live/play')).body;
  assert.match(page, /Maxwell se tait pour cette partie\./);
  assert.doesNotMatch(page, /action="\/maxwell\/mute"/);
  assert.match(page, />Demander à Maxwell \(1\)<\/button>/);
  await app.close();
});

test('Shell : préférence du joueur (invité : session ; compte : profil), réglage de l’admin par mode', async () => {
  const db = seeded();
  const app = buildWebApp(config, db);
  const { client, csrf } = await guest(app);
  let run = await liveGame(app, client, csrf);
  // Plus de réglage dans le menu du joueur ni de page /opt séparée : il est dans le profil.
  assert.doesNotMatch((await client.get('/live/play')).body, /href="\/opt"|action="\/maxwell\/prefs"/);
  assert.equal((await client.get('/opt')).statusCode, 404);
  // L'adresse du réglage reste valable (invité : préférence de session).
  const off = await client.post('/maxwell/prefs', { _csrf: csrf, reactions: '0', back: '/live/play' });
  assert.equal(off.headers['location'], '/live/play');
  assert.equal((await run('gerp a'))['maxwell'], null);
  assert.equal(count(db, 'users'), 0, 'invité : rien en base');
  // Redirection limitée aux pages du site.
  assert.equal((await client.post('/maxwell/prefs', { _csrf: csrf, reactions: '1', back: 'https://exemple.org/' })).headers['location'], '/');
  assert.match(String((await run('gerp a'))['maxwell'] && 'ok'), /ok/);

  // Compte : réglage dans le profil, gardé en base.
  const account = await member(app, db);
  const profile = (await account.client.get('/profile')).body;
  // Section /opt, sous /etc : une tuile pour Maxwell.
  assert.match(profile, /<h2 class="mono">\/etc<\/h2>[\s\S]*<h2 class="mono">\/opt<\/h2>\s*<div class="tiles tiles-4">\s*<form method="post" action="\/maxwell\/prefs" class="tile">[\s\S]*\/opt\/maxwell\.conf[\s\S]*Réactions de Maxwell : activées[\s\S]*<h2 class="mono">\/var\/log<\/h2>/);
  await account.client.post('/maxwell/prefs', { _csrf: account.csrf, reactions: '0', back: '/profile' });
  assert.equal((db.prepare('SELECT maxwell_reactions FROM users').get() as { maxwell_reactions: number }).maxwell_reactions, 0);
  assert.match((await account.client.get('/profile')).body, /Réactions de Maxwell : coupées/);
  run = await liveGame(app, account.client, account.csrf);
  assert.equal((await run('gerp a'))['maxwell'], null);

  // Admin : Maxwell coupé dans le Shell. Plus de personnage ni de réaction ; le bouton reste, sans nom.
  assert.deepEqual(saveSettings(db, { maxwell_shell: 0 }), []);
  const run2 = await liveGame(app, client, csrf);
  assert.equal((await run2('rm -rf /'))['maxwell'], null);
  const plain = (await client.get('/live/play')).body;
  assert.doesNotMatch(plain, /class="maxwell"/);
  assert.match(plain, />Conseil \(3\)<\/button>/);
  await app.close();
});

test('Shell : bulle de réussite (bonne pratique) sur la page de résultat sans script', async () => {
  const db = seeded();
  const app = buildWebApp(config, db);
  const { client, csrf } = await guest(app);
  await liveGame(app, client, csrf);
  await client.post('/live/run', { _csrf: csrf, line: 'mkdir jeton-zz1 jeton-zz2 && chmod 777 jeton-zz1' });
  const feedback = (await client.get('/live/play')).body;
  assert.match(feedback, /Exercice réussi/);
  assert.match(bubble(feedback) ?? '', /^C&#39;est fait, mais 777 donne tous les droits à tout le monde\./);
  await client.post('/live/next', { _csrf: csrf });
  assert.match(bubble((await client.get('/live/result')).body) ?? '', /^Bilan : sans faute/);
  await app.close();
});

// --- Présentation -------------------------------------------------------------------------------

test('première visite : trois bulles, refermables, une seule fois', async () => {
  const db = seeded();
  const app = buildWebApp(config, db);
  const { client, csrf } = await guest(app);
  let home = (await client.get('/')).body;
  assert.equal((home.match(/<p class="maxwell-bubble">/g) ?? []).length, 3);
  assert.match(home, /Bonjour, je suis Maxwell/);
  await client.post('/maxwell/intro', { _csrf: csrf });
  home = (await client.get('/')).body;
  assert.doesNotMatch(home, /maxwell-intro/);
  const account = await member(app, db);
  assert.match((await account.client.get('/')).body, /id="maxwell-intro"/);
  const closed = await account.client.post('/maxwell/intro', { _csrf: account.csrf }, { accept: 'application/json' });
  assert.deepEqual(JSON.parse(closed.body), { ok: true });
  assert.equal((db.prepare('SELECT maxwell_intro_seen FROM users').get() as { maxwell_intro_seen: number }).maxwell_intro_seen, 1);
  // Visiteur non connecté : refusé.
  const visitor = new Client(app);
  const token = await visitor.csrf();
  for (const url of ['/maxwell/intro', '/maxwell/prefs', '/maxwell/mute', '/maxwell/dismiss']) {
    assert.equal((await visitor.post(url, { _csrf: token })).statusCode, 403, url);
  }
  await app.close();
});

// --- Sécurité des pages ----------------------------------------------------------------------

test('pages avec Maxwell : textes échappés, aucune règle CSP enfreinte', async () => {
  const db = seeded();
  db.prepare("UPDATE maxwell_reactions SET text_fr = '<img src=x onerror=alert(1)> {cmd}' WHERE slug = 'typo-1'").run();
  const app = buildWebApp(config, db);
  const { client, csrf } = await guest(app);
  const pages: string[] = [(await client.get('/')).body];
  const run = await liveGame(app, client, csrf);
  const reaction = (await run('<b>gerp</b>'))['maxwell'] as { text: string } | null;
  assert.equal(reaction, null, 'mot non reconnu comme faute de frappe');
  const typo = (await run('gerp'))['maxwell'] as { text: string };
  assert.equal(typo.text, '<img src=x onerror=alert(1)> gerp', 'du texte, inséré par textContent');
  pages.push((await client.get('/live/play')).body);
  await client.post('/live/hint', { _csrf: csrf, n: '0' });
  pages.push((await client.get('/live/play')).body);
  await client.post('/live/abandon', { _csrf: csrf });
  pages.push((await client.get('/live/result')).body);
  const page = await quizOn(client, csrf, db, 'Quelle commande liste un dossier ?');
  await client.post('/quiz/hint', { _csrf: csrf, n: '0', q: questionId(page) });
  pages.push((await client.get('/quiz/play')).body);
  await client.post('/quiz/answer', { _csrf: csrf, q: questionId(page) });
  pages.push((await client.get('/quiz/play')).body);
  const account = await member(app, db);
  pages.push((await account.client.get('/profile')).body, (await account.client.get('/')).body);
  for (const html of pages) {
    assertCsp(html, 'page du site');
    assert.ok(!html.includes('<img src=x'));
  }
  assert.match(pages[1] as string, /&lt;img src=x onerror=alert\(1\)&gt; gerp/);
  const svg = await app.inject({ method: 'GET', url: '/static/maxwell.svg' });
  assert.equal(svg.statusCode, 200);
  assert.doesNotMatch(svg.body, /<script|on[a-z]+=/i);
  const js = await app.inject({ method: 'GET', url: '/static/maxwell.js' });
  assert.doesNotMatch(js.body, /innerHTML|eval\(|new Function/);
  assert.doesNotMatch((await app.inject({ method: 'GET', url: '/static/live.js' })).body, /innerHTML|eval\(/);
  await app.close();
});

// --- Champ why ----------------------------------------------------------------------------------

test('why : import, export, refus du HTML, tout ou rien', () => {
  const db = freshDb();
  const doc = (why: unknown) => [
    { category: { slug: 'fichiers' }, questions: [{ level: 'bac', type: 'qcm', text: 'Q', choices: [{ text: 'ls', correct: true }, { text: 'cd', why }] }] },
  ];
  const report = importDocuments(db, doc({ fr: 'cd change de dossier.', en: 'cd changes directory.' }), { source: 'import', dryRun: false });
  assert.ok(report.ok, report.errors.join());
  assert.deepEqual(db.prepare("SELECT why_fr, why_en FROM choices WHERE text_fr = 'cd'").get(), { why_fr: 'cd change de dossier.', why_en: 'cd changes directory.' });
  const exported = exportDocuments(db, 'fichiers')[0] as { questions: Array<{ choices: unknown[] }> };
  assert.deepEqual(exported.questions[0]?.choices, [{ text: 'ls', correct: true }, { text: 'cd', why: { fr: 'cd change de dossier.', en: 'cd changes directory.' } }]);
  for (const bad of ['<b>non</b>', { fr: 'ok', en: '<script>x</script>' }, 'x'.repeat(2001), 42, { fr: 'a', de: 'b' }]) {
    const refused = importDocuments(db, doc(bad), { source: 'import', dryRun: false });
    assert.equal(refused.ok, false, JSON.stringify(bad).slice(0, 40));
  }
  assert.equal((db.prepare("SELECT why_fr FROM choices WHERE text_fr = 'cd'").get() as { why_fr: string }).why_fr, 'cd change de dossier.', 'rien n’a changé');
  assert.ok(importDocuments(db, doc('redirige avec sort < fichier'), { source: 'import', dryRun: false }).ok, 'un « < » isolé n’est pas du HTML');
  db.close();
});

// --- Réactions : import et export ----------------------------------------------------------------

test('réactions : import, export, refus du HTML et des trous inconnus, tout ou rien', () => {
  const db = freshDb();
  const before = listReactions(db).length;
  const good = { slug: 'nouvelle', rule: 'typo', text: { fr: 'Essaie {suggestion}.', en: 'Try {suggestion}.' } };
  const bad: Array<[Record<string, unknown>, RegExp]> = [
    [{ ...good, text: '<b>gras</b>' }, /HTML refusé/],
    [{ ...good, text: 'Coucou &lt;' }, /HTML refusé/],
    [{ ...good, text: 'Coucou {achievement}' }, /trou \{achievement\} inconnu pour la règle typo/],
    [{ ...good, rule: 'eval' }, /règle inconnue/],
    [{ ...good, rule: 'danger', params: { kinds: ['format'] } }, /une ou plusieurs valeurs parmi/],
    [{ ...good, priority: 0 }, /priority : nombre entier entre 1 et 99/],
    [{ ...good, slug: 'Pas Bon' }, /identifiant invalide/],
    [{ ...good, script: 'x' }, /champ inconnu « script »/],
    [{ ...good, text: 'x'.repeat(2001) }, /texte de 1 à 2000 caractères/],
  ];
  for (const [raw, message] of bad) {
    const report = importReactions(db, [good, raw].map((item, index) => ({ ...item, slug: index === 0 ? 'ok-1' : (raw['slug'] ?? 'ok-2') })));
    assert.equal(report.ok, false);
    assert.match(report.errors.join('\n'), message);
  }
  assert.equal(listReactions(db).length, before, 'tout ou rien');
  assert.deepEqual(importReactions(db, [good, { slug: 'typo-1', rule: 'typo', text: 'Autre {cmd}' }]), { ok: true, errors: [], created: 1, updated: 1 });
  const exported = exportReactions(db).reactions;
  assert.deepEqual(exported.find((item) => item['slug'] === 'nouvelle'), { slug: 'nouvelle', rule: 'typo', priority: 3, text: { fr: 'Essaie {suggestion}.', en: 'Try {suggestion}.' } });
  assert.deepEqual(exported.find((item) => item['slug'] === 'danger-disk')?.['params'], { kinds: ['mkfs', 'dd', 'fdisk'] });
  assert.equal(importReactions(db, []).ok, false);
  assert.equal(importReactions(db, 'x').ok, false);
  db.close();
});

// --- Console admin --------------------------------------------------------------------------------

test('console : page Maxwell, réglages, réaction créée, modifiée, supprimée, import, export, journal', async () => {
  const db = freshDb();
  await addUser(db, 'root1', 'admin');
  const app = buildAdminApp(config, db);
  const client = new Client(app, { 'x-forwarded-for': LAN_IP });
  assert.equal((await client.get('/maxwell')).headers.location, '/login');
  await client.login('root1', ADMIN_PASSWORD);
  const page = (await client.get('/maxwell')).body;
  const csrf = extractCsrf(page);
  assertCsp(page, '/maxwell');
  assertCsp((await client.get(`/maxwell/${(db.prepare('SELECT id FROM maxwell_reactions').get() as { id: number }).id}`)).body, '/maxwell/:id');
  assert.match(page, /<li><a href="\/maxwell" class="current" aria-current="page">Maxwell<\/a><\/li>/);
  assert.match(page, /<td>off_track<\/td><td>Shell : hors cadre[^<]*<\/td><td>humour<\/td><td>2<\/td><td>kind \(cas : natural \| forkbomb \| sudo \| exit \| shadow\)/);
  assert.match(page, /<a href="\/maxwell\/[0-9]+">danger-rm-root<\/a>/);

  // Réglages : bornes contrôlées, aussi visibles dans Paramètres.
  assert.equal((await client.post('/maxwell/settings', { _csrf: csrf, maxwell_quiz: '1', maxwell_shell: '2', maxwell_idle_lines: '8', maxwell_repeat_max: '2' })).statusCode, 400);
  assert.match((await client.post('/maxwell/settings', { _csrf: csrf, maxwell_quiz: '0', maxwell_shell: '1', maxwell_idle_lines: '5', maxwell_repeat_max: '3' })).body, /Réglages enregistrés\./);
  assert.deepEqual([getSettings(db).maxwell_quiz, getSettings(db).maxwell_idle_lines], [0, 5]);
  assert.match((await client.get('/settings')).body, /Maxwell : actif dans le Quizz/);

  // Création, refus, modification, suppression.
  const form = { _csrf: csrf, slug: 'test-typo', rule: 'typo', params: '', priority: '', text_fr: 'Essaie {suggestion}.', text_en: '', enabled: '1' };
  assert.equal((await client.post('/maxwell', form)).headers.location, '/maxwell');
  assert.match((await client.post('/maxwell', form)).body, /identifiant déjà utilisé/);
  assert.match((await client.post('/maxwell', { ...form, slug: 'autre', text_fr: '<i>x</i>' })).body, /HTML refusé/);
  assert.match((await client.post('/maxwell', { ...form, slug: 'autre', rule: 'same_error', params: 'kind=permission count=abc' })).body, /count » \(fois de suite\) : nombre entier entre 2 et 50/);
  assert.match((await client.post('/maxwell', { ...form, slug: 'autre', params: 'x=<b>' })).body, /paramètres : liste clé\/valeur attendue/);
  const id = (db.prepare("SELECT id FROM maxwell_reactions WHERE slug = 'test-typo'").get() as { id: number }).id;
  const stored = db.prepare('SELECT * FROM maxwell_reactions WHERE id = ?').get(id) as Record<string, unknown>;
  assert.deepEqual([stored['priority'], stored['text_en'], stored['rule_params']], [3, 'Essaie {suggestion}.', '{}']);
  assert.match((await client.get(`/maxwell/${id}`)).body, /<textarea name="text_fr"[^>]*>Essaie \{suggestion\}\.<\/textarea>/);
  await client.post(`/maxwell/${id}`, { ...form, rule: 'danger', params: 'kinds=mkfs+dd', priority: '7', text_fr: 'Disque : {cmd}', enabled: '' });
  assert.deepEqual(db.prepare('SELECT rule_type, rule_params, priority, enabled FROM maxwell_reactions WHERE id = ?').get(id), { rule_type: 'danger', rule_params: '{"kinds":["mkfs","dd"]}', priority: 7, enabled: 0 });
  assert.equal((await client.get('/maxwell/999999')).statusCode, 404);
  await client.post(`/maxwell/${id}`, { _csrf: csrf, action: 'delete' });
  assert.equal(count(db, 'maxwell_reactions', `id = ${id}`), 0);

  // Import et export.
  const exported = await client.get('/maxwell/export');
  assert.match(String(exported.headers['content-disposition']), /trainux-maxwell\.json/);
  const file = (content: string) => ({ field: 'file', filename: 'maxwell.yaml', content });
  assert.match((await client.upload('/maxwell/import', { _csrf: csrf }, file(exported.body))).body, /Import terminé : 0 créée\(s\), 47 mise\(s\) à jour\./);
  const yaml = 'reactions:\n  - slug: danger-dd\n    rule: danger\n    params: { kinds: [dd] }\n    text: "dd ? Non."\n';
  assert.match((await client.upload('/maxwell/import', { _csrf: csrf }, file(yaml))).body, /1 créée\(s\)/);
  assert.match((await client.upload('/maxwell/import', { _csrf: csrf }, file('reactions:\n  - slug: x\n    rule: typo\n    text: "<b>x</b>"\n'))).body, /HTML refusé/);
  assert.match((await client.upload('/maxwell/import', { _csrf: csrf }, file('autre: 1\n'))).body, /liste de 1 à 500 réactions attendue/);
  assert.match((await client.upload('/maxwell/import', { _csrf: csrf }, null)).body, /Aucun fichier envoyé/);

  const actions = (db.prepare("SELECT action FROM audit_log WHERE action LIKE 'maxwell%' ORDER BY id").all() as Array<{ action: string }>).map((row) => row.action);
  assert.deepEqual(actions, ['maxwell_settings', 'maxwell_reaction_created', 'maxwell_reaction_updated', 'maxwell_reaction_deleted', 'maxwell_export', 'maxwell_import', 'maxwell_import']);
  await app.close();
});

test('console : champ why dans le formulaire de question', async () => {
  const db = freshDb();
  await addUser(db, 'root1', 'admin');
  const app = buildAdminApp(config, db);
  const client = new Client(app, { 'x-forwarded-for': LAN_IP });
  await client.login('root1', ADMIN_PASSWORD);
  const csrf = extractCsrf((await client.get('/content/new')).body);
  const form = {
    _csrf: csrf, category: '1', level: 'bac', type: 'qcm', enabled: '1', text_fr: 'Lister ?', choice_fr_1: 'ls', choice_ok_1: '1',
    choice_fr_2: 'cd', choice_why_fr_2: 'cd change de dossier.', choice_why_en_2: 'cd changes directory.', action: 'save',
  };
  const saved = await client.post('/content/new', form);
  assert.equal(saved.statusCode, 303, saved.body.slice(0, 300));
  assert.deepEqual(db.prepare("SELECT why_fr, why_en FROM choices WHERE text_fr = 'cd'").get(), { why_fr: 'cd change de dossier.', why_en: 'cd changes directory.' });
  const id = (db.prepare('SELECT id FROM questions').get() as { id: number }).id;
  assert.match((await client.get(`/content/${id}`)).body, /name="choice_why_fr_2" size="30" maxlength="2000" value="cd change de dossier\."/);
  assert.match((await client.post('/content/new', { ...form, text_fr: 'Autre', choice_why_fr_2: '<b>x</b>' })).body, /why : HTML refusé/);
  await app.close();
});
