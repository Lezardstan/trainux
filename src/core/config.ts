// Configuration lue dans les variables d'environnement (fichier /etc/trainux/trainux.env
// chargé par systemd). Toute valeur invalide arrête le démarrage avec un message clair.

import net from 'node:net';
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
  /** Dossier des sauvegardes. Null si la base est en mémoire (tests). */
  readonly backupDir: string | null;
  /** Adresses des reverse proxies dont l'en-tête X-Forwarded-For est cru. */
  readonly trustedProxies: readonly string[];
  /** Certificat et clé si la console admin sert elle-même le HTTPS. */
  readonly adminTls: { readonly certPath: string; readonly keyPath: string } | null;
  /** Vrai si le site est vu en https par le navigateur (cookies Secure, HSTS). */
  readonly webSecure: boolean;
  /** Vrai si la console est vue en https par le navigateur. */
  readonly adminSecure: boolean;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(`Configuration invalide : ${message}`);
    this.name = 'ConfigError';
  }
}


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

function checkOrigin(name: string, raw: string, httpsOnly: boolean): string {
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
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ConfigError(`${name} doit commencer par http:// ou https://`);
  }
  if (httpsOnly && url.protocol !== 'https:') {
    throw new ConfigError(`${name} doit être en https en production`);
  }
  return raw;
}

function readOrigin(source: NodeJS.ProcessEnv, env: Env): string {
  const raw = source['TRAINUX_PUBLIC_ORIGIN'] ?? 'https://trainux.glld.zip';
  return checkOrigin('TRAINUX_PUBLIC_ORIGIN', raw, env === 'production');
}

function readAdminOrigins(source: NodeJS.ProcessEnv): string[] {
  const raw = source['TRAINUX_ADMIN_ORIGINS'] ?? 'https://trainux.glld.zip:8443';
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (items.length === 0) throw new ConfigError('TRAINUX_ADMIN_ORIGINS est vide');
  // La console peut être ouverte en http sur le réseau local (voir adminTls) : pas de https imposé ici.
  const origins = items.map((item) => checkOrigin('TRAINUX_ADMIN_ORIGINS', item, false));
  if (new Set(origins.map((origin) => origin.split(':')[0])).size > 1) {
    throw new ConfigError('TRAINUX_ADMIN_ORIGINS : toutes les adresses doivent être en http, ou toutes en https');
  }
  return origins;
}

function readIpList(source: NodeJS.ProcessEnv, name: string, fallback: string): string[] {
  const items = (source[name] ?? fallback)
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (items.length > 20) throw new ConfigError(`${name} : 20 adresses au plus`);
  for (const item of items) {
    if (net.isIP(item) === 0) throw new ConfigError(`${name} : « ${item.slice(0, 50)} » n'est pas une adresse IP`);
  }
  return items;
}

function readAdminTls(source: NodeJS.ProcessEnv): Config['adminTls'] {
  const certPath = source['TRAINUX_ADMIN_TLS_CERT'] ?? '';
  const keyPath = source['TRAINUX_ADMIN_TLS_KEY'] ?? '';
  if (certPath === '' && keyPath === '') return null;
  if (certPath === '' || keyPath === '') {
    throw new ConfigError('TRAINUX_ADMIN_TLS_CERT et TRAINUX_ADMIN_TLS_KEY vont ensemble');
  }
  if (!path.isAbsolute(certPath) || !path.isAbsolute(keyPath)) {
    throw new ConfigError('TRAINUX_ADMIN_TLS_CERT et TRAINUX_ADMIN_TLS_KEY doivent être des chemins absolus');
  }
  return { certPath, keyPath };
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
  // Une adresse IP seulement (127.0.0.1, celle de la machine, ou 0.0.0.0 pour toutes) : pas de nom à résoudre.
  if (net.isIP(bindHost) === 0) {
    throw new ConfigError('TRAINUX_BIND_HOST doit être une adresse IP (ex. 127.0.0.1, 192.168.1.50 ou 0.0.0.0)');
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

  let backupDir: string | null = source['TRAINUX_BACKUP_DIR'] ?? '';
  if (backupDir !== '' && !path.isAbsolute(backupDir)) {
    throw new ConfigError('TRAINUX_BACKUP_DIR doit être un chemin absolu');
  }
  // Par défaut : un dossier « backups » à côté de la base.
  if (backupDir === '') backupDir = dbPath === ':memory:' ? null : path.join(path.dirname(dbPath), 'backups');

  const publicOrigin = readOrigin(source, env);
  const adminOrigins = readAdminOrigins(source);
  const adminTls = readAdminTls(source);
  const adminSecure = adminOrigins.every((origin) => origin.startsWith('https://'));
  if (adminTls !== null && !adminSecure) {
    throw new ConfigError('TRAINUX_ADMIN_ORIGINS doit être en https quand un certificat est configuré (TRAINUX_ADMIN_TLS_CERT)');
  }

  return {
    env,
    dbPath,
    bindHost,
    webPort,
    adminPort,
    adminAllowedCidrs,
    publicOrigin,
    adminOrigins,
    contentDir: contentDir === '' ? null : contentDir,
    backupDir,
    trustedProxies: readIpList(source, 'TRAINUX_TRUSTED_PROXIES', '127.0.0.1,::1'),
    adminTls,
    webSecure: publicOrigin.startsWith('https://'),
    adminSecure,
  };
}
