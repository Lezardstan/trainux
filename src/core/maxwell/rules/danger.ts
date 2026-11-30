import type { MaxwellRule } from '../types.js';

export const DANGER_KINDS = ['rm-root', 'kill-init', 'userdel', 'mkfs', 'dd', 'fdisk', 'shutdown', 'reboot', 'poweroff'] as const;

/** Shell, priorité 1 : geste dangereux déjà repéré par le simulateur. */
export const danger: MaxwellRule = {
  name: 'danger',
  label: 'Shell : geste dangereux (rm -rf /, kill 1, mkfs…)',
  mode: 'shell',
  tone: 'humour',
  priority: 1,
  events: ['command'],
  params: { kinds: { type: 'set', label: 'gestes concernés', values: DANGER_KINDS } },
  vars: ['cmd'],
  check: ({ event, params }) => {
    if (event.type !== 'command') return null;
    const kinds = params['kinds'] as readonly string[];
    const found = event.dangers.find((kind) => kinds.includes(kind));
    return found === undefined ? null : { vars: { cmd: event.commandWord || found } };
  },
};
