// Démarrage commun : configuration, base, migrations, écoute, arrêt propre.

import type { FastifyInstance } from 'fastify';
import { loadConfig, type Config } from './config.js';
import { openDb, type Db } from './db.js';
import { defaultMigrationsDir, migrate, readMigrations } from './migrate.js';
import { purgeExpiredSessions } from './sessions.js';

export async function startService(
  name: string,
  build: (config: Config, db: Db) => FastifyInstance,
  pickPort: (config: Config) => number,
  /** Préparation facultative avant l'écoute. Retourne un message à journaliser. */
  prepare?: (db: Db, config: Config) => Promise<string[]>,
  /** Tâche facultative lancée une fois le service à l'écoute (ex. sauvegardes planifiées). */
  background?: (db: Db, config: Config, app: FastifyInstance) => NodeJS.Timeout | null,
): Promise<void> {
  let config: Config;
  let db: Db;
  try {
    config = loadConfig();
    db = openDb(config.dbPath);
    migrate(db, readMigrations(defaultMigrationsDir()));
  } catch (err) {
    console.error(`${name} : démarrage impossible. ${(err as Error).message}`);
    process.exit(1);
  }

  let app: FastifyInstance;
  try {
    app = build(config, db);
  } catch (err) {
    console.error(`${name} : démarrage impossible. ${(err as Error).message}`);
    process.exit(1);
  }
  // Console ouverte en http : à réserver à un réseau local de confiance.
  if (name === 'trainux-admin' && config.env === 'production' && !config.adminSecure) {
    app.log.warn('console admin servie en http : les mots de passe circulent en clair sur le réseau local');
  }

  // Nettoyage des sessions expirées : au démarrage puis toutes les 15 minutes.
  purgeExpiredSessions(db);
  const purge = setInterval(() => {
    try {
      purgeExpiredSessions(db);
    } catch (err) {
      app.log.error({ err }, 'purge des sessions impossible');
    }
  }, 15 * 60 * 1000);
  purge.unref();

  let timer: NodeJS.Timeout | null = null;
  let stopping = false;
  const stop = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    clearInterval(purge);
    if (timer !== null) clearInterval(timer);
    app.log.info(`${name} : arrêt (${signal})`);
    app
      .close()
      .catch((err: unknown) => app.log.error({ err }, 'erreur à la fermeture'))
      .finally(() => {
        db.close();
        process.exit(0);
      });
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));

  try {
    for (const message of prepare ? await prepare(db, config) : []) {
      app.log.warn(`${name} : ${message}`);
    }
    await app.listen({ host: config.bindHost, port: pickPort(config) });
    timer = background ? background(db, config, app) : null;
  } catch (err) {
    app.log.error({ err }, `${name} : écoute impossible`);
    db.close();
    process.exit(1);
  }
}
