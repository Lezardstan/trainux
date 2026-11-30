// Configuration lue dans les variables d'environnement (fichier /etc/trainux/trainux.env
// chargé par systemd). Toute valeur invalide arrête le démarrage avec un message clair.
//
// Rien de propre à une installation (nom de domaine, adresse IP) n'est exigé : sans réglage,
// les services écoutent sur toutes les adresses, la console n'accepte que les réseaux privés,
// les reverse proxies des réseaux privés sont crus, et les formulaires doivent venir de
// l'adresse même par laquelle la page a été ouverte. Les réglages ne servent qu'à resserrer.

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
  /** Adresse publique imposée du site, ou null : celle par laquelle la page est ouverte. */
  readonly publicOrigin: string | null;
  /** Adresses imposées de la console, ou null : celle par laquelle la page est ouverte. */
  readonly adminOrigins: readonly string[] | null;
  /** Dossier de fichiers YAML/JSON importés au démarrage de la console (facultatif). */
  readonly contentDir: string | null;
  /** Dossier des sauvegardes. Null si la base est en mémoire (tests). */
  readonly backupDir: string | null;
  /** Adresses ou plages des reverse proxies dont les en-têtes X-Forwarded-* sont crus. */
  readonly trustedProxies: readonly string[];
  /** Certificat et clé si la console admin sert elle-même le HTTPS. */
  readonly adminTls: { readonly certPath: string; readonly keyPath: string } | null;
  /**
   * Vrai ou faux si l'adresse publique est imposée ; null sinon : le site est alors en https
   * pour une requête arrivée en https (directement, ou d'après X-Forwarded-Proto du proxy).
   */
  readonly webSecure: boolean | null;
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

/** Réseaux privés et adresses locales : valeur par défaut de la console et des proxies crus. */
export const PRIVATE_NETWORKS_V4 = '127.0.0.0/8,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16';
const DEFAULT_TRUSTED_PROXIES = `${PRIVATE_NETWORKS_V4},::1,fc00::/7`;

function readOrigin(source: NodeJS.ProcessEnv, env: Env): string | null {
  const raw = source['TRAINUX_PUBLIC_ORIGIN'] ?? '';
  return raw === '' ? null : checkOrigin('TRAINUX_PUBLIC_ORIGIN', raw, env === 'production');
}

function readAdminOrigins(source: NodeJS.ProcessEnv): string[] | null {
  const raw = source['TRAINUX_ADMIN_ORIGINS'] ?? '';
  if (raw.trim() === '') return null;
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  // La console peut être ouverte en http sur le réseau local (voir adminTls) : pas de https imposé ici.
  const origins = items.map((item) => checkOrigin('TRAINUX_ADMIN_ORIGINS', item, false));
  if (new Set(origins.map((origin) => origin.split(':')[0])).size > 1) {
    throw new ConfigError('TRAINUX_ADMIN_ORIGINS : toutes les adresses doivent être en http, ou toutes en https');
  }
  return origins;
}

/** Liste d'adresses IP ou de plages (192.168.0.0/16, fc00::/7). */
function readIpList(source: NodeJS.ProcessEnv, name: string, fallback: string): string[] {
  const raw = source[name] ?? '';
  const items = (raw.trim() === '' ? fallback : raw)
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (items.length > 20) throw new ConfigError(`${name} : 20 adresses au plus`);
  for (const item of items) {
    const [address = '', prefix, extra] = item.split('/');
    const family = net.isIP(address);
    const prefixOk =
      prefix === undefined || (/^[0-9]{1,3}$/.test(prefix) && Number(prefix) <= (family === 6 ? 128 : 32));
    if (family === 0 || !prefixOk || extra !== undefined) {
      throw new ConfigError(`${name} : « ${item.slice(0, 50)} » n'est ni une adresse IP ni une plage`);
    }
  }
  return items;
}

/** Vrai si la plage IPv4 est entièrement dans un réseau privé ou local (10/8, 172.16/12, 127/8). */
function insideWidePrivate(cidr: Cidr, prefix: number): boolean {
  const within = (base: number, size: number) => prefix >= size && (cidr.base & ((0xffffffff << (32 - size)) >>> 0)) >>> 0 === base;
  return within(0x0a000000, 8) || within(0xac100000, 12) || within(0x7f000000, 8);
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

  // Par défaut, toutes les adresses IPv4 de la machine : le pare-feu et la liste des réseaux
  // permis font le tri. Une adresse IP seulement : pas de nom à résoudre.
  const bindHost = (source['TRAINUX_BIND_HOST'] ?? '') || '0.0.0.0';
  if (net.isIP(bindHost) === 0) {
    throw new ConfigError('TRAINUX_BIND_HOST doit être une adresse IP (ex. 127.0.0.1 ou 0.0.0.0)');
  }

  const webPort = readPort(source, 'TRAINUX_WEB_PORT', 3000);
  const adminPort = readPort(source, 'TRAINUX_ADMIN_PORT', 3001);
  if (webPort === adminPort) {
    throw new ConfigError('TRAINUX_WEB_PORT et TRAINUX_ADMIN_PORT doivent être différents');
  }

  let adminAllowedCidrs: Cidr[];
  try {
    // Par défaut : les réseaux privés et la machine elle-même, jamais une adresse d'Internet.
    adminAllowedCidrs = parseCidrList((source['TRAINUX_ADMIN_ALLOWED_CIDRS'] ?? '') || PRIVATE_NETWORKS_V4);
  } catch (err) {
    throw new ConfigError(`TRAINUX_ADMIN_ALLOWED_CIDRS : ${(err as Error).message}`);
  }
  // Garde-fou : une plage trop large (ex. 0.0.0.0/0) ouvrirait la console à tout Internet.
  // Au-delà de /16, seuls les grands réseaux privés (10/8, 172.16/12) et 127/8 sont admis.
  for (const cidr of adminAllowedCidrs) {
    const prefix = 32 - Math.log2((~cidr.mask >>> 0) + 1);
    if (prefix < 16 && !insideWidePrivate(cidr, prefix)) {
      throw new ConfigError(
        `TRAINUX_ADMIN_ALLOWED_CIDRS : plage trop large (${cidr.text}), préfixe minimal /16 hors réseaux privés`,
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
  // Console en https si elle sert elle-même le certificat, ou si ses adresses imposées sont en https.
  const adminSecure = adminOrigins === null ? adminTls !== null : adminOrigins.every((origin) => origin.startsWith('https://'));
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
    trustedProxies: readIpList(source, 'TRAINUX_TRUSTED_PROXIES', DEFAULT_TRUSTED_PROXIES),
    adminTls,
    webSecure: publicOrigin === null ? null : publicOrigin.startsWith('https://'),
    adminSecure,
  };
}
