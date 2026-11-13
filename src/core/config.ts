// Configuration lue dans les variables d'environnement (fichier /etc/trainux/trainux.env
// chargé par systemd). Toute valeur invalide arrête le démarrage avec un message clair.

import path from 'node:path';
import { parseCidrList, type Cidr } from './cidr.js';

export type Env = 'production' | 'development' | 'test';

export interface Config {
  readonly env: Env;
  readonly dbPath: string;
  readonly bindHost: string;
  readonly webPort: number;
  readonly adminPort: number;
  readonly adminAllowedCidrs: readonly Cidr[];
  readonly publicOrigin: string;
  /** Adresses par lesquelles la console admin est ouverte dans le navigateur. */
  readonly adminOrigins: readonly string[];
  /** Dossier de fichiers YAML/JSON importés au démarrage de la console (facultatif). */
  readonly contentDir: string | null;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(`Configuration invalide : ${message}`);
    this.name = 'ConfigError';
  }
}

// Les services Node n'écoutent que sur une adresse locale : seul nginx est exposé.
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1']);

function readPort(source: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = source[name];
  if (raw === undefined || raw === '') return fallback;
  if (!/^[0-9]{1,5}$/.test(raw)) throw new ConfigError(`${name} doit être un numéro de port`);
  const port = Number(raw);
  if (port < 1024 || port > 65535) {
    throw new ConfigError(`${name} doit être entre 1024 et 65535`);
  }
  return port;
}

function readEnv(source: NodeJS.ProcessEnv): Env {
  const raw = source['TRAINUX_ENV'] ?? 'production';
  if (raw === 'production' || raw === 'development' || raw === 'test') return raw;
  throw new ConfigError('TRAINUX_ENV doit valoir production, development ou test');
}

function checkOrigin(name: string, raw: string, env: Env): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(
      `${name} doit être une adresse complète avec http:// ou https://, par exemple http://127.0.0.1:3000`,
    );
  }
  if (url.origin !== raw) {
    throw new ConfigError(`${name} ne doit contenir ni chemin ni barre finale`);
  }
  if (env === 'production' && url.protocol !== 'https:') {
    throw new ConfigError(`${name} doit être en https en production`);
  }
  return raw;
}

function readOrigin(source: NodeJS.ProcessEnv, env: Env): string {
  const raw = source['TRAINUX_PUBLIC_ORIGIN'] ?? 'https://trainux.glld.zip';
  return checkOrigin('TRAINUX_PUBLIC_ORIGIN', raw, env);
}

function readAdminOrigins(source: NodeJS.ProcessEnv, env: Env): string[] {
  const raw = source['TRAINUX_ADMIN_ORIGINS'] ?? 'https://trainux.glld.zip:8443';
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (items.length === 0) throw new ConfigError('TRAINUX_ADMIN_ORIGINS est vide');
  return items.map((item) => checkOrigin('TRAINUX_ADMIN_ORIGINS', item, env));
}

export function loadConfig(source: NodeJS.ProcessEnv = process.env): Config {
  const env = readEnv(source);

  const dbPath = source['TRAINUX_DB_PATH'] ?? '';
  if (dbPath === '') throw new ConfigError('TRAINUX_DB_PATH est obligatoire');
  if (dbPath !== ':memory:' && !path.isAbsolute(dbPath)) {
    throw new ConfigError('TRAINUX_DB_PATH doit être un chemin absolu');
  }
  if (dbPath === ':memory:' && env === 'production') {
    throw new ConfigError('TRAINUX_DB_PATH ne peut pas être :memory: en production');
  }

  const bindHost = source['TRAINUX_BIND_HOST'] ?? '127.0.0.1';
  if (!LOOPBACK_HOSTS.has(bindHost)) {
    throw new ConfigError('TRAINUX_BIND_HOST doit être 127.0.0.1 ou ::1 (nginx est en frontal)');
  }

  const webPort = readPort(source, 'TRAINUX_WEB_PORT', 3000);
  const adminPort = readPort(source, 'TRAINUX_ADMIN_PORT', 3001);
  if (webPort === adminPort) {
    throw new ConfigError('TRAINUX_WEB_PORT et TRAINUX_ADMIN_PORT doivent être différents');
  }

  let adminAllowedCidrs: Cidr[];
  try {
    adminAllowedCidrs = parseCidrList(source['TRAINUX_ADMIN_ALLOWED_CIDRS'] ?? '192.168.1.0/24');
  } catch (err) {
    throw new ConfigError(`TRAINUX_ADMIN_ALLOWED_CIDRS : ${(err as Error).message}`);
  }
  // Garde-fou : une plage trop large (ex. 0.0.0.0/0) ouvrirait la console à tout Internet.
  for (const cidr of adminAllowedCidrs) {
    const prefix = 32 - Math.log2((~cidr.mask >>> 0) + 1);
    if (prefix < 16) {
      throw new ConfigError(
        `TRAINUX_ADMIN_ALLOWED_CIDRS : plage trop large (${cidr.text}), préfixe minimal /16`,
      );
    }
  }

  const contentDir = source['TRAINUX_CONTENT_DIR'] ?? '';
  if (contentDir !== '' && !path.isAbsolute(contentDir)) {
    throw new ConfigError('TRAINUX_CONTENT_DIR doit être un chemin absolu');
  }

  return {
    env,
    dbPath,
    bindHost,
    webPort,
    adminPort,
    adminAllowedCidrs,
    publicOrigin: readOrigin(source, env),
    adminOrigins: readAdminOrigins(source, env),
    contentDir: contentDir === '' ? null : contentDir,
  };
}
