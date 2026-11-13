import { startService } from '../core/start.js';
import { buildAdminApp } from './app.js';

await startService('trainux-admin', buildAdminApp, (config) => config.adminPort);
