import { startService } from '../core/start.js';
import { buildWebApp } from './app.js';

await startService('trainux-web', buildWebApp, (config) => config.webPort);
