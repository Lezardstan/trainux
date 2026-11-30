// Version 0.2.0 : photo de profil, niveaux (couleur, seuil, verrouillage sur les pages),
// connexion façon console, migration 007 et réglages des niveaux dans la console.

import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { buildAdminApp } from '../src/admin/app.js';
import { AVATAR_MAX_BYTES, processAvatar } from '../src/core/avatars.js';
import { migrate, readMigrations, defaultMigrationsDir } from '../src/core/migrate.js';
import { openDb } from '../src/core/db.js';
import { parseMultipart } from '../src/core/multipart.js';
import { getSettings, saveSettings } from '../src/core/settings.js';
import { buildWebApp } from '../src/web/app.js';
import { addUser, ADMIN_PASSWORD, Client, count, extractCsrf, freshDb, LAN_IP, testConfig, USER_PASSWORD } from './helpers.js';

const config = testConfig();

async function png(width = 300, height = 200): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: { r: 30, g: 90, b: 160 } } }).png().toBuffer();
}

// --- Photo de profil : contrôle et réencodage ---

test('photo : PNG et JPEG réencodés en WebP 128 × 128, données jointes retirées', async () => {
  for (const input of [await png(), await sharp(await png()).jpeg().toBuffer()]) {
    const result = await processAvatar(input);
    assert.ok(result.ok);
    const meta = await sharp(result.image).metadata();
    assert.deepEqual([meta.format, meta.width, meta.height], ['webp', 128, 128]);
  }
  // Une photo avec des données EXIF (appareil, position…) : rien n'est gardé.
  const withExif = await sharp(await png())
    .jpeg()
    .withExif({ IFD0: { Make: 'Appareil', Model: 'Secret' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '48/1 51/1 24/1' } })
    .toBuffer();
  assert.ok((await sharp(withExif).metadata()).exif !== undefined, 'le fichier d’essai a bien des EXIF');
  const cleaned = await processAvatar(withExif);
  assert.ok(cleaned.ok);
  const meta = await sharp(cleaned.image).metadata();
  assert.equal(meta.exif, undefined);
  assert.ok(!cleaned.image.includes(Buffer.from('Secret')));
});

test('photo : formats et fichiers refusés avant ou pendant le décodage', async () => {
  const gif = await sharp(await png()).gif().toBuffer();
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(1)</script></svg>');
  const cases: Array<[Buffer, string]> = [
    [Buffer.alloc(0), 'avatar.error.empty'],
    [gif, 'avatar.error.type'],
    [svg, 'avatar.error.type'],
    [Buffer.from('<?php system($_GET["c"]); ?>'), 'avatar.error.type'],
    [Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 7)]), 'avatar.error.invalid'],
    [Buffer.concat([await png(), Buffer.alloc(AVATAR_MAX_BYTES)]), 'avatar.error.size'],
    // Signature JPEG, contenu PNG : le décodeur doit confirmer le type annoncé.
    [Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), await png()]), 'avatar.error.invalid'],
  ];
  for (const [input, error] of cases) {
    const result = await processAvatar(input);
    assert.deepEqual(result, { ok: false, error }, error);
  }
  // Image géante mais légère (bombe de décompression) : refusée sans être décodée.
  const huge = await sharp({ create: { width: 6000, height: 6000, channels: 3, background: '#000' } }).png({ compressionLevel: 9 }).toBuffer();
  assert.ok(huge.length < AVATAR_MAX_BYTES);
  assert.deepEqual(await processAvatar(huge), { ok: false, error: 'avatar.error.invalid' });
});

test('formulaire avec fichier : octets gardés seulement pour les champs nommés', () => {
  const body = Buffer.concat([
    Buffer.from('--b\r\nContent-Disposition: form-data; name="photo"; filename="../../x.png"\r\n\r\n'),
    Buffer.from([0xff, 0x00, 0xfe]),
    Buffer.from('\r\n--b--\r\n'),
  ]);
  const parsed = parseMultipart(body, 'multipart/form-data; boundary=b', { binaryFields: new Set(['photo']) });
  assert.deepEqual(parsed['photo'], { filename: 'x.png', data: Buffer.from([0xff, 0x00, 0xfe]) });
  assert.throws(() => parseMultipart(body, 'multipart/form-data; boundary=b'), /texte en UTF-8/);
});

// --- Photo de profil : routes du site ---

test('site : envoi, affichage et retrait de la photo, réservés au compte', async () => {
  const db = freshDb();
  await addUser(db, 'alice');
  await addUser(db, 'bob');
  const app = buildWebApp(config, db);
  const alice = new Client(app);
  await alice.login('alice', USER_PASSWORD);
  let profile = (await alice.get('/profile')).body;
  const csrf = extractCsrf(profile);
  assert.match(profile, /<span class="avatar avatar-56" aria-hidden="true">A<\/span>/, 'sans photo : initiale');
  assert.match(profile, /<form method="post" action="\/profile\/avatar" enctype="multipart\/form-data" class="photo-form">/);
  assert.ok(!profile.includes('formaction="/profile/avatar/delete"'), 'pas de bouton « Retirer » sans photo');

  // Sans jeton anti-CSRF : refusé, rien n'est écrit.
  const forged = await alice.upload('/profile/avatar', {}, { field: 'photo', filename: 'a.png', content: await png() });
  assert.equal(forged.statusCode, 403);
  assert.equal(count(db, 'user_avatars'), 0);

  const sent = await alice.upload('/profile/avatar', { _csrf: csrf }, { field: 'photo', filename: 'a.png', content: await png() });
  assert.equal(sent.statusCode, 303);
  assert.equal(count(db, 'user_avatars'), 1);
  profile = (await alice.get('/profile')).body;
  const src = /<img class="avatar avatar-56" src="(\/avatar\/1\?v=\d+)" alt="" width="56" height="56">/.exec(profile)?.[1];
  assert.ok(src, 'photo affichée à côté du titre');
  assert.match(profile, /<img class="avatar avatar-36" src="\/avatar\/1\?v=\d+"/, 'et dans le cartouche');
  assert.ok(profile.includes('formaction="/profile/avatar/delete"'));

  const image = await alice.get(src);
  assert.equal(image.statusCode, 200);
  assert.equal(image.headers['content-type'], 'image/webp');
  assert.equal(image.headers['x-content-type-options'], 'nosniff');
  assert.match(String(image.headers['content-security-policy']), /default-src 'none'; sandbox/);
  assert.equal((await sharp(image.rawPayload).metadata()).width, 128);

  // Fichier refusé : message, photo précédente gardée.
  const bad = await alice.upload('/profile/avatar', { _csrf: csrf }, { field: 'photo', filename: 'a.svg', content: '<svg/>' });
  assert.equal(bad.statusCode, 400);
  assert.match(bad.body, /Format refusé : PNG ou JPEG seulement\./);
  assert.equal(count(db, 'user_avatars'), 1);
  // Trop lourd pour la route : refusé avant traitement.
  const heavy = await alice.upload('/profile/avatar', { _csrf: csrf }, { field: 'photo', filename: 'a.png', content: Buffer.alloc(AVATAR_MAX_BYTES + 128 * 1024) });
  assert.equal(heavy.statusCode, 413);

  // Les autres comptes voient l'image ; un visiteur ou un invité, non.
  const bob = new Client(app);
  await bob.login('bob', USER_PASSWORD);
  assert.equal((await bob.get('/avatar/1')).statusCode, 200);
  assert.equal((await bob.get('/avatar/2')).statusCode, 404);
  for (const id of ['0', 'abc', '1.png', '99999999999']) assert.equal((await bob.get(`/avatar/${id}`)).statusCode, 404, id);
  assert.equal((await new Client(app).get('/avatar/1')).statusCode, 403);
  const guest = new Client(app);
  await guest.post('/guest', { _csrf: await guest.csrf() });
  assert.equal((await guest.get('/avatar/1')).statusCode, 403);
  const guestUpload = await guest.upload('/profile/avatar', { _csrf: await guest.csrf() }, { field: 'photo', filename: 'a.png', content: await png() });
  assert.equal(guestUpload.statusCode, 403);
  // Ailleurs sur le site, un fichier envoyé n'est pas accepté.
  const elsewhere = await alice.upload('/profile/prefs', { _csrf: csrf, locale: 'en' }, null);
  assert.equal(elsewhere.statusCode, 415);

  // Retrait.
  assert.equal((await alice.post('/profile/avatar/delete', { _csrf: csrf })).statusCode, 303);
  assert.equal(count(db, 'user_avatars'), 0);
  assert.equal((await bob.get('/avatar/1')).statusCode, 404);
  // Suppression du compte : la photo part avec.
  await alice.upload('/profile/avatar', { _csrf: csrf }, { field: 'photo', filename: 'a.png', content: await png() });
  db.prepare("DELETE FROM users WHERE username = 'alice'").run();
  assert.equal(count(db, 'user_avatars'), 0);
  await app.close();
});

test('site : changements de photo limités dans le temps', async () => {
  const db = freshDb();
  await addUser(db, 'alice');
  const app = buildWebApp(config, db);
  const alice = new Client(app);
  await alice.login('alice', USER_PASSWORD);
  const csrf = extractCsrf((await alice.get('/profile')).body);
  const image = await png(64, 64);
  const codes: number[] = [];
  for (let i = 0; i < 11; i++) {
    codes.push((await alice.upload('/profile/avatar', { _csrf: csrf }, { field: 'photo', filename: 'a.png', content: image })).statusCode);
  }
  assert.deepEqual(codes, [...Array<number>(10).fill(303), 429]);
  await app.close();
});

// --- Niveaux sur les pages de réglages ---

test('réglages : niveaux en boutons, verrouillés selon le joueur, détail du niveau choisi', async () => {
  const db = freshDb();
  await addUser(db, 'alice');
  const app = buildWebApp(config, db);
  const guest = new Client(app);
  await guest.post('/guest', { _csrf: await guest.csrf() });
  for (const url of ['/quiz', '/live']) {
    const page = (await guest.get(url)).body;
    assert.match(page, /<link rel="stylesheet" href="\/levels\.css">/);
    assert.match(page, /<h2 class="mono">\.\/configure<\/h2>/);
    assert.match(page, /<input type="radio" name="level" id="level-1" value="1" class="level-radio" checked>/);
    assert.match(page, /<label for="level-3" class="level level-3">\s*<span class="level-name">cd progress<\/span>/);
    assert.match(page, /id="level-4" value="4" class="level-radio" disabled>\s*<label for="level-4" class="level locked">\s*<span class="level-name">getenforce<\/span>\s*<span class="level-sub">Réservé aux comptes<\/span>/);
    assert.match(page, /<button type="submit" class="wide mono">\.\/start\.sh<\/button>/);
    assert.match(page, /<span>head -n<\/span>/);
    assert.match(page, /<button type="button" class="small-green" data-select="all">Tout sélectionner<\/button>/);
    assert.match(page, /<script src="\/static\/setup\.js\?v=[0-9a-f]+" defer><\/script>/);
  }
  const quiz = (await guest.get('/quiz')).body;
  assert.match(quiz, /<span>questions\.txt<\/span>/);
  assert.match(quiz, /<ul class="level-details level-details-2">\s*<li>Points × 1,5<\/li>\s*<li>2 conseil\(s\) au maximum<\/li>\s*<li>45 s par question avec Overclock<\/li>/);
  assert.match(quiz, /<input type="checkbox" name="timed" value="1"><img src="\/static\/chrono\.png\?v=[0-9a-f]+" alt="" width="22" height="22">Overclock<\/label>/);
  assert.match(quiz, /<input type="checkbox" name="random" value="1" checked><img src="\/static\/shuffle\.png/);
  assert.ok(!quiz.includes('level-details-4'), 'pas de détail pour un niveau verrouillé');
  const live = (await guest.get('/live')).body;
  assert.match(live, /<span>exercices\.txt<\/span>/);
  assert.ok(!live.includes('Overclock') && !live.includes('par question'), 'le Shell n’a pas de chrono');

  // Chrono fixé par l'admin : pas de bouton Overclock.
  assert.deepEqual(saveSettings(db, { ...getSettings(db), quiz_timer_mode: 2 }), []);
  const forced = (await guest.get('/quiz')).body;
  assert.ok(!forced.includes('name="timed"'));
  assert.match(forced, /<li>60 s par question \(chrono imposé\)<\/li>/);
  assert.deepEqual(saveSettings(db, { ...getSettings(db), quiz_timer_mode: 0 }), []);
  const off = (await guest.get('/quiz')).body;
  assert.ok(!off.includes('name="timed"') && !off.includes('par question'));

  // Compte : seuils de points.
  const alice = new Client(app);
  await alice.login('alice', USER_PASSWORD);
  let page = (await alice.get('/quiz')).body;
  assert.match(page, /<label for="level-2" class="level locked">\s*<span class="level-name">echo &quot;noob&quot;<\/span>\s*<span class="level-sub">Débloqué à 200 points<\/span>/);
  db.prepare('INSERT INTO user_stats (user_id, points, level, best_streak) VALUES (1, 640, 4, 0)').run();
  page = (await alice.get('/quiz')).body;
  assert.match(page, /<label for="level-3" class="level level-3">/);
  assert.match(page, /<label for="level-4" class="level locked">[\s\S]*?Débloqué à 800 points/);
  // Le serveur refuse un niveau verrouillé envoyé à la main.
  const csrf = extractCsrf(page);
  const refused = await alice.post('/quiz', { _csrf: csrf, level: '5', category: '1', count: '10' });
  assert.equal(refused.statusCode, 400);
  assert.match(refused.body, /Ce niveau n&#39;est pas encore débloqué\./);

  // Feuille de style des couleurs : seulement des couleurs contrôlées et des numéros.
  const css = await guest.get('/levels.css');
  assert.equal(css.headers['content-type'], 'text/css; charset=utf-8');
  assert.match(css.body, /\.level\.level-1 \{ background: #FEB8B8; border-color: #FEB8B8; color: #1A0000; \}/);
  assert.match(css.body, /\.level\.level-5 \{ background: #740101; border-color: #740101; color: #FFFFFF; \}/);
  assert.match(css.body, /\.setup-form:has\(#level-3:checked\) \.level-details-3 \{ display: block; \}/);
  assert.throws(() => db.prepare("UPDATE levels SET color = 'red;}*{x' WHERE id = 1").run(), /CHECK/);
  await app.close();
});

// --- Accueil et connexion ---

test('accueil et connexion : boîtes ./trainux, citation, écran façon console', async () => {
  const db = freshDb();
  const app = buildWebApp(config, db);
  const visitor = new Client(app);
  const login = (await visitor.get('/login')).body;
  assert.match(login, /<h1>Trainux 0\.3\.1 \(tty1\)<\/h1>/);
  assert.match(login, /<label>trainux login: <input type="text" name="username"/);
  assert.match(login, /<label>Password: <input type="password" name="password"/);
  assert.match(login, /<button type="submit" class="wide secondary mono">su - invite<\/button>/);
  assert.match(login, /faillock : 5 échecs, compte bloqué 15 min/);
  await visitor.post('/guest', { _csrf: await visitor.csrf() });
  const home = (await visitor.get('/')).body;
  assert.match(home, /<main class="plain">/);
  assert.match(home, /<p class="quote">« J’entends et j’oublie, je vois et je me souviens, je fais et je comprends\. » <span class="quote-author">— Confucius<\/span><\/p>/);
  assert.match(home, /<a class="mode-box mode-quizz" href="\/quiz"><strong>\.\/trainux\/quizz<\/strong><\/a>/);
  assert.match(home, /<span class="avatar avatar-36" aria-hidden="true">I<\/span>/, 'invité : initiale dans le cartouche');
  // La console garde sa boîte de connexion habituelle.
  const admin = buildAdminApp(config, db);
  const consoleLogin = (await new Client(admin, { 'x-forwarded-for': LAN_IP }).get('/login')).body;
  assert.ok(!consoleLogin.includes('tty1') && !consoleLogin.includes('su - invite'));
  await app.close();
  await admin.close();
});

// --- Migration 007 et console ---

test('migration 007 : niveaux renommés seulement s’ils n’ont pas été modifiés', () => {
  const migrations = readMigrations(defaultMigrationsDir());
  const db = openDb(':memory:');
  migrate(
    db,
    migrations.filter((m) => m.version < 7),
  );
  db.prepare("UPDATE levels SET name_fr = 'Débutant' WHERE slug = 'bac'").run();
  migrate(db, migrations);
  const rows = db.prepare('SELECT slug, name_fr, name_en, color, unlock_points FROM levels ORDER BY rank').all();
  assert.deepEqual(rows, [
    { slug: 'bac', name_fr: 'Débutant', name_en: 'High school', color: '#FEB8B8', unlock_points: 0 },
    { slug: 'bac+2', name_fr: 'echo "noob"', name_en: 'echo "noob"', color: '#FE8B8B', unlock_points: 200 },
    { slug: 'bac+3', name_fr: 'cd progress', name_en: 'cd progress', color: '#FD5D5D', unlock_points: 500 },
    { slug: 'pro', name_fr: 'getenforce', name_en: 'getenforce', color: '#FC0303', unlock_points: 800 },
    { slug: 'expert', name_fr: 'kill -9 game', name_en: 'kill -9 game', color: '#740101', unlock_points: 1000 },
  ]);
});

test('console : couleur et seuil d’un niveau réglables, valeurs contrôlées', async () => {
  const db = freshDb();
  await addUser(db, 'root1', 'admin');
  const admin = buildAdminApp(config, db);
  const root = new Client(admin, { 'x-forwarded-for': LAN_IP });
  await root.login('root1', ADMIN_PASSWORD);
  const page = (await root.get('/levels/3')).body;
  assert.match(page, /<input type="color" name="color" value="#fd5d5d">/);
  assert.match(page, /name="unlock_points" required size="8" value="500"/);
  const csrf = extractCsrf(page);
  const base = { _csrf: csrf, name_fr: 'cd progress', name_en: 'cd progress', rank: '3', multiplier: '2', max_hints: '2', seconds: '45' };
  assert.equal((await root.post('/levels/3', { ...base, color: '#123abc', unlock_points: '300' })).statusCode, 303);
  assert.deepEqual(db.prepare('SELECT color, unlock_points FROM levels WHERE id = 3').get(), { color: '#123ABC', unlock_points: 300 });
  const bad = await root.post('/levels/3', { ...base, color: 'red', unlock_points: '-1' });
  assert.equal(bad.statusCode, 400);
  assert.match(bad.body, /couleur : attendu #RRGGBB/);
  // Formulaire sans ces champs (ancienne page) : valeurs gardées.
  assert.equal((await root.post('/levels/3', base)).statusCode, 303);
  assert.deepEqual(db.prepare('SELECT color, unlock_points FROM levels WHERE id = 3').get(), { color: '#123ABC', unlock_points: 300 });
  await admin.close();
});
