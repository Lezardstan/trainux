import type { Rule } from '../types.js';

export const dangerAttempts: Rule = {
  name: 'danger_attempts',
  label: 'Test live : gestes dangereux tentés (rm -rf /, kill 1, reboot…)',
  events: ['command'],
  params: { count: { label: 'tentatives', min: 1, max: 100_000 } },
  check: ({ event, counter, params }) => event.type === 'command' && event.dangerous && counter('danger_total') >= (params['count'] as number),
};
