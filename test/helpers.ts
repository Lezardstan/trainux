// Outils communs aux tests.

import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { loadConfig, type Config } from '../src/core/config.js';
import { now, openDb, type Db } from '../src/core/db.js';
import { defaultMigrationsDir, migrate, readMigrations } from '../src/core/migrate.js';
import { hashPassword } from '../src/core/password.js';

export const ORIGIN = 'http://localhost:3000';
export const ADMIN_ORIGIN = 'http://localhost:3001';
export const LAN_IP = '192.168.1.42';

export function testConfig(extra: NodeJS.ProcessEnv = {}): Config {
  return loadConfig({
    TRAINUX_ENV: 'test',
    TRAINUX_DB_PATH: ':memory:',
    TRAINUX_PUBLIC_ORIGIN: ORIGIN,
    TRAINUX_ADMIN_ORIGINS: ADMIN_ORIGIN,
    ...extra,
  });
}

export function freshDb(): Db {
  const db = openDb(':memory:');
  migrate(db, readMigrations(defaultMigrationsDir()));
  return db;
}

/** Ouvre tous les niveaux aux comptes (seuils de points à 0), pour les tests qui ne portent pas sur le verrouillage. */
export function openAllLevels(db: Db): Db {
  db.prepare('UPDATE levels SET unlock_points = 0').run();
  return db;
}

export const USER_PASSWORD = 'correct horse battery';
export const ADMIN_PASSWORD = 'Adm1n-Tr@inux-2026!';

// Un hachage coûte quelques dizaines de ms : on ne le calcule qu'une fois par mot de passe.
const hashes = new Map<string, Promise<string>>();
function cachedHash(password: string): Promise<string> {
  let hash = hashes.get(password);
  if (hash === undefined) {
    hash = hashPassword(password);
    hashes.set(password, hash);
  }
  return hash;
}

export async function addUser(
  db: Db,
  username: string,
  role: 'admin' | 'user' = 'user',
  password: string = role === 'admin' ? ADMIN_PASSWORD : USER_PASSWORD,
): Promise<number> {
  const info = db
    .prepare('INSERT INTO users (username, password_hash, role, created_at) VALUES (?, ?, ?, ?)')
    .run(username, await cachedHash(password), role, now());
  return Number(info.lastInsertRowid);
}

export function count(db: Db, table: string, where = '1 = 1'): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get() as { n: number }).n;
}

export function extractCsrf(html: string): string {
  const match = /name="_csrf" value="([A-Za-z0-9_-]+)"/.exec(html);
  if (!match) throw new Error('jeton CSRF introuvable dans la page');
  return match[1] as string;
}

/** Petit navigateur de test : garde le cookie de session d'une requête à l'autre. */
export class Client {
  cookie: string | null = null;
  lastSetCookie: string | null = null;

  constructor(
    private readonly app: FastifyInstance,
    private readonly headers: Record<string, string> = {},
  ) {}

  private remember(res: LightMyRequestResponse): void {
    const raw = res.headers['set-cookie'];
    const header = Array.isArray(raw) ? raw[0] : raw;
    if (header === undefined) return;
    this.lastSetCookie = header;
    const pair = header.split(';')[0] as string;
    this.cookie = /Max-Age=0/.test(header) || pair.endsWith('=') ? null : pair;
  }

  async get(url: string, headers: Record<string, string> = {}): Promise<LightMyRequestResponse> {
    const res = await this.app.inject({
      method: 'GET',
      url,
      headers: { ...this.headers, ...(this.cookie ? { cookie: this.cookie } : {}), ...headers },
    });
    this.remember(res);
    return res;
  }

  async post(
    url: string,
    form: Record<string, string>,
    headers: Record<string, string> = {},
  ): Promise<LightMyRequestResponse> {
    const res = await this.app.inject({
      method: 'POST',
      url,
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        ...this.headers,
        ...(this.cookie ? { cookie: this.cookie } : {}),
        ...headers,
      },
      payload: new URLSearchParams(form).toString(),
    });
    this.remember(res);
    return res;
  }

  /** Envoie un formulaire avec fichier (multipart/form-data). */
  async upload(
    url: string,
    fields: Record<string, string>,
    file: { field: string; filename: string; content: string | Buffer } | null,
    headers: Record<string, string> = {},
  ): Promise<LightMyRequestResponse> {
    const boundary = '----trainuxTest7MA4YWxkTrZu0gW';
    const chunks: Buffer[] = [];
    for (const [name, value] of Object.entries(fields)) {
      chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
    }
    if (file !== null) {
      chunks.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${file.filename}"\r\n` +
            'Content-Type: application/octet-stream\r\n\r\n',
        ),
        Buffer.from(file.content),
        Buffer.from('\r\n'),
      );
    }
    chunks.push(Buffer.from(`--${boundary}--\r\n`));
    const res = await this.app.inject({
      method: 'POST',
      url,
      headers: {
        'content-type': `multipart/form-data; boundary=${boundary}`,
        ...this.headers,
        ...(this.cookie ? { cookie: this.cookie } : {}),
        ...headers,
      },
      payload: Buffer.concat(chunks),
    });
    this.remember(res);
    return res;
  }

  /** Ouvre la page de connexion et retourne le jeton CSRF du formulaire. */
  async csrf(): Promise<string> {
    return extractCsrf((await this.get('/login')).body);
  }

  async login(username: string, password: string): Promise<LightMyRequestResponse> {
    const _csrf = await this.csrf();
    return this.post('/login', { username, password, _csrf });
  }
}
