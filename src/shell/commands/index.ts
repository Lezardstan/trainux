// Table des commandes du simulateur. Liste écrite à la main : rien n'est chargé
// dynamiquement, une commande n'existe que si elle est ajoutée ici.

import type { CommandDef } from '../shell.js';
import { ACCOUNT_COMMANDS } from './accounts.js';
import { CORE_COMMANDS } from './core.js';
import { FILE_COMMANDS } from './files.js';
import { MACHINE_COMMANDS } from './machine.js';
import { TEXT_COMMANDS } from './text.js';

export const COMMANDS: ReadonlyMap<string, CommandDef> = new Map<string, CommandDef>([
  ...CORE_COMMANDS,
  ...FILE_COMMANDS,
  ...TEXT_COMMANDS,
  ...ACCOUNT_COMMANDS,
  ...MACHINE_COMMANDS,
]);
